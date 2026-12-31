"""Reports: problems and ideas people send from inside the app (migrations/047_reports.sql).

    POST   /reports                                  {kind, message, workspaceId, details, chat, screenshots} -> {report}
    GET    /reports?before=&limit=                   -> {reports: [Report], next, retentionDays}   the caller's own
    GET    /reports/<id>/attachments/<attachment>    a screenshot, for its sender and the platform admins
    GET    /platform/reports?status=&kind=&before=&limit=  -> {reports: [PlatformReport], next}
    PATCH  /platform/reports/<id>                    {revision, status?, fixedVersion?, note?} -> {report}
    DELETE /platform/reports/<id>                    If-Match: "<revision>" -> 204

People read their own reports, in that user's transaction (Session.scoped
elsewhere, as_user here, as a report is in no workspace). The platform admins
read all of them, as the service, after platform.py has checked who they are.
What the sender gets never has the admins' note.

A screenshot goes to the object store before its row, outside any transaction,
and is always read through this server, which checks on every request who is
asking: a signed link would keep working after someone lost access. Its bytes
are its own, so they can be deleted (report_object_cleanup): when sending
fails, when the report is deleted, and REPORT_RETENTION_DAYS after it was
fixed or closed.

A report about a chat reply can carry that turn's question and answer, when its
sender ticked them (048_report_chats.sql). They are the sender's to give, so
they are taken as sent; the chat itself is never read here. They go when the
screenshots do.
"""

from __future__ import annotations

import asyncio
import base64
import binascii
import contextlib
import logging
import re
import uuid
from collections.abc import AsyncGenerator, Awaitable, Callable
from contextlib import asynccontextmanager
from typing import TYPE_CHECKING, Any

from fastapi import APIRouter, Request
from fastapi.responses import JSONResponse, Response
from psycopg import AsyncConnection
from psycopg.rows import dict_row
from psycopg.types.json import Jsonb
from psycopg_pool import AsyncConnectionPool

from .access import is_uuid, iso
from .blobs import BlobStore, is_not_found
from .db import as_user
from .identity import identify
from .paths import js_trim, utf16_len
from .request_body import declares_json, parse_body, read_body, read_json
from .storage import Storage
from .unserved import ALL_METHODS

if TYPE_CHECKING:
    from .platform import Platform

logger = logging.getLogger("api")
router = APIRouter()

KINDS = ("problem", "idea")
STATUSES = ("new", "planned", "fixed", "closed")
DONE = ("fixed", "closed")
SCREENS = ("files", "search", "knowledge", "experiments", "plugins", "memory", "other")
PLACES = ("workspace", "node", "experiment")
MAX_MESSAGE = 5000
MAX_NOTE = 5000
# The details are the app's own; the longest is the browser's name for itself.
MAX_DETAIL = 400
MAX_VERSION = 50
# A run's id, as the web server logs it (RunLog in the web app's chat-runner.ts).
RUN_ID = re.compile(r"[A-Za-z0-9][A-Za-z0-9._:/@-]{0,99}")
MAX_CHAT_TEXT = 20_000
MAX_SCREENSHOTS = 3
MAX_SCREENSHOT_BYTES = 5 * 1024 * 1024
MAX_SCREENSHOTS_BYTES = 10 * 1024 * 1024
# Screenshots as base64, and the rest: its texts, at most three bytes a character.
MAX_BODY_BYTES = MAX_SCREENSHOTS_BYTES * 4 // 3 + 256 * 1024
MAX_PER_HOUR = 20
PAGE = 50
MAX_PAGE = 100
DEFAULT_RETENTION_DAYS = 90
CLEANUP_SECONDS = 60 * 60
CLEANUP_BATCH = 100

NOT_FOUND = "Report not found"
TOO_MANY = f"You sent {MAX_PER_HOUR} reports in the last hour; try again later"
TOO_LARGE = "The screenshots are too large: 5 MB each and 10 MB together at most"
CHANGED = "Someone changed this report since you opened it; look at it again"
NOT_FOR_CLAUDE = "Claude and pipelines can't send or read reports"


