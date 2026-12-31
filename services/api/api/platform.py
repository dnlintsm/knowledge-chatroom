"""The deployment's admins, and the workspace inventory they see.

docs/specs/workspaces.md, "Platform admins" and "Workspace inventory". PLATFORM_ADMINS
names admins on the server (emails or login subjects, as WORKSPACE_CREATORS and
HUB_ADMINS do), and those admins add others here, kept in platform_admins by
account. An added admin does what a named one does, except adding and removing
admins. In local mode the local user is one. Nobody is one by default, and being
one gives nothing else: no membership, no content but what people put in a report, no audit log.

    GET  /platform                          -> {admin, managesAdmins, newReports}: what the caller may do
    GET  /platform/admins                   -> {admins: [PlatformAdmin], managesAdmins}
    POST /platform/admins      {userId}     -> the same, after adding them
    DELETE /platform/admins/<id>            -> the same, after removing the role given here
    GET  /platform/activity?before=&limit=  -> {entries: [PlatformActivityEntry], next}
    GET  /platform/workspaces               -> {workspaces: [PlatformWorkspace]}
    GET  /platform/users?email=             -> {user: {id, name, email}}: who to add
    POST /platform/workspaces/<id>/owners   {userId, fullAccess?} -> {workspace: PlatformWorkspace}
    /platform/announcements                 -> what they tell everyone (announcements.py)

/platform/reports, what people reported from inside the app, is in reports.py.

The list has no content: no node names, files, Experiments, chats, or members
beyond the Owners. Adding an Owner is for a workspace whose Owners can no
longer sign in. It takes the workspace's lock, as role changes do, and with
`fullAccess` also gives that Owner, and only them, Full access on the root.
Both are audited in that workspace's log, with the deployment admin as the
actor. Storage tokens can't use these routes.

A request is checked when it arrives, and one that changes something again
inside its transaction (`hold`), which holds the caller's platform_admins row:
removing them waits for the change, or comes first and the change is refused.
"""

from __future__ import annotations

import logging
from dataclasses import dataclass
from typing import Any

from fastapi import APIRouter, Request
from fastapi.responses import JSONResponse, Response
from psycopg import AsyncConnection
from psycopg.rows import dict_row
from psycopg.types.json import Jsonb
from psycopg_pool import AsyncConnectionPool

from . import announcements
from .access import Principal, is_uuid, iso
from .access import parse_admins as parse_admins
from .identity import identify
from .reports import ReportError, new_reports, platform_reports
from .request_body import read_json
from .workspaces import SHARED_EMAIL, SharedEmail

logger = logging.getLogger("api")
router = APIRouter()

_ALL_METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE"]
NOT_ADMIN = (
    "Only the deployment's admins (PLATFORM_ADMINS, or added by one it names) can open this page"
)
NOT_MANAGER = "Only admins the server names (PLATFORM_ADMINS) add or remove platform admins"
NEEDS_LOGIN = "There is no login here, so there are no other admins to add"
ON_SERVER = "PLATFORM_ADMINS names them on the server: change it there"
NOT_AN_ADMIN = "They aren't a platform admin"
NOT_FOUND = "Workspace not found"
UNKNOWN_USER = "Unknown user: they need to sign in once first"
NOBODY = "Nobody with that email has signed in yet"
NOT_YOURSELF = (
    "Deployment admins can't make themselves Owners: ask another admin, or add someone else"
)
DEFAULT_RECOVERY_IDLE_DAYS = 90
ACTIVITY_PAGE = 50
MAX_ACTIVITY_PAGE = 200

