"""Announcements: what the platform admins tell everyone (migrations/049_announcements.sql).

    GET   /announcements                    -> {announcements: [Announcement], now}   the current ones
    POST  /announcements/<id>/dismiss       {round} -> the same, after closing that round for yourself
    GET   /platform/announcements           -> {announcements: [PlatformAnnouncement]}   current and past
    POST  /platform/announcements           {kind, text, link, startsAt, endsAt, showUntil} -> {announcement}
    PATCH /platform/announcements/<id>      {revision, ...the same fields, showAgain?} or
                                            {revision, end: true} -> {announcement}

Anyone signed in reads the current ones, whatever workspaces they are in, but
not who wrote them: only platform admins see who the platform admins are.
platform.py checks that a /platform request is from one, and a change checks it
again in its own transaction (`Hold`).

Closing one names the round that was on screen. The stored round only goes up,
so a request that arrives late or twice can neither close a newer round nor
open one that was closed.

A change is heard on the change stream of everyone (GET /files?watch), and
closing one on that person's own streams, in whichever workspace. The event
says only that announcements changed; the app then asks for them again.
"""

from __future__ import annotations

import logging
import re
from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from datetime import UTC, datetime
from typing import Any, LiteralString
from urllib.parse import urlsplit

from fastapi import APIRouter, Request
from fastapi.responses import JSONResponse, Response
from psycopg import AsyncConnection
from psycopg.rows import dict_row
from psycopg_pool import AsyncConnectionPool

from .access import is_uuid, iso
from .identity import identify
from .paths import js_trim, utf16_len
from .request_body import read_json
from .storage import notify_people
from .unserved import ALL_METHODS

logger = logging.getLogger("api")
router = APIRouter()

KINDS = ("info", "maintenance")
MAX_TEXT = 300
MAX_LINK = 2000
# The admins' list: every current one, and the latest past ones up to this many in all.
MAX_LISTED = 100

NOT_FOUND = "Announcement not found"
NOT_FOR_CLAUDE = "Claude and pipelines can't read or write announcements"
CHANGED = "Someone changed this announcement since you opened it; look at it again"
ENDED = "This announcement has ended; publish a new one instead"
FIELDS = "Expected {kind, text, link, startsAt, endsAt, showUntil}"

EVENT = {"op": "announcement"}
# Postgres takes no NUL, half a surrogate pair isn't text, and no other control
# character belongs in a banner. Line breaks and tabs are spaces by then.
_NOT_TEXT = re.compile("[\x00-\x1f\x7f-\x9f\ud800-\udfff]")

# Checks in a change's own transaction that its caller is still a platform admin (Platform.hold).
type Hold = Callable[[AsyncConnection, str], Awaitable[None]]


class AnnouncementError(Exception):
    def __init__(self, status: int, message: str, *, changed: bool = False) -> None:
        super().__init__(message)
        self.status = status
        self.changed = changed

    def answer(self) -> JSONResponse:
        return _send(
            self.status, {"error": str(self), **({"changed": True} if self.changed else {})}
        )


@dataclass(frozen=True)
class Content:
    """What an admin writes."""

    kind: str
    text: str
    link: str | None
    starts_at: datetime | None
    ends_at: datetime | None
    show_until: datetime


# What a request says


def _text(value: Any) -> str:
    if not isinstance(value, str):
        raise AnnouncementError(400, FIELDS)
    # One line: a banner has no paragraphs.
    text = js_trim(re.sub(r"\s+", " ", value))
    if _NOT_TEXT.search(text):
        raise AnnouncementError(400, "The text has characters that can't be shown")
    if not text:
        raise AnnouncementError(400, "Write something first")
    if utf16_len(text) > MAX_TEXT:
        raise AnnouncementError(400, f"The text can be at most {MAX_TEXT} characters")
    return text