_SURROGATE = re.compile("[\ud800-\udfff]")


class ReportError(Exception):
    def __init__(self, status: int, message: str) -> None:
        super().__init__(message)
        self.status = status


def object_key(attachment_id: str) -> str:
    return f"reports/{attachment_id}"


def image_type(data: bytes) -> str | None:
    """The kind of image the bytes are, whatever they are said to be; None when not one a report takes."""
    if data.startswith(b"\x89PNG\r\n\x1a\n"):
        return "image/png"
    if data.startswith(b"\xff\xd8\xff"):
        return "image/jpeg"
    if data[:4] == b"RIFF" and data[8:12] == b"WEBP":
        return "image/webp"
    return None


# What a request says


def _text(value: Any, longest: int, what: str) -> str:
    """Text without the space around it, at most `longest` long as the browser counts."""
    # Postgres takes no NUL, and half a surrogate pair isn't text.
    if not isinstance(value, str) or "\x00" in value or _SURROGATE.search(value):
        raise ReportError(400, f"{what} must be text")
    text = js_trim(value)
    if utf16_len(text) > longest:
        raise ReportError(400, f"{what} can be at most {longest} characters")
    return text


def _details(value: Any) -> dict[str, str] | None:
    """The technical details, only the ones known here; None when the person took them out."""
    if value is None:
        return None
    if not isinstance(value, dict):
        raise ReportError(400, "details must be an object or null")
    for name, known in (("screen", SCREENS), ("place", PLACES)):
        if value.get(name) not in known:
            raise ReportError(400, f"details.{name} must be one of {', '.join(known)}")
    run = value.get("run")
    if run is not None and not (isinstance(run, str) and RUN_ID.fullmatch(run)):
        raise ReportError(400, "details.run must be a run's id or null")
    error = value.get("error")
    if error is not None:
        error = _text(error, MAX_DETAIL, "details.error")
    return {
        "screen": value["screen"],
        "place": value["place"],
        **{
            name: _text(value.get(name), MAX_DETAIL, f"details.{name}")
            for name in ("version", "browser", "language")
        },
        # Only the reports they apply to have these.
        **({"run": run} if run else {}),
        **({"error": error} if error else {}),
    }


def _chat(value: Any) -> dict[str, str] | None:
    """The question and answer the person chose to send; None when they didn't."""
    if value is None:
        return None
    if not isinstance(value, dict):
        raise ReportError(400, "chat must be an object or null")
    chat = {
        name: _text(value.get(name), MAX_CHAT_TEXT, f"chat.{name}")
        for name in ("question", "answer")
    }
    return chat if any(chat.values()) else None


def _screenshots(value: Any) -> list[tuple[bytes, str]]:
    """The images, decoded, each with its type."""
    if not isinstance(value, list) or len(value) > MAX_SCREENSHOTS:
        raise ReportError(400, f"screenshots must be a list of at most {MAX_SCREENSHOTS}")
    images: list[tuple[bytes, str]] = []
    for item in value:
        data = item.get("data") if isinstance(item, dict) else None
        if not isinstance(data, str):
            raise ReportError(400, "Each screenshot is {data: base64}")
        try:
            image = base64.b64decode(data, validate=True)
        except binascii.Error, ValueError:
            raise ReportError(400, "Each screenshot is {data: base64}") from None
        if len(image) > MAX_SCREENSHOT_BYTES:
            raise ReportError(413, TOO_LARGE)
        mime = image_type(image)
        if mime is None:
            raise ReportError(400, "Screenshots are PNG, JPEG or WebP images")
        images.append((image, mime))
    if sum(len(image) for image, _ in images) > MAX_SCREENSHOTS_BYTES:
        raise ReportError(413, TOO_LARGE)
    return images


def _whole(value: str | None, name: str) -> int | None:
    if value is None:
        return None
    if not (value.isascii() and value.isdigit() and len(value) <= 18 and int(value) > 0):
        raise ReportError(400, f"{name} is a whole number from 1")
    return int(value)


# Bytes no report has any more