# One row per workspace: no content, and no member beyond the Owners.
_INVENTORY = """
SELECT w.id, w.slug, w.name, w.status, w.created_at,
  c.id AS creator_id, c.name AS creator_name,
  (SELECT count(*)::int FROM workspace_members m WHERE m.workspace_id = w.id) AS members,
  COALESCE((
    SELECT jsonb_agg(jsonb_build_object('id', u.id, 'name', u.name, 'email', u.email,
                                        'lastSeenAt', to_char(u.last_seen_at AT TIME ZONE 'UTC',
                                                              'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
                     ORDER BY lower(u.name), u.id)
    FROM workspace_members m JOIN users u ON u.id = m.user_id
    WHERE m.workspace_id = w.id AND m.role = 'owner'), '[]'::jsonb) AS owners,
  GREATEST(
    (SELECT max(at) FROM audit_log a WHERE a.workspace_id = w.id),
    (SELECT max(last_run_at) FROM chats ch WHERE ch.workspace_id = w.id),
    (SELECT max(updated_at) FROM files f WHERE f.workspace_id = w.id),
    (SELECT max(updated_at) FROM experiments e WHERE e.workspace_id = w.id)) AS last_active_at,
  EXISTS (
    SELECT 1 FROM workspace_members m JOIN users u ON u.id = m.user_id
    WHERE m.workspace_id = w.id AND u.subject <> 'local'
      AND u.last_seen_at > now() - make_interval(days => %(idle)s)
      AND effective_role(w.id, m.user_id, NULL) = 'owner') AS full_access_active
FROM workspaces w LEFT JOIN users c ON c.id = w.created_by
"""

# A user's email when no other account has it, else null: an address several
# accounts share names nobody. For a query over `users u`.
_OWN_EMAIL = """
CASE WHEN NOT EXISTS (
  SELECT 1 FROM users o
  WHERE o.id <> u.id AND o.subject <> 'local' AND lower(o.email) = lower(u.email)
) THEN u.email END"""


class PlatformError(Exception):
    def __init__(self, status: int, message: str) -> None:
        super().__init__(message)
        self.status = status


def _entry(row: dict[str, Any]) -> dict[str, Any]:
    return {
        "id": str(row["id"]),
        "slug": row["slug"],
        "name": row["name"],
        "status": row["status"],
        "createdAt": iso(row["created_at"]),
        "createdBy": (
            {"id": str(row["creator_id"]), "name": row["creator_name"]}
            if row["creator_id"]
            else None
        ),
        "memberCount": row["members"],
        "owners": [
            {
                "id": str(o["id"]),
                "name": o["name"],
                "email": o["email"],
                "lastSeenAt": o["lastSeenAt"],
            }
            for o in row["owners"]
        ],
        "lastActiveAt": iso(row["last_active_at"]),
        # Whether a member who signed in within RECOVERY_IDLE_DAYS holds Full
        # access on the root; the screen preselects fullAccess when none does.
        "fullAccessHeld": row["full_access_active"],
    }


@dataclass(frozen=True)
class Standing:
    """What makes someone a platform admin: the server's setting, being added here, both or neither."""

    named: bool = False
    added: bool = False
    # The built-in user of a deployment without login.
    local: bool = False

    @property
    def admin(self) -> bool:
        return self.named or self.added or self.local

    @property
    def manages_admins(self) -> bool:
        return self.named and not self.local


