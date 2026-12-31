"""Notifications: what happened that involves you, for the bell (migrations/050_notifications.sql).

    GET   /notifications[?limit=&cursor=]   -> {notifications: [Notification], nextCursor, unread}
    POST  /notifications/read               {items: [{id, revision}]} -> {unread}

They are the user's own, from every workspace they are in, so the requests name
none. A row holds only references. What a line says is read with the access
the user has now, so a line about something they can no longer open isn't
listed or counted, and neither is one of a workspace they left.

Several things about the same subject make one unread line. Marking read names
the revision that was on screen: a line that something was added to since stays
unread. There is no "everything until now", since what a transaction adds can
appear after the list was read with an earlier time.

Each row is written in the transaction of what it tells about (`chat_shared`,
`proposal_decided`), by a database function that works out who hears. The change
stream (GET /files?watch) tells those people only that something changed, in
whichever workspace their app is open; it then asks for the list again. The
database tells them too when a change of access may take lines away or bring
them back (`notified_look_again`).
"""

from __future__ import annotations

import asyncio
import logging
from collections.abc import Collection
from typing import Any, LiteralString

from fastapi import APIRouter, Request
from fastapi.responses import JSONResponse, Response
from psycopg import AsyncConnection
from psycopg.rows import dict_row
from psycopg_pool import AsyncConnectionPool

from .access import is_uuid, iso
from .chats import read_cursor
from .identity import identify
from .request_body import read_json
from .storage import Storage, notify_people
from .unserved import ALL_METHODS

logger = logging.getLogger("api")
router = APIRouter()

PAGE = 20
MAX_PAGE = 100
MAX_MARKED = 500
MAX_REVISION = 2**31 - 1

FORGET_SECONDS = 60 * 60
# Read ones for 30 days, unread ones for 90.
FORGET_OLD = """
    DELETE FROM notifications
    WHERE read_at < now() - interval '30 days'
       OR (read_at IS NULL AND at < now() - interval '90 days')"""

NOT_FOR_CLAUDE = "Claude and pipelines can't read notifications"
ITEMS = f"Expected {{items: [{{id, revision}}]}}, at most {MAX_MARKED} of them"
EVENT = {"op": "notification"}


class NotificationError(ValueError):
    """A bad request: answered with 400."""


async def forget_old(pool: AsyncConnectionPool) -> None:
    """Deletes old ones, for as long as the server runs."""
    while True:
        try:
            async with pool.connection() as conn:
                await conn.execute(FORGET_OLD)
        except Exception as err:  # Next time, as the database may be down.
            logger.warning("[notifications] can't delete old ones: %s", err)
        await asyncio.sleep(FORGET_SECONDS)


# Written with what they are about, in its transaction


async def _tell(conn: AsyncConnection, people: Collection[str]) -> None:
    for user_id in sorted(people):
        await notify_people(conn, EVENT, user_id)


async def share_readers(conn: AsyncConnection, share_id: str, owner_id: str) -> set[str]:
    """Who can open the user's shared chat now, besides them."""
    cur = await conn.execute("SELECT chat_share_readers(%s, %s)", (share_id, owner_id))
    return {str(row[0]) for row in await cur.fetchall()}


async def chat_shared(
    conn: AsyncConnection, share_id: str, owner_id: str, before: Collection[str]
) -> None:
    """
    After a chat's share was saved: notifies who can open it now and couldn't
    (`before`: share_readers() then). Who no longer can is told to look too, as
    their line about it is gone.
    """
    after = await share_readers(conn, share_id, owner_id)
    await conn.execute("SELECT notify_chat_shared(%s, %s::uuid[])", (share_id, sorted(before)))
    await _tell(conn, after ^ set(before))


async def chat_unshared(conn: AsyncConnection, before: Collection[str]) -> None:
    """After a share was deleted, and the lines about it with it."""
    await _tell(conn, before)


async def proposal_decided(conn: AsyncConnection, proposal_id: str) -> None:
    """After a proposal was accepted or rejected: notifies its author."""
    cur = await conn.execute("SELECT notify_proposal_decided(%s)", (proposal_id,))
    await _tell(conn, [str(row[0]) for row in await cur.fetchall()])