async def _forget(pool: AsyncConnectionPool, blobs: BlobStore, ids: list[str]) -> None:
    """
    Deletes these screenshots' bytes, and takes each off the list once its are
    gone. One the store doesn't delete now is due again later, so it holds up
    neither the rest nor the ones after them.
    """
    for attachment in ids:
        try:
            await blobs.delete_object(object_key(attachment))
        except Exception as err:
            logger.warning("[reports] can't delete screenshot %s yet: %s", attachment, err)
            # Not over 10 minutes, or a report could still keep it (report_attachment_kept).
            done = (
                "UPDATE report_object_cleanup SET due = now() + interval '10 minutes' WHERE id = %s"
            )
        else:
            done = "DELETE FROM report_object_cleanup WHERE id = %s"
        async with pool.connection() as conn:
            await conn.execute(done, (attachment,))


async def clean_up(pool: AsyncConnectionPool, blobs: BlobStore, retention_days: int) -> None:
    """
    Takes the screenshots and chat text off reports that were fixed or closed
    `retention_days` ago, then deletes the bytes of every screenshot nothing keeps.
    """
    async with pool.connection() as conn:
        await conn.execute(
            """
            WITH old AS (
              SELECT id FROM reports r
              WHERE closed_at < now() - make_interval(days => %s) AND (chat IS NOT NULL
                OR EXISTS (SELECT 1 FROM report_attachments a WHERE a.report_id = r.id))
              FOR UPDATE SKIP LOCKED
            ), gone AS (
              DELETE FROM report_attachments a USING old WHERE a.report_id = old.id
            )
            UPDATE reports SET chat = NULL, cleaned_at = now(), revision = revision + 1
            WHERE id IN (SELECT id FROM old)""",
            (retention_days,),
        )
    while True:
        async with pool.connection() as conn:
            cur = await conn.execute(
                "SELECT id FROM report_object_cleanup WHERE due <= now() ORDER BY due LIMIT %s",
                (CLEANUP_BATCH,),
            )
            due = [str(row[0]) for row in await cur.fetchall()]
        await _forget(pool, blobs, due)
        if len(due) < CLEANUP_BATCH:
            return


async def keep_clean(pool: AsyncConnectionPool, blobs: BlobStore, retention_days: int) -> None:
    """clean_up now and every hour, for as long as the server runs."""
    while True:
        try:
            await clean_up(pool, blobs, retention_days)
        except Exception as err:  # Next time, as the database or the store may be down.
            logger.warning("[reports] can't delete old screenshots and chat text yet: %s", err)
        await asyncio.sleep(CLEANUP_SECONDS)


# Reports


_ATTACHMENTS = """
  coalesce((SELECT jsonb_agg(jsonb_build_object('id', a.id, 'mime', a.mime, 'size', a.size)
                             ORDER BY a.position)
            FROM report_attachments a WHERE a.report_id = r.id), '[]'::jsonb) AS attachments"""
_OWN = (
    "SELECT r.id, r.seq, r.workspace_id, r.kind, r.message, r.details, r.chat, r.status, r.fixed_version, "
    "r.created_at, r.cleaned_at," + _ATTACHMENTS + " FROM reports r"
)
_ALL = (
    "SELECT r.id, r.seq, r.workspace_id, r.kind, r.message, r.details, r.chat, r.status, r.fixed_version, "
    "r.created_at, r.cleaned_at, r.note, r.revision, r.updated_at, u.id AS from_id, "
    "u.name AS from_name, u.email AS from_email, w.name AS workspace_name,"
    + _ATTACHMENTS
    + " FROM reports r LEFT JOIN users u ON u.id = r.user_id"
    " LEFT JOIN workspaces w ON w.id = r.workspace_id"
)


def _report(row: dict[str, Any]) -> dict[str, Any]:
    """A report as its sender sees it."""
    return {
        "id": str(row["id"]),
        "kind": row["kind"],
        "message": row["message"],
        "details": row["details"],
        "chat": row["chat"],
        "status": row["status"],
        "fixedVersion": row["fixed_version"],
        "createdAt": iso(row["created_at"]),
        "attachments": row["attachments"],
        "cleanedAt": iso(row["cleaned_at"]),
    }