class Platform:
    """The admins, the inventory and Owner recovery, over the whole database."""

    def __init__(
        self,
        pool: AsyncConnectionPool,
        admins: frozenset[str],
        idle_days: int = DEFAULT_RECOVERY_IDLE_DAYS,
    ) -> None:
        self.pool = pool
        self.admins = admins
        self.idle_days = idle_days

    def _named(self, subject: str, own_email: str | None) -> bool:
        """
        Whether PLATFORM_ADMINS names them, by login subject or by an email that
        is theirs alone (_OWN_EMAIL).
        """
        return subject.lower() in self.admins or bool(
            own_email and own_email.lower() in self.admins
        )

    async def _standing(self, conn: AsyncConnection, user_id: str, hold: bool = False) -> Standing:
        cur = await conn.execute(
            "SELECT u.subject, " + _OWN_EMAIL + " FROM users u WHERE u.id = %s", (user_id,)
        )
        row = await cur.fetchone()
        if row is None:
            return Standing()
        # Held rows can't be deleted until this transaction ends. In a statement
        # of its own: a removal that was waited for is then seen.
        held = await conn.execute(
            "SELECT 1 FROM platform_admins WHERE user_id = %s FOR SHARE"
            if hold
            else "SELECT 1 FROM platform_admins WHERE user_id = %s",
            (user_id,),
        )
        added = await held.fetchone() is not None
        subject, own_email = row
        return Standing(self._named(subject, own_email), added, subject == "local")

    async def standing(self, user_id: str) -> Standing:
        async with self.pool.connection() as conn:
            return await self._standing(conn, user_id)

    async def may_do(self, standing: Standing) -> dict[str, Any]:
        """What the web app offers someone, and for an admin how many reports are new."""
        new = None
        if standing.admin:
            async with self.pool.connection() as conn:
                new = await new_reports(conn)
        return {
            "admin": standing.admin,
            "managesAdmins": standing.manages_admins,
            "newReports": new,
        }

    async def hold(self, conn: AsyncConnection, admin: str) -> None:
        """
        Checks in a change's own transaction that its caller is still an admin,
        and keeps them one until it ends.
        """
        if not (await self._standing(conn, admin, hold=True)).admin:
            raise PlatformError(403, NOT_ADMIN)

    async def _manager(self, conn: AsyncConnection, admin: str) -> None:
        """
        Only admins the setting names change who the admins are. The setting
        can't change while the server runs, so there is no row to hold.
        """
        standing = await self._standing(conn, admin)
        if standing.local:
            raise PlatformError(403, NEEDS_LOGIN)
        if not standing.manages_admins:
            raise PlatformError(403, NOT_MANAGER)

    async def list_admins(self, caller: str) -> dict[str, Any]:
        """
        Every platform admin and what makes them one: accounts first, by name,
        then the setting's entries that name nobody: no account matches, or
        several share the email.
        """
        names = sorted(self.admins)
        async with self.pool.connection() as conn:
            standing = await self._standing(conn, caller)
            cur = conn.cursor(row_factory=dict_row)
            await cur.execute(
                """
                SELECT u.id, u.subject, u.name, u.email, u.last_seen_at, own.email AS own_email,
                  p.user_id IS NOT NULL AS added, p.added_at, b.id AS by_id, b.name AS by_name
                FROM users u
                CROSS JOIN LATERAL (SELECT """
                + _OWN_EMAIL
                + """ AS email) own
                LEFT JOIN platform_admins p ON p.user_id = u.id
                LEFT JOIN users b ON b.id = p.added_by
                WHERE p.user_id IS NOT NULL OR lower(u.subject) = ANY(%(names)s)
                   OR lower(own.email) = ANY(%(names)s) OR (%(local)s AND u.subject = 'local')
                ORDER BY lower(coalesce(u.name, u.email)), u.id""",
                {"names": names, "local": standing.local},
            )
            rows = await cur.fetchall()
        admins: list[dict[str, Any]] = []
        found: set[str] = set()
        for row in rows:
            keys = {row["subject"].lower(), (row["own_email"] or "").lower()}
            found |= keys & self.admins
            local = row["subject"] == "local"
            admins.append(
                {
                    "id": str(row["id"]),
                    "name": row["name"],
                    "email": row["email"],
                    "lastSeenAt": iso(row["last_seen_at"]),
                    "onServer": local or self._named(row["subject"], row["own_email"]),
                    "entry": None,
                    "added": {
                        "at": iso(row["added_at"]),
                        "by": {"id": str(row["by_id"]), "name": row["by_name"]}
                        if row["by_id"]
                        else None,
                    }
                    if row["added"]
                    else None,
                }
            )
        admins += [
            {
                "id": None,
                "name": None,
                "email": None,
                "lastSeenAt": None,
                "onServer": True,
                "entry": entry,
                "added": None,
            }
            for entry in names
            if entry not in found
        ]
        return {"admins": admins, "managesAdmins": standing.manages_admins}

    async def add_admin(self, admin: str, user_id: str) -> None:
        """Makes someone who has signed in a platform admin; adding them again changes nothing."""
        if not is_uuid(user_id):
            raise PlatformError(400, UNKNOWN_USER)
        async with self.pool.connection() as conn, conn.transaction():
            await self._manager(conn, admin)
            cur = await conn.execute(
                "SELECT u.subject, "
                + _OWN_EMAIL
                + " FROM users u WHERE u.id = %s AND u.subject <> 'local'",
                (user_id,),
            )
            row = await cur.fetchone()
            if row is None:
                raise PlatformError(400, UNKNOWN_USER)
            if self._named(*row):
                raise PlatformError(409, ON_SERVER)
            cur = await conn.execute(
                """
                INSERT INTO platform_admins (user_id, added_by) VALUES (%s, %s)
                ON CONFLICT DO NOTHING RETURNING user_id""",
                (user_id, admin),
            )
            if await cur.fetchone():
                await _log(conn, admin, "admin.add", user_id)

    async def remove_admin(self, admin: str, user_id: str) -> None:
        """
        Takes away the role given here. Someone the setting names too stays an
        admin through it; someone only the setting names is refused (409).
        """
        if not is_uuid(user_id):
            raise PlatformError(404, NOT_AN_ADMIN)
        async with self.pool.connection() as conn, conn.transaction():
            await self._manager(conn, admin)
            cur = await conn.execute(
                "DELETE FROM platform_admins WHERE user_id = %s RETURNING user_id", (user_id,)
            )
            if await cur.fetchone():
                await _log(conn, admin, "admin.remove", user_id)
                return
            named = (await self._standing(conn, user_id)).named
            raise PlatformError(409, ON_SERVER) if named else PlatformError(404, NOT_AN_ADMIN)

    async def activity(self, before: int | None, limit: int) -> dict[str, Any]:
        """Changes to the admins and to announcements, newest first; `next` is the `before` of the next page, if any."""
        async with self.pool.connection() as conn:
            cur = conn.cursor(row_factory=dict_row)
            await cur.execute(
                """
                SELECT l.id, l.at, l.action, a.id AS actor_id, a.name AS actor_name,
                  a.email AS actor_email, u.id AS user_id, u.name AS user_name, u.email AS user_email,
                  l.announcement_id, l.announcement_text
                FROM platform_log l
                LEFT JOIN users a ON a.id = l.actor_id LEFT JOIN users u ON u.id = l.user_id
                WHERE %(before)s::bigint IS NULL OR l.id < %(before)s::bigint
                ORDER BY l.id DESC LIMIT %(limit)s""",
                {"before": before, "limit": limit + 1},
            )
            rows = await cur.fetchall()
        page = rows[:limit]
        return {
            "entries": [
                {
                    "id": str(row["id"]),
                    "at": iso(row["at"]),
                    "action": row["action"],
                    "actor": _person(row, "actor"),
                    "user": _person(row, "user"),
                    # As it was then; an edit since shows as its own entry.
                    "announcement": (
                        {"id": str(row["announcement_id"]), "text": row["announcement_text"]}
                        if row["announcement_id"]
                        else None
                    ),
                }
                for row in page
            ],
            "next": str(page[-1]["id"]) if len(rows) > limit else None,
        }

    async def workspaces(self, only: str | None = None) -> list[dict[str, Any]]:
        """Every workspace, active and archived, newest first (or just `only`)."""
        where = "WHERE w.id = %(only)s" if only else ""
        async with self.pool.connection() as conn:
            cur = conn.cursor(row_factory=dict_row)
            await cur.execute(
                _INVENTORY + where + " ORDER BY w.created_at DESC, w.id",  # pyrefly: ignore[bad-argument-type]
                {"idle": self.idle_days, "only": only},
            )
            rows = await cur.fetchall()
        return [_entry(row) for row in rows]

    async def lookup(self, email: str) -> dict[str, Any] | None:
        """Someone who has signed in with exactly this email (case ignored), to make an Owner."""
        address = email.strip()
        if not address or "@" not in address:
            return None
        async with self.pool.connection() as conn:
            cur = await conn.execute(
                """
                SELECT id, name, email FROM users
                WHERE lower(email) = lower(%s) AND subject <> 'local'
                LIMIT 2""",
                (address,),
            )
            rows = await cur.fetchall()
        if len(rows) > 1:
            # Never the most recent of several: an Owner must not go to the wrong account.
            raise SharedEmail(SHARED_EMAIL)
        if not rows:
            return None
        return {"id": str(rows[0][0]), "name": rows[0][1], "email": rows[0][2]}

    async def add_owner(
        self, workspace_id: str, admin: str, user_id: str, full_access: bool
    ) -> dict[str, Any]:
        """
        Makes `user_id` an Owner of the workspace, adding them as a member if
        they aren't one, and with `full_access` gives them Full access on its
        root, in one transaction under the workspace's lock. The workspace's
        entry after.
        """
        if not is_uuid(workspace_id):
            raise PlatformError(404, NOT_FOUND)
        if not is_uuid(user_id):
            raise PlatformError(400, UNKNOWN_USER)
        if user_id == admin:
            raise PlatformError(400, NOT_YOURSELF)
        async with self.pool.connection() as conn, conn.transaction():
            await self.hold(conn, admin)
            # The lock role changes and removals take (workspaces.py, _lock).
            cur = await conn.execute(
                "SELECT 1 FROM workspaces WHERE id = %s FOR UPDATE", (workspace_id,)
            )
            if not await cur.fetchone():
                raise PlatformError(404, NOT_FOUND)
            cur = await conn.execute(
                "SELECT 1 FROM users WHERE id = %s AND subject <> 'local'", (user_id,)
            )
            if not await cur.fetchone():
                raise PlatformError(400, UNKNOWN_USER)
            cur = await conn.execute(
                "SELECT role FROM workspace_members WHERE workspace_id = %s AND user_id = %s",
                (workspace_id, user_id),
            )
            row = await cur.fetchone()
            previous = row[0] if row else None
            if previous is None:
                await conn.execute(
                    """
                    INSERT INTO workspace_members (workspace_id, user_id, role, created_by)
                    VALUES (%s, %s, 'owner', %s)""",
                    (workspace_id, user_id, admin),
                )
                # As when an Owner adds them: signing in may add them to the
                # default workspace again (024_workspace_departures.sql).
                await conn.execute(
                    "DELETE FROM workspace_departures WHERE workspace_id = %s AND user_id = %s",
                    (workspace_id, user_id),
                )
            elif previous != "owner":
                await conn.execute(
                    "UPDATE workspace_members SET role = 'owner' WHERE workspace_id = %s AND user_id = %s",
                    (workspace_id, user_id),
                )
            if previous != "owner":
                await _audit(
                    conn,
                    workspace_id,
                    admin,
                    "platform.owner",
                    {"user": user_id, "previous": previous},
                )
            if full_access and await _full_access(conn, workspace_id, user_id, admin):
                await _audit(
                    conn,
                    workspace_id,
                    admin,
                    "grant.set",
                    {
                        "node": None,
                        "principalType": "user",
                        "principalId": user_id,
                        "role": "owner",
                        "recovery": True,
                    },
                )
        (entry,) = await self.workspaces(workspace_id)
        return entry