# Read by the person they are for

# Those the user may still see, with what their lines say.
_VISIBLE: LiteralString = """
    SELECT n.id, n.revision, n.kind, n.events, n.at, n.at::text AS at_text, n.read_at,
           n.actor_id, actor.name AS actor_name,
           w.id AS workspace_id, w.slug AS workspace_slug, w.name AS workspace_name,
           s.id AS share_id, s.title AS share_title,
           p.id AS proposal_id, p.path, p.status AS decision, p.author_type AS proposal_author,
           d.id AS node_id, d.name AS node_name,
           p.id IS NOT NULL AND EXISTS (
             SELECT 1 FROM files f
             WHERE f.workspace_id = p.workspace_id AND f.node_id IS NOT DISTINCT FROM p.node_id
               AND f.experiment_id IS NULL AND f.path = p.path AND f.deleted_at IS NULL
           ) AS file_exists
    FROM notifications n
    JOIN workspaces w ON w.id = n.workspace_id AND w.status = 'active'
    LEFT JOIN users actor ON actor.id = n.actor_id
    LEFT JOIN chat_shares s ON s.id = n.share_id
    LEFT JOIN proposals p ON p.id = n.proposal_id
    LEFT JOIN nodes d ON d.id = p.node_id AND d.deleted_at IS NULL
    WHERE n.user_id = %(user)s AND workspace_member(n.workspace_id, %(user)s)
      AND CASE n.kind
        WHEN 'chat_share' THEN s.id = ANY (ARRAY(SELECT chat_shares_with(%(user)s)))
        WHEN 'proposal' THEN (p.node_id IS NULL OR d.id IS NOT NULL)
          AND place_rank(p.workspace_id, %(user)s, p.node_id, NULL) >= 1
      END"""


def _line(row: dict[str, Any]) -> dict[str, Any]:
    return {
        "id": str(row["id"]),
        "revision": row["revision"],
        "kind": row["kind"],
        "events": row["events"],
        "at": iso(row["at"]),
        "read": row["read_at"] is not None,
        "by": {"id": str(row["actor_id"]), "name": row["actor_name"]} if row["actor_id"] else None,
        "workspace": {
            "id": str(row["workspace_id"]),
            "slug": row["workspace_slug"],
            "name": row["workspace_name"],
        },
        "sharedChat": (
            {"id": str(row["share_id"]), "title": row["share_title"]} if row["share_id"] else None
        ),
        "proposal": (
            {
                "id": str(row["proposal_id"]),
                "decision": row["decision"],
                "author": row["proposal_author"],
                "path": row["path"],
                "node": (
                    {"id": str(row["node_id"]), "name": row["node_name"]}
                    if row["node_id"]
                    else None
                ),
                "fileExists": row["file_exists"],
            }
            if row["proposal_id"]
            else None
        ),
    }


async def _unread(conn: AsyncConnection, user_id: str) -> int:
    cur = await conn.execute(
        "SELECT count(*)::int FROM (" + _VISIBLE + " AND n.read_at IS NULL) seen",
        {"user": user_id},
    )
    row = await cur.fetchone()
    assert row is not None
    return row[0]


async def listed(
    storage: Storage, user_id: str, limit: int = PAGE, cursor: str | None = None
) -> dict[str, Any]:
    """
    The user's own, newest first, a page at a time, and how many are unread in
    all. One statement reads both, so the count fits the lines.
    """
    after: tuple[str | None, str | None] = (None, None)
    if cursor:
        after = read_cursor(cursor)
        if not is_uuid(after[1] or ""):
            raise NotificationError("Invalid cursor")
    async with storage.as_person(user_id) as conn:
        cur = conn.cursor(row_factory=dict_row)
        await cur.execute(
            "WITH mine AS MATERIALIZED ("
            + _VISIBLE
            + """), page AS (
              SELECT * FROM mine
              WHERE %(at)s::text IS NULL OR (at, id) < (%(at)s::timestamptz, %(id)s::uuid)
              ORDER BY at DESC, id DESC LIMIT %(limit)s
            )
            SELECT total.unread, page.*
            FROM (SELECT count(*) FILTER (WHERE read_at IS NULL)::int AS unread FROM mine) total
            LEFT JOIN page ON true
            ORDER BY page.at DESC, page.id DESC""",
            {"user": user_id, "at": after[0], "id": after[1], "limit": limit + 1},
        )
        rows = await cur.fetchall()
    # Without any on the page, the one row has only the count.
    found = [row for row in rows if row["id"] is not None]
    page = found[:limit]
    return {
        "notifications": [_line(row) for row in page],
        "nextCursor": f"{page[-1]['at_text']}|{page[-1]['id']}" if len(found) > limit else None,
        "unread": rows[0]["unread"],
    }