def _platform_report(row: dict[str, Any]) -> dict[str, Any]:
    """A report as the platform admins see it: who sent it, where, and their own note."""
    return {
        **_report(row),
        "from": (
            {"id": str(row["from_id"]), "name": row["from_name"], "email": row["from_email"]}
            if row["from_id"]
            else None
        ),
        "workspace": (
            {"id": str(row["workspace_id"]), "name": row["workspace_name"]}
            if row["workspace_id"]
            else None
        ),
        "note": row["note"],
        "revision": row["revision"],
        "updatedAt": iso(row["updated_at"]),
    }


async def new_reports(conn: AsyncConnection) -> int:
    """How many nobody has looked at yet."""
    cur = await conn.execute("SELECT count(*)::int FROM reports WHERE status = 'new'")
    row = await cur.fetchone()
    return row[0] if row else 0


@asynccontextmanager
async def _scoped(storage: Storage, user_id: str) -> AsyncGenerator[AsyncConnection]:
    """One transaction for this user, as the restricted role when row security is on."""
    if storage.row_security:
        async with as_user(storage.pool, user_id, storage.role) as conn:
            yield conn
    else:
        async with storage.pool.connection() as conn, conn.transaction():
            yield conn


async def _may_send(conn: AsyncConnection, user_id: str) -> None:
    cur = await conn.execute(
        "SELECT count(*) FROM reports WHERE user_id = %s AND created_at > now() - interval '1 hour'",
        (user_id,),
    )
    row = await cur.fetchone()
    if row and row[0] >= MAX_PER_HOUR:
        raise ReportError(429, TOO_MANY)


async def _store(storage: Storage, images: list[tuple[bytes, str]]) -> list[str]:
    """
    Puts the screenshots in the object store, listed for deletion in an hour
    unless a report keeps them by then; their ids.
    """
    ids = [str(uuid.uuid4()) for _ in images]
    if not ids:
        return []
    async with storage.pool.connection() as conn:
        await conn.execute(
            "INSERT INTO report_object_cleanup (id, due) "
            "SELECT i, now() + interval '1 hour' FROM unnest(%s::uuid[]) i",
            (ids,),
        )
    blobs = storage.require_blobs()
    try:
        for attachment, (image, mime) in zip(ids, images, strict=True):
            await blobs.put_object(object_key(attachment), image, mime)
    except Exception:
        await _discard(storage, ids)
        raise
    return ids


async def _discard(storage: Storage, ids: list[str]) -> None:
    """
    Deletes the bytes of a report that wasn't kept. They stay listed, so what
    can't be deleted now, or still arrives after this, goes with the next clean-up.
    """
    for attachment in ids:
        with contextlib.suppress(Exception):
            await storage.require_blobs().delete_object(object_key(attachment))


async def send_report(storage: Storage, user_id: str, body: dict[str, Any]) -> dict[str, Any]:
    kind, workspace = body.get("kind"), body.get("workspaceId")
    if kind not in KINDS:
        raise ReportError(400, "kind must be problem or idea")
    message = _text(body.get("message"), MAX_MESSAGE, "message")
    if not message:
        raise ReportError(400, "Say what happened")
    if workspace is not None and not (isinstance(workspace, str) and is_uuid(workspace)):
        raise ReportError(400, "workspaceId must be a workspace's id or null")
    details, chat = _details(body.get("details")), _chat(body.get("chat"))
    images = await asyncio.to_thread(_screenshots, body.get("screenshots"))
    ids = await _store(storage, images)
    try:
        async with _scoped(storage, user_id) as conn:
            # One at a time for each person, so the limit counts them all.
            await conn.execute(
                "SELECT pg_advisory_xact_lock(hashtextextended('report:' || %s, 0))", (user_id,)
            )
            await _may_send(conn, user_id)
            if workspace is not None:
                cur = await conn.execute("SELECT workspace_member(%s, %s)", (workspace, user_id))
                row = await cur.fetchone()
                if not (row and row[0]):
                    raise ReportError(400, "You aren't in that workspace")
            cur = await conn.execute(
                """
                INSERT INTO reports (user_id, workspace_id, kind, message, details, chat)
                VALUES (%s, %s, %s, %s, %s, %s) RETURNING id""",
                (
                    user_id,
                    workspace,
                    kind,
                    message,
                    Jsonb(details) if details else None,
                    Jsonb(chat) if chat else None,
                ),
            )
            row = await cur.fetchone()
            assert row is not None
            for n, (attachment, (image, mime)) in enumerate(zip(ids, images, strict=True)):
                await conn.execute(
                    """
                    INSERT INTO report_attachments (id, report_id, position, mime, size)
                    VALUES (%s, %s, %s, %s, %s)""",
                    (attachment, row[0], n, mime, len(image)),
                )
            rows = conn.cursor(row_factory=dict_row)
            await rows.execute(_OWN + " WHERE r.id = %s", (row[0],))
            sent = await rows.fetchone()
            assert sent is not None
    except Exception:
        await _discard(storage, ids)
        raise
    return _report(sent)