def _person(row: dict[str, Any], prefix: str) -> dict[str, Any] | None:
    """The user a log row names; None once their account is gone."""
    if row[f"{prefix}_id"] is None:
        return None
    return {
        "id": str(row[f"{prefix}_id"]),
        "name": row[f"{prefix}_name"],
        "email": row[f"{prefix}_email"],
    }


async def _log(conn: AsyncConnection, admin: str, action: str, user_id: str) -> None:
    await conn.execute(
        "INSERT INTO platform_log (actor_id, action, user_id) VALUES (%s, %s, %s)",
        (admin, action, user_id),
    )


async def _full_access(conn: AsyncConnection, workspace_id: str, user_id: str, by: str) -> bool:
    """Their direct grant on the root becomes Full access; whether that changed anything."""
    cur = await conn.execute(
        """
        UPDATE grants SET role = 'owner'
        WHERE workspace_id = %s AND node_id IS NULL AND principal_type = 'user'
          AND principal_id = %s AND role <> 'owner'
        RETURNING id""",
        (workspace_id, user_id),
    )
    if await cur.fetchone():
        return True
    cur = await conn.execute(
        """
        INSERT INTO grants (workspace_id, node_id, principal_type, principal_id, role, created_by)
        VALUES (%s, NULL, 'user', %s, 'owner', %s)
        ON CONFLICT DO NOTHING
        RETURNING id""",
        (workspace_id, user_id, by),
    )
    return bool(await cur.fetchone())