def _link(value: Any) -> str | None:
    """An https address, without a user name that could pass for the host; None for none."""
    if value is None or value == "":
        return None
    problem = AnnouncementError(400, "The link must be a full https:// address")
    if not isinstance(value, str) or len(value) > MAX_LINK or re.search(r"[\s\\]", value):
        raise problem
    if _NOT_TEXT.search(value):
        raise problem
    try:
        parts = urlsplit(value)
        _ = parts.port  # raises for a port that isn't one
    except ValueError:
        raise problem from None
    if parts.scheme != "https" or not parts.hostname or "@" in parts.netloc:
        raise problem
    return value


def _time(value: Any, name: str) -> datetime:
    problem = AnnouncementError(400, f"{name} must be a time with its time zone")
    if not isinstance(value, str):
        raise problem
    try:
        time = datetime.fromisoformat(value)
        if time.tzinfo is None:
            raise problem
        return time.astimezone(UTC)
    except ValueError, OverflowError:
        raise problem from None


def _content(body: dict[str, Any]) -> Content:
    if body.get("kind") not in KINDS:
        raise AnnouncementError(400, FIELDS)
    starts = ends = None
    if body["kind"] == "maintenance":
        starts, ends = _time(body.get("startsAt"), "startsAt"), _time(body.get("endsAt"), "endsAt")
        if ends <= starts:
            raise AnnouncementError(400, "The maintenance must end after it starts")
    elif body.get("startsAt") is not None or body.get("endsAt") is not None:
        raise AnnouncementError(400, "Only maintenance has a start and an end")
    until = _time(body.get("showUntil"), "showUntil")
    if until <= datetime.now(UTC):
        raise AnnouncementError(400, "Show until must be in the future")
    return Content(
        body["kind"], _text(body.get("text")), _link(body.get("link")), starts, ends, until
    )


# For everyone

_CURRENT: LiteralString = "a.ended_at IS NULL AND a.show_until > now()"


def _shown(row: dict[str, Any]) -> dict[str, Any]:
    return {
        "id": str(row["id"]),
        "round": row["round"],
        "kind": row["kind"],
        "text": row["text"],
        "link": row["link"],
        "startsAt": iso(row["starts_at"]),
        "endsAt": iso(row["ends_at"]),
        "showUntil": iso(row["show_until"]),
    }


async def current(pool: AsyncConnectionPool, user_id: str) -> dict[str, Any]:
    """
    The current ones, maintenance first and then the newest, and whether the
    user closed each. `now` is the server's clock, so the app can tell how long
    each still shows whatever its own clock says.
    """
    async with pool.connection() as conn:
        cur = conn.cursor(row_factory=dict_row)
        await cur.execute(
            """
            SELECT a.*, coalesce(d.round >= a.round, false) AS closed
            FROM announcements a
            LEFT JOIN announcement_dismissals d ON d.announcement_id = a.id AND d.user_id = %s
            WHERE """
            + _CURRENT
            + " ORDER BY a.kind = 'maintenance' DESC, a.created_at DESC, a.id",
            (user_id,),
        )
        rows = await cur.fetchall()
    return {
        "announcements": [{**_shown(row), "closed": row["closed"]} for row in rows],
        "now": iso(datetime.now(UTC)),
    }


async def dismiss(pool: AsyncConnectionPool, user_id: str, announcement_id: str, seen: Any) -> None:
    """
    Closes the round the user was looking at, for that user. An older round
    than the one showing now changes nothing.
    """
    if not isinstance(seen, int) or isinstance(seen, bool) or seen < 1:
        raise AnnouncementError(400, "Expected {round: number}, the one that was on screen")
    if not is_uuid(announcement_id):
        raise AnnouncementError(404, NOT_FOUND)
    async with pool.connection() as conn, conn.transaction():
        cur = await conn.execute(
            "SELECT round FROM announcements WHERE id = %s", (announcement_id,)
        )
        row = await cur.fetchone()
        if row is None:
            raise AnnouncementError(404, NOT_FOUND)
        if seen > row[0]:
            raise AnnouncementError(400, "That round hasn't been shown yet")
        if seen < row[0]:
            return
        cur = await conn.execute(
            """
            INSERT INTO announcement_dismissals AS d (announcement_id, user_id, round)
            VALUES (%s, %s, %s)
            ON CONFLICT (announcement_id, user_id) DO UPDATE SET round = EXCLUDED.round
            WHERE d.round < EXCLUDED.round
            RETURNING 1""",
            (announcement_id, user_id, seen),
        )
        if await cur.fetchone():
            await notify_people(conn, EVENT, user_id)