def _marked(body: Any) -> dict[str, int]:
    """The revision each line had on screen, by its id."""
    items = body.get("items") if isinstance(body, dict) else None
    if not isinstance(items, list) or len(items) > MAX_MARKED:
        raise NotificationError(ITEMS)
    marked: dict[str, int] = {}
    for item in items:
        line, revision = (
            (item.get("id"), item.get("revision")) if isinstance(item, dict) else (None, None)
        )
        if not isinstance(line, str) or not is_uuid(line):
            raise NotificationError(ITEMS)
        if type(revision) is not int or not 1 <= revision <= MAX_REVISION:
            raise NotificationError(ITEMS)
        marked[line.lower()] = revision
    return marked


async def mark_read(storage: Storage, user_id: str, body: Any) -> int:
    """
    Marks the lines read that are still as they were on screen, and skips the
    others, also ones that aren't the user's. How many are unread after.
    """
    marked = _marked(body)
    async with storage.as_person(user_id) as conn:
        if marked:
            # In one order, so two tabs marking the same lines don't wait for each other.
            cur = await conn.execute(
                """
                WITH held AS (
                  SELECT n.id FROM notifications n
                  JOIN unnest(%(ids)s::uuid[], %(revisions)s::int[]) AS shown(id, revision)
                    ON shown.id = n.id AND shown.revision = n.revision
                  WHERE n.user_id = %(user)s AND n.read_at IS NULL
                  ORDER BY n.id FOR UPDATE OF n
                )
                UPDATE notifications SET read_at = now() WHERE id IN (SELECT id FROM held)""",
                {"user": user_id, "ids": list(marked), "revisions": list(marked.values())},
            )
            if cur.rowcount:
                await notify_people(conn, EVENT, user_id)  # Their other tabs.
        return await _unread(conn, user_id)


# Routes


def _send(status: int, body: Any) -> JSONResponse:
    return JSONResponse(body, status_code=status, headers={"Cache-Control": "no-store"})


def _limit(request: Request) -> int:
    given = request.query_params.get("limit")
    if given is None:
        return PAGE
    try:
        limit = int(given) if given.isascii() and given.isdigit() else 0
    except ValueError:  # More digits than Python reads.
        limit = 0
    if not 1 <= limit <= MAX_PAGE:
        raise NotificationError(f"limit must be from 1 to {MAX_PAGE}")
    return limit


async def _route(request: Request, storage: Storage, user_id: str) -> Response:
    parts = [p for p in request.url.path.split("/")[2:] if p]
    if parts not in ([], ["read"]):
        return _send(404, {"error": "Not found"})
    if request.method != ("POST" if parts else "GET"):
        return _send(405, {"error": "Method not allowed"})
    if parts:
        body = await read_json(request)  # at most 64 KiB
        return _send(200, {"unread": await mark_read(storage, user_id, body)})
    try:
        page = await listed(storage, user_id, _limit(request), request.query_params.get("cursor"))
    except NotificationError:
        raise
    except ValueError as err:  # read_cursor's
        raise NotificationError(str(err)) from err
    return _send(200, page)


@router.api_route("/notifications", methods=ALL_METHODS, include_in_schema=False)
@router.api_route("/notifications/{rest:path}", methods=ALL_METHODS, include_in_schema=False)
async def notifications_route(request: Request) -> Response:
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
        return await _route(request, state.storage, principal.user_id)
    except NotificationError as err:
        return _send(400, {"error": str(err)})
    except Exception:
        logger.exception("[notifications] request failed")
        return _send(500, {"error": "Storage error"})