async def _audit(
    conn: AsyncConnection, workspace_id: str, admin: str, action: str, target: dict[str, Any]
) -> None:
    await conn.execute(
        "INSERT INTO audit_log (workspace_id, actor_type, actor_id, action, target) VALUES (%s, 'user', %s, %s, %s)",
        (workspace_id, admin, action, Jsonb(target)),
    )


def _send(status: int, body: Any) -> JSONResponse:
    return JSONResponse(body, status_code=status, headers={"Cache-Control": "no-store"})


@router.api_route("/platform", methods=_ALL_METHODS, include_in_schema=False)
@router.api_route("/platform/{rest:path}", methods=_ALL_METHODS, include_in_schema=False)
async def platform_route(request: Request) -> Response:
    state = request.app.state
    if not await state.storage_ready():
        return _send(503, {"error": "Storage is starting"})
    platform: Platform = state.platform
    try:
        principal = await identify(
            request, state.storage.access, state.settings.auth_secret, storage_tokens=True
        )
        if principal is None:
            return _send(401, {"error": "Sign in to use the workspace"})
        if principal.via:
            return _send(403, {"error": "Claude doesn't manage workspaces"})
        standing = await platform.standing(principal.user_id)
        if not _parts(request):
            if request.method != "GET":
                return _send(405, {"error": "Method not allowed"})
            # Anyone signed in may ask, so the web app knows whether to offer the page.
            return _send(200, await platform.may_do(standing))
        if not standing.admin:
            return _send(403, {"error": NOT_ADMIN})
        return await _route(request, platform, principal)
    except (PlatformError, ReportError) as err:
        return _send(err.status, {"error": str(err)})
    except announcements.AnnouncementError as err:
        return err.answer()
    except Exception:
        logger.exception("[platform] request failed")
        return _send(500, {"error": "Storage error"})