async def own_reports(
    storage: Storage, user_id: str, before: int | None, limit: int
) -> dict[str, Any]:
    """The user's own reports, newest first."""
    async with _scoped(storage, user_id) as conn:
        cur = conn.cursor(row_factory=dict_row)
        await cur.execute(
            _OWN
            + " WHERE r.user_id = %(user)s AND (%(before)s::bigint IS NULL OR r.seq < %(before)s)"
            " ORDER BY r.seq DESC LIMIT %(limit)s",
            {"user": user_id, "before": before, "limit": limit + 1},
        )
        rows = await cur.fetchall()
    return _page(rows, limit, _report)


def _page(
    rows: list[dict[str, Any]], limit: int, shown: Callable[[dict[str, Any]], dict[str, Any]]
) -> dict[str, Any]:
    page = rows[:limit]
    return {
        "reports": [shown(row) for row in page],
        "next": str(page[-1]["seq"]) if len(rows) > limit else None,
    }


async def screenshot(
    storage: Storage, platform: Platform, user_id: str, report_id: str, attachment_id: str
) -> tuple[bytes, str]:
    """
    One screenshot of that report, for its sender and whoever is a platform
    admin right now. Not found for anyone else, as for one that isn't there.
    """
    if not (is_uuid(report_id) and is_uuid(attachment_id)):
        raise ReportError(404, NOT_FOUND)
    admin = (await platform.standing(user_id)).admin
    async with storage.pool.connection() as conn:
        cur = await conn.execute(
            """
            SELECT a.id, a.mime FROM report_attachments a JOIN reports r ON r.id = a.report_id
            WHERE a.id = %s AND r.id = %s AND (%s OR r.user_id = %s)""",
            (attachment_id, report_id, admin, user_id),
        )
        row = await cur.fetchone()
    if row is None:
        raise ReportError(404, NOT_FOUND)
    try:
        return await storage.require_blobs().get_object(object_key(str(row[0]))), row[1]
    except Exception as err:
        if is_not_found(err):  # Deleted between the two.
            raise ReportError(404, NOT_FOUND) from err
        raise


# The platform admins' side


async def all_reports(
    pool: AsyncConnectionPool,
    status: str | None,
    kind: str | None,
    before: int | None,
    limit: int,
) -> dict[str, Any]:
    async with pool.connection() as conn:
        cur = conn.cursor(row_factory=dict_row)
        await cur.execute(
            _ALL + " WHERE (%(status)s::text IS NULL OR r.status = %(status)s)"
            " AND (%(kind)s::text IS NULL OR r.kind = %(kind)s)"
            " AND (%(before)s::bigint IS NULL OR r.seq < %(before)s)"
            " ORDER BY r.seq DESC LIMIT %(limit)s",
            {"status": status, "kind": kind, "before": before, "limit": limit + 1},
        )
        rows = await cur.fetchall()
    return _page(rows, limit, _platform_report)