# For the platform admins

_ALL: LiteralString = (
    "SELECT a.*, " + _CURRENT + " AS current, u.name AS by_name"
    " FROM announcements a LEFT JOIN users u ON u.id = a.created_by"
)


def _managed(row: dict[str, Any]) -> dict[str, Any]:
    return {
        **_shown(row),
        "revision": row["revision"],
        "current": row["current"],
        "endedAt": iso(row["ended_at"]),
        "createdAt": iso(row["created_at"]),
        "createdBy": (
            {"id": str(row["created_by"]), "name": row["by_name"]} if row["created_by"] else None
        ),
    }


async def _one(conn: AsyncConnection, announcement_id: str) -> dict[str, Any]:
    cur = conn.cursor(row_factory=dict_row)
    await cur.execute(_ALL + " WHERE a.id = %s", (announcement_id,))
    row = await cur.fetchone()
    assert row is not None
    return _managed(row)


async def _log(conn: AsyncConnection, admin: str, action: str, row_id: str, text: str) -> None:
    await conn.execute(
        """
        INSERT INTO platform_log (actor_id, action, announcement_id, announcement_text)
        VALUES (%s, %s, %s, %s)""",
        (admin, action, row_id, text),
    )


async def list_all(pool: AsyncConnectionPool) -> list[dict[str, Any]]:
    """The current ones, then the past ones, each newest first."""
    async with pool.connection() as conn:
        cur = conn.cursor(row_factory=dict_row)
        await cur.execute(
            _ALL + " ORDER BY current DESC, a.created_at DESC, a.id LIMIT %s", (MAX_LISTED,)
        )
        return [_managed(row) for row in await cur.fetchall()]


async def publish(
    pool: AsyncConnectionPool, hold: Hold, admin: str, body: dict[str, Any]
) -> dict[str, Any]:
    new = _content(body)
    async with pool.connection() as conn, conn.transaction():
        await hold(conn, admin)
        cur = await conn.execute(
            """
            INSERT INTO announcements (kind, text, link, starts_at, ends_at, show_until, created_by)
            VALUES (%s, %s, %s, %s, %s, %s, %s) RETURNING id""",
            (new.kind, new.text, new.link, new.starts_at, new.ends_at, new.show_until, admin),
        )
        row = await cur.fetchone()
        assert row is not None
        await _log(conn, admin, "announcement.publish", str(row[0]), new.text)
        await notify_people(conn, EVENT)
        return await _one(conn, str(row[0]))