def _parts(request: Request) -> list[str]:
    return [p for p in request.url.path.split("/")[2:] if p]


def _whole(value: str | None) -> int | None:
    """A query parameter that is a whole number from 1; None when left out."""
    if value is None:
        return None
    if not (value.isascii() and value.isdigit() and len(value) <= 18 and int(value) > 0):
        raise PlatformError(400, "before and limit are whole numbers from 1")
    return int(value)


async def _admins_route(
    request: Request, platform: Platform, admin: str, user_id: str | None
) -> Response:
    """GET and POST /platform/admins, and DELETE /platform/admins/<id>."""
    if user_id is not None:
        if request.method != "DELETE":
            return _send(405, {"error": "Method not allowed"})
        await platform.remove_admin(admin, user_id.lower())
    elif request.method == "POST":
        body = await read_json(request)  # at most 64 KiB
        added = body.get("userId") if isinstance(body, dict) else None
        if not isinstance(added, str):
            return _send(400, {"error": "Expected {userId: string}"})
        await platform.add_admin(admin, added.lower())
    elif request.method != "GET":
        return _send(405, {"error": "Method not allowed"})
    return _send(200, await platform.list_admins(admin))


async def _route(request: Request, platform: Platform, principal: Principal) -> Response:
    parts = _parts(request)
    method = request.method
    if parts[0] == "admins" and len(parts) <= 2:
        return await _admins_route(
            request, platform, principal.user_id, parts[1] if len(parts) == 2 else None
        )
    if parts[0] == "announcements":
        return await announcements.platform_announcements(
            request, platform.pool, platform.hold, principal.user_id, parts[1:]
        )
    if parts[0] == "reports":
        return await platform_reports(request, platform, principal.user_id, parts[1:])
    if parts == ["activity"]:
        if method != "GET":
            return _send(405, {"error": "Method not allowed"})
        before = _whole(request.query_params.get("before"))
        limit = _whole(request.query_params.get("limit")) or ACTIVITY_PAGE
        return _send(200, await platform.activity(before, min(limit, MAX_ACTIVITY_PAGE)))
    if parts == ["workspaces"]:
        if method != "GET":
            return _send(405, {"error": "Method not allowed"})
        return _send(200, {"workspaces": await platform.workspaces()})
    if parts == ["users"]:
        if method != "GET":
            return _send(405, {"error": "Method not allowed"})
        emails = request.query_params.getlist("email")
        try:
            person = await platform.lookup(emails[0]) if emails else None
        except SharedEmail as err:
            return _send(404, {"error": str(err)})
        if person is None:
            return _send(404, {"error": NOBODY})
        return _send(200, {"user": person})
    if len(parts) == 3 and parts[0] == "workspaces" and parts[2] == "owners":
        if method != "POST":
            return _send(405, {"error": "Method not allowed"})
        body = await read_json(request)  # at most 64 KiB
        user_id = body.get("userId") if isinstance(body, dict) else None
        full_access = body.get("fullAccess", False) if isinstance(body, dict) else None
        if not isinstance(user_id, str) or not isinstance(full_access, bool):
            return _send(400, {"error": "Expected {userId: string, fullAccess?: boolean}"})
        entry = await platform.add_owner(
            parts[1].lower(), principal.user_id, user_id.lower(), full_access
        )
        return _send(200, {"workspace": entry})
    return _send(404, {"error": "Not found"})