type Hold = Callable[[AsyncConnection], Awaitable[None]]


async def change_report(
    pool: AsyncConnectionPool, hold: Hold, report_id: str, body: dict[str, Any]
) -> dict[str, Any]:
    """
    Changes what the admins keep about a report. `revision` is the one the
    admin saw: 409 when someone changed it since. `hold` checks in this
    transaction that they are still an admin.
    """
    if not is_uuid(report_id):
        raise ReportError(404, NOT_FOUND)
    revision = body.get("revision")
    if not isinstance(revision, int) or isinstance(revision, bool):
        raise ReportError(400, "Expected the revision this change is for")
    known = {"status", "fixedVersion", "note"} & body.keys()
    if not known:
        raise ReportError(400, "Expected status, fixedVersion or note")
    if "status" in body and body["status"] not in STATUSES:
        raise ReportError(400, f"status must be one of {', '.join(STATUSES)}")
    texts = {
        name: _text(body[name], longest, name) or None if body.get(name) is not None else None
        for name, longest in (("fixedVersion", MAX_VERSION), ("note", MAX_NOTE))
    }
    async with pool.connection() as conn, conn.transaction():
        await hold(conn)
        cur = conn.cursor(row_factory=dict_row)
        await cur.execute(
            "SELECT status, fixed_version, note, revision FROM reports WHERE id = %s FOR UPDATE",
            (report_id,),
        )
        now = await cur.fetchone()
        if now is None:
            raise ReportError(404, NOT_FOUND)
        if now["revision"] != revision:
            raise ReportError(409, CHANGED)
        status = body.get("status", now["status"])
        version = texts["fixedVersion"] if "fixedVersion" in body else now["fixed_version"]
        await conn.execute(
            """
            UPDATE reports SET status = %(status)s, fixed_version = %(version)s, note = %(note)s,
              closed_at = CASE WHEN %(done)s THEN coalesce(closed_at, now()) END,
              revision = revision + 1, updated_at = now()
            WHERE id = %(id)s""",
            {
                "id": report_id,
                "status": status,
                # Only a fixed report has one.
                "version": version if status == "fixed" else None,
                "note": texts["note"] if "note" in body else now["note"],
                "done": status in DONE,
            },
        )
        await cur.execute(_ALL + " WHERE r.id = %s", (report_id,))
        after = await cur.fetchone()
        assert after is not None
    return _platform_report(after)


def _revision_named(header: str | None) -> int:
    """The one revision an If-Match header names, quoted or bare."""
    named = re.fullmatch(r'("?)([0-9]{1,9})\1', js_trim(header or ""))
    if named is None:
        raise ReportError(400, "Name the revision to delete in If-Match")
    return int(named[2])


async def delete_report(storage: Storage, hold: Hold, report_id: str, revision: int) -> None:
    """
    Deletes a report and its screenshots, unless someone changed it since the
    `revision` the admin saw (412). Bytes the store can't delete now go with a
    later clean-up.
    """
    if not is_uuid(report_id):
        raise ReportError(404, NOT_FOUND)
    async with storage.pool.connection() as conn, conn.transaction():
        await hold(conn)
        cur = await conn.execute(
            "SELECT revision FROM reports WHERE id = %s FOR UPDATE", (report_id,)
        )
        now = await cur.fetchone()
        if now is None:
            raise ReportError(404, NOT_FOUND)
        if now[0] != revision:
            raise ReportError(412, CHANGED)
        cur = await conn.execute(
            "SELECT id FROM report_attachments WHERE report_id = %s", (report_id,)
        )
        ids = [str(row[0]) for row in await cur.fetchall()]
        await conn.execute("DELETE FROM reports WHERE id = %s", (report_id,))
    if ids:
        try:
            await _forget(storage.pool, storage.require_blobs(), ids)
        except Exception as err:
            logger.warning("[reports] can't delete a report's screenshots yet: %s", err)


# Routes


def _send(status: int, body: Any) -> JSONResponse:
    return JSONResponse(body, status_code=status, headers={"Cache-Control": "no-store"})