async def change(
    pool: AsyncConnectionPool, hold: Hold, admin: str, announcement_id: str, body: dict[str, Any]
) -> dict[str, Any]:
    """
    Edits a current one, or ends it. `revision` is the one the admin saw: 409
    when someone changed it since. `showAgain` starts a new round, which shows
    it to the people who closed it too.
    """
    revision = body.get("revision")
    if not isinstance(revision, int) or isinstance(revision, bool):
        raise AnnouncementError(400, "Expected the revision this change is for")
    end, again = body.get("end", False), body.get("showAgain", False)
    if not isinstance(end, bool) or not isinstance(again, bool):
        raise AnnouncementError(400, "end and showAgain are true or false")
    new = None if end else _content(body)
    if not is_uuid(announcement_id):
        raise AnnouncementError(404, NOT_FOUND)
    async with pool.connection() as conn, conn.transaction():
        await hold(conn, admin)
        cur = conn.cursor(row_factory=dict_row)
        # In a statement of its own: a change that was waited for is then seen.
        await cur.execute(
            "SELECT 1 FROM announcements WHERE id = %s FOR UPDATE", (announcement_id,)
        )
        if await cur.fetchone() is None:
            raise AnnouncementError(404, NOT_FOUND)
        await cur.execute(
            "SELECT a.revision, a.text, "
            + _CURRENT
            + " AS current FROM announcements a WHERE a.id = %s",
            (announcement_id,),
        )
        now = await cur.fetchone()
        assert now is not None
        if now["revision"] != revision:
            raise AnnouncementError(409, CHANGED, changed=True)
        if not now["current"]:
            raise AnnouncementError(409, ENDED)
        if new is None:
            await conn.execute(
                "UPDATE announcements SET ended_at = now(), revision = revision + 1 WHERE id = %s",
                (announcement_id,),
            )
            await _log(conn, admin, "announcement.end", announcement_id, now["text"])
        else:
            await conn.execute(
                """
                UPDATE announcements SET kind = %s, text = %s, link = %s, starts_at = %s,
                  ends_at = %s, show_until = %s, revision = revision + 1, round = round + %s
                WHERE id = %s""",
                (
                    new.kind,
                    new.text,
                    new.link,
                    new.starts_at,
                    new.ends_at,
                    new.show_until,
                    int(again),
                    announcement_id,
                ),
            )
            await _log(conn, admin, "announcement.edit", announcement_id, new.text)
        await notify_people(conn, EVENT)
        return await _one(conn, announcement_id)


# Routes


def _send(status: int, body: Any) -> JSONResponse:
    return JSONResponse(body, status_code=status, headers={"Cache-Control": "no-store"})


async def platform_announcements(
    request: Request, pool: AsyncConnectionPool, hold: Hold, admin: str, parts: list[str]
) -> Response:
    """/platform/announcements and /platform/announcements/<id>, for someone platform.py found to be an admin."""
    if len(parts) > 1:
        return _send(404, {"error": "Not found"})
    if not parts and request.method == "GET":
        return _send(200, {"announcements": await list_all(pool)})
    if request.method != ("PATCH" if parts else "POST"):
        return _send(405, {"error": "Method not allowed"})
    body = await read_json(request)  # at most 64 KiB
    if not isinstance(body, dict):
        raise AnnouncementError(400, FIELDS)
    if parts:
        return _send(200, {"announcement": await change(pool, hold, admin, parts[0], body)})
    return _send(201, {"announcement": await publish(pool, hold, admin, body)})


async def _route(request: Request, pool: AsyncConnectionPool, user_id: str) -> Response:
    parts = [p for p in request.url.path.split("/")[2:] if p]
    if not parts:
        if request.method != "GET":
            return _send(405, {"error": "Method not allowed"})
    elif len(parts) == 2 and parts[1] == "dismiss":
        if request.method != "POST":
            return _send(405, {"error": "Method not allowed"})
        body = await read_json(request)  # at most 64 KiB
        await dismiss(
            pool, user_id, parts[0], body.get("round") if isinstance(body, dict) else None
        )
    else:
        return _send(404, {"error": "Not found"})
    return _send(200, await current(pool, user_id))


@router.api_route("/announcements", methods=ALL_METHODS, include_in_schema=False)
@router.api_route("/announcements/{rest:path}", methods=ALL_METHODS, include_in_schema=False)
async def announcements_route(request: Request) -> Response:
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
        return await _route(request, state.storage.pool, principal.user_id)
    except AnnouncementError as err:
        return err.answer()
    except Exception:
        logger.exception("[announcements] request failed")
        return _send(500, {"error": "Storage error"})