def _choice(request: Request, name: str, known: tuple[str, ...]) -> str | None:
    value = request.query_params.get(name)
    if value is not None and value not in known:
        raise ReportError(400, f"{name} must be one of {', '.join(known)}")
    return value


def _paging(request: Request) -> tuple[int | None, int]:
    limit = _whole(request.query_params.get("limit"), "limit") or PAGE
    return _whole(request.query_params.get("before"), "before"), min(limit, MAX_PAGE)


async def platform_reports(
    request: Request, platform: Platform, admin: str, parts: list[str]
) -> Response:
    """/platform/reports and /platform/reports/<id>, for someone platform.py found to be an admin."""
    storage: Storage = request.app.state.storage

    async def hold(conn: AsyncConnection) -> None:
        await platform.hold(conn, admin)

    if not parts and request.method == "GET":
        status, kind = _choice(request, "status", STATUSES), _choice(request, "kind", KINDS)
        return _send(200, await all_reports(storage.pool, status, kind, *_paging(request)))
    if len(parts) == 1 and request.method == "PATCH":
        body = await read_json(request)  # at most 64 KiB
        if body is None:
            raise ReportError(400, "Expected {revision, status?, fixedVersion?, note?}")
        return _send(200, {"report": await change_report(storage.pool, hold, parts[0], body)})
    if len(parts) == 1 and request.method == "DELETE":
        revision = _revision_named(request.headers.get("if-match"))
        await delete_report(storage, hold, parts[0], revision)
        return Response(status_code=204, headers={"Cache-Control": "no-store"})
    return _send(
        405 if len(parts) < 2 else 404,
        {"error": "Method not allowed" if len(parts) < 2 else "Not found"},
    )


async def _route(request: Request, user_id: str) -> Response:
    storage: Storage = request.app.state.storage
    parts = [p for p in request.url.path.split("/")[2:] if p]
    if not parts and request.method == "GET":
        page = await own_reports(storage, user_id, *_paging(request))
        days = request.app.state.settings.report_retention_days
        return _send(200, {**page, "retentionDays": days})
    if not parts and request.method == "POST":
        # Before the body is read: it can be megabytes.
        async with _scoped(storage, user_id) as conn:
            await _may_send(conn, user_id)
        data = await read_body(request, MAX_BODY_BYTES)
        if data is None:
            raise ReportError(413, TOO_LARGE)
        try:
            body = await parse_body(data) if declares_json(request) else None
        except ValueError:
            body = None
        if not isinstance(body, dict):
            raise ReportError(400, "Expected a report as JSON")
        return _send(201, {"report": await send_report(storage, user_id, body)})
    if len(parts) == 3 and parts[1] == "attachments" and request.method == "GET":
        image, mime = await screenshot(
            storage, request.app.state.platform, user_id, parts[0], parts[2]
        )
        return Response(
            image,
            media_type=mime,
            headers={
                # As for stored files: it must not act as a page of the app.
                "Content-Security-Policy": "sandbox",
                "X-Content-Type-Options": "nosniff",
                "Cache-Control": "no-store",
            },
        )
    if not parts or (len(parts) == 3 and parts[1] == "attachments"):
        return _send(405, {"error": "Method not allowed"})
    return _send(404, {"error": "Not found"})


@router.api_route("/reports", methods=ALL_METHODS, include_in_schema=False)
@router.api_route("/reports/{rest:path}", methods=ALL_METHODS, include_in_schema=False)
async def reports_route(request: Request) -> Response:
    state = request.app.state
    if not await state.storage_ready():
        return _send(503, {"error": "Storage is starting"})
    try:
        principal = await identify(
            request, state.storage.access, state.settings.auth_secret, storage_tokens=True
        )
        if principal is None:
            return _send(401, {"error": "Sign in to use the workspace"})
        if principal.via:
            return _send(403, {"error": NOT_FOR_CLAUDE})
        return await _route(request, principal.user_id)
    except ReportError as err:
        return _send(err.status, {"error": str(err)})
    except Exception:
        logger.exception("[reports] request failed")
        return _send(500, {"error": "Storage error"})
