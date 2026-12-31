"""Users, the org tree (groups), grants and the audit log.

The role logic lives in SQL (effective_role in 003_access.sql); this is the
Python side, which asks it.
"""

from __future__ import annotations

import copy
import logging
import re
import time
from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from datetime import UTC, datetime
from typing import Any, Literal

from psycopg import AsyncConnection, errors
from psycopg.rows import dict_row
from psycopg.types.json import Jsonb
from psycopg_pool import AsyncConnectionPool

Role = Literal["viewer", "editor", "owner"]
ROLES: tuple[Role, ...] = ("viewer", "editor", "owner")
_ROLE_RANK: dict[str, int] = {role: rank for rank, role in enumerate(ROLES)}
logger = logging.getLogger("api")

_UUID = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$", re.IGNORECASE)
# How often a user's last_seen_at is refreshed, at most.
SEEN_EVERY_SECONDS = 5 * 60
# No app token seen for this subject yet in this process, so its email isn't known to match.
_UNSYNCED = object()

InTx = Callable[[AsyncConnection], Awaitable[Any]]


def is_uuid(value: object) -> bool:
    return isinstance(value, str) and bool(_UUID.match(value))


def _checked_role(value: object) -> Role | None:
    """Treat unexpected database roles as no access, and report the inconsistency."""
    if value is None or value == "viewer" or value == "editor" or value == "owner":
        return value
    logger.error("Unexpected effective role from database: %r", value)
    return None


def at_least(role: str | None, minimum: Role) -> bool:
    return _ROLE_RANK.get(role, -1) >= _ROLE_RANK[minimum] if role is not None else False


def iso(value: datetime | None) -> str | None:
    """A timestamp as JavaScript's toISOString() writes it: UTC, milliseconds, Z."""
    if value is None:
        return None
    utc = value.astimezone(UTC)
    return utc.strftime("%Y-%m-%dT%H:%M:%S.") + f"{utc.microsecond // 1000:03d}Z"


def parse_admins(value: str | None) -> frozenset[str]:
    """Emails or login subjects separated by commas or whitespace, lower-cased."""
    return frozenset(v.lower() for v in re.split(r"[\s,]+", value or "") if v)


@dataclass(frozen=True)
class PipelineScope:
    """What a pipeline's key reaches (docs/specs/pipeline-identities.md): its places and operations."""

    id: str
    name: str
    key_id: str
    key_hint: str
    # None for the whole workspace; otherwise the nodes (with their subtrees)
    # and Experiments (with their Runs) it may reach.
    nodes: tuple[str, ...] | None = None
    experiments: tuple[str, ...] = ()
    operations: frozenset[str] = frozenset()


@dataclass(frozen=True)
class Principal:
    """
    Who is asking: a user, Claude acting for that user (through `via`, a
    storage token's), or a pipeline acting for its owner (`pipeline`, `via`
    "pipeline:<id>").
    """

    user_id: str
    actor: Literal["user", "agent", "pipeline"] = "user"
    via: str | None = None
    # The workspace a token is bound to: its `ws` claim, or LEGACY_TOKEN for a
    # token minted without one, which workspaces.resolve refuses. None for a
    # signed-in user, whose request chooses (workspaces.py).
    bound_ws: str | None = None
    pipeline: PipelineScope | None = None
    # The sign-in the request was made with (its token's `sid`), if it names one.
    session: str | None = None


# A storage or memory token without a `ws` claim. It names no workspace, and is
# refused (401) since the compatibility cut-off (docs/specs/workspaces.md, "Legacy tokens").
LEGACY_TOKEN = "legacy:default"


class ForbiddenError(Exception):
    """Signed in, but not allowed to do this (403)."""


class AccessError(Exception):
    """The request names something invalid: a bad name, an unknown user (400)."""


class LastOwnerError(AccessError):
    """Taking away the last Full access grant on a restricted node (409)."""


def _clean_name(name: str, what: str) -> str:
    trimmed = re.sub(r"\s+", " ", name.strip())
    if not trimmed:
        raise AccessError(f"A {what} needs a name")
    if len(trimmed) > 200:
        raise AccessError(f"{what} names are at most 200 characters")
    return trimmed


def _explain(err: errors.Error) -> Exception:
    if isinstance(err, errors.UniqueViolation):
        return AccessError("That name is already taken here")
    if isinstance(err, errors.ForeignKeyViolation):
        return AccessError("Unknown user or group")
    if isinstance(err, errors.RaiseException):
        return AccessError(err.diag.message_primary or "Invalid request")
    return err


class AccessService:
    def __init__(self, pool: AsyncConnectionPool, workspace_id: str) -> None:
        self.pool = pool
        self.workspace_id = workspace_id
        self._local_user: str | None = None
        # subject -> (user id, when last seen, the email the app last gave; _UNSYNCED before it has).
        self._subjects: dict[str, tuple[str, float, object]] = {}

    def in_workspace(self, workspace_id: str) -> AccessService:
        """The same service for another workspace, sharing the users it knows already."""
        view = copy.copy(self)
        view.workspace_id = workspace_id
        return view

    async def local_user_id(self) -> str:
        """The built-in user of a deployment without login."""
        if self._local_user is None:
            async with self.pool.connection() as conn:
                cur = await conn.execute("SELECT id FROM users WHERE subject = 'local'")
                row = await cur.fetchone()
            if not row:
                raise RuntimeError("The local user is missing (001_init.sql makes it)")
            self._local_user = str(row[0])
        return self._local_user

    async def user_for_subject(
        self,
        subject: str,
        email: str | None = None,
        name: str | None = None,
        *,
        from_app: bool = False,
    ) -> str:
        """
        The user for a login identity, created on first sight. Name and email
        follow the provider. The first user to sign in to the default workspace
        before any signed-in owner becomes its owner, once, so a new deployment
        can be set up; signing in never joins another workspace.

        `from_app`: the claims are the app's own X-Knowledge-User, made from the
        login session. The app keeps an email only when the provider vouches for
        it, so an email it leaves out is cleared here too: admin
        lists and adding people match on the stored one. Other tokens may simply
        not carry an email, and leave it as it is.
        """
        cached = self._subjects.get(subject)
        if cached and not (from_app and cached[2] != email):
            user_id, seen, app_email = cached
            now = time.monotonic()
            if now - seen >= SEEN_EVERY_SECONDS:
                self._subjects[subject] = (user_id, now, app_email)
                async with self.pool.connection() as conn:
                    await conn.execute(
                        "UPDATE users SET last_seen_at = now() WHERE id = %s", (user_id,)
                    )
            return user_id
        async with self.pool.connection() as conn, conn.transaction():
            cur = await conn.execute(
                """
                INSERT INTO users (subject, email, name, last_seen_at)
                VALUES (%s, %s, %s, now())
                ON CONFLICT (subject) DO UPDATE
                  SET email = CASE WHEN %s THEN EXCLUDED.email
                                   ELSE coalesce(EXCLUDED.email, users.email) END,
                      name = coalesce(EXCLUDED.name, users.name),
                      last_seen_at = now()
                RETURNING id""",
                (subject, email, name, from_app),
            )
            (user_id,) = await cur.fetchone()  # pyrefly: ignore[not-iterable]
            user_id = str(user_id)
            # The default workspace's one-time owner bootstrap; signing in joins
            # nothing else (sign_in_memberships in 032_sign_in_bootstrap_only.sql).
            await conn.execute("SELECT sign_in_memberships(%s)", (user_id,))
        app_email = email if from_app else cached[2] if cached else _UNSYNCED
        self._subjects[subject] = (user_id, time.monotonic(), app_email)
        return user_id

    async def session_expiry(self, session_id: str, subject: str) -> datetime | None:
        """When a sign-in of `subject` expires (login_sessions.py); None when it has ended or isn't theirs."""
        if not is_uuid(session_id):
            return None
        async with self.pool.connection() as conn:
            cur = await conn.execute(
                """
                SELECT s.expires_at FROM login_sessions s JOIN users u ON u.id = s.user_id
                WHERE s.id = %s AND u.subject = %s AND s.expires_at > now()""",
                (session_id, subject),
            )
            row = await cur.fetchone()
        return row[0] if row else None

    async def role(self, user_id: str, node_id: str | None) -> Role | None:
        """The user's best role on a node (None = workspace root), or None if none."""
        if node_id is not None and not is_uuid(node_id):
            return None
        async with self.pool.connection() as conn:
            if node_id is None:
                cur = await conn.execute(
                    "SELECT effective_role(%s, %s, NULL)", (self.workspace_id, user_id)
                )
            else:
                # Only a node of this workspace: a root grant here says nothing
                # about another workspace's nodes.
                cur = await conn.execute(
                    "SELECT effective_role(workspace_id, %s, id) FROM nodes WHERE id = %s AND workspace_id = %s",
                    (user_id, node_id, self.workspace_id),
                )
            row = await cur.fetchone()
        if row is None:
            if node_id is not None:
                return None
            raise RuntimeError("effective_role query returned no row")
        return _checked_role(row[0])

    async def sees_node(self, user_id: str, node_id: str) -> bool:
        """Whether the user sees the node or anything below it (a node event's audience)."""
        if not is_uuid(node_id):
            return False
        async with self.pool.connection() as conn:
            # As the tree shows it (sees_path): a role on it, a grant below it, or
            # an Owner or Admin and a restricted node.
            cur = await conn.execute(
                "SELECT sees_path(workspace_id, %(user)s, path) FROM nodes "
                "WHERE id = %(node)s AND workspace_id = %(ws)s",
                {"ws": self.workspace_id, "user": user_id, "node": node_id},
            )
            row = await cur.fetchone()
        return bool(row and row[0])

    async def experiment_access(self, user_id: str, experiment_id: str) -> str | None:
        """What the user may do with an experiment's files ("writer", "reader"), or None (ExperimentService.access)."""
        if not is_uuid(experiment_id):
            return None
        async with self.pool.connection() as conn:
            cur = await conn.execute(
                "SELECT experiment_access(%s, %s::uuid)", (user_id, experiment_id)
            )
            (found,) = await cur.fetchone()  # pyrefly: ignore[not-iterable]
        return found

    async def hears_experiment(self, user_id: str, experiment_id: str, change: str) -> bool:
        """Whether the user hears about this change to an experiment (ExperimentService.hears)."""
        if not is_uuid(experiment_id):
            return False
        async with self.pool.connection() as conn:
            cur = await conn.execute(
                """
                SELECT experiment_works(%(user)s, e.id, e.maintainer_id)
                    OR ((e.status <> 'draft' OR %(change)s = 'status')
                        AND effective_role(e.workspace_id, %(user)s, e.node_id) IS NOT NULL)
                FROM experiments e
                WHERE e.id = %(id)s AND e.workspace_id = %(ws)s""",
                {"user": user_id, "change": change, "id": experiment_id, "ws": self.workspace_id},
            )
            row = await cur.fetchone()
        return bool(row and row[0])

    async def node_roles(self, user_id: str) -> dict[str, Role | None]:
        """The user's role on every live node, keyed by node id."""
        async with self.pool.connection() as conn:
            cur = await conn.execute(
                """
                SELECT id, effective_role(%(ws)s, %(user)s, id) FROM nodes
                WHERE workspace_id = %(ws)s AND deleted_at IS NULL""",
                {"ws": self.workspace_id, "user": user_id},
            )
            return {str(node): _checked_role(role) for node, role in await cur.fetchall()}

    async def user(self, user_id: str) -> dict[str, Any] | None:
        """One user's id, subject, email and name, or None."""
        if not is_uuid(user_id):
            return None
        async with self.pool.connection() as conn:
            cur = conn.cursor(row_factory=dict_row)
            await cur.execute(
                "SELECT id, subject, email, name FROM users WHERE id = %s", (user_id,)
            )
            row = await cur.fetchone()
        return {**row, "id": str(row["id"])} if row else None

    async def users(self, private: bool = False) -> list[dict[str, Any]]:
        """
        The workspace's members (workspace_members), not everyone who has signed in:
        {id, name}, and the email only when `private` (for Owners and Admins).
        Never the login subject, as WorkspacesService.members().
        """
        async with self.pool.connection() as conn:
            cur = conn.cursor(row_factory=dict_row)
            await cur.execute(
                """
                SELECT u.id, u.name, u.email
                FROM users u JOIN workspace_members m ON m.user_id = u.id AND m.workspace_id = %s
                ORDER BY coalesce(u.name, u.email, u.subject)""",
                (self.workspace_id,),
            )
            rows = await cur.fetchall()
        return [
            {"id": str(r["id"]), "name": r["name"]} | ({"email": r["email"]} if private else {})
            for r in rows
        ]

    async def is_member(self, user_id: str) -> bool:
        async with self.pool.connection() as conn:
            cur = await conn.execute(
                "SELECT 1 FROM workspace_members WHERE workspace_id = %s AND user_id = %s",
                (self.workspace_id, user_id),
            )
            return await cur.fetchone() is not None

    async def people(self) -> list[dict[str, Any]]:
        """The workspace's members, with their root role and groups; not the built-in local user."""
        async with self.pool.connection() as conn:
            cur = conn.cursor(row_factory=dict_row)
            await cur.execute(
                """
                SELECT u.id, u.subject, u.email, u.name, u.created_at, u.last_seen_at,
                       g.id AS grant_id, g.role,
                       effective_role(%(ws)s, u.id, NULL) AS effective_role,
                       coalesce((SELECT array_agg(m.group_id ORDER BY m.group_id)
                                 FROM group_members m JOIN groups gr ON gr.id = m.group_id
                                 WHERE m.user_id = u.id AND gr.workspace_id = %(ws)s), '{}') AS group_ids
                FROM users u
                JOIN workspace_members wm ON wm.user_id = u.id AND wm.workspace_id = %(ws)s
                LEFT JOIN grants g ON g.workspace_id = %(ws)s AND g.node_id IS NULL
                  AND g.principal_type = 'user' AND g.principal_id = u.id
                WHERE u.subject <> 'local'
                ORDER BY lower(coalesce(u.name, u.email, u.subject))""",
                {"ws": self.workspace_id},
            )
            rows = await cur.fetchall()
        return [
            {
                "id": str(r["id"]),
                "subject": r["subject"],
                "email": r["email"],
                "name": r["name"],
                "createdAt": iso(r["created_at"]),
                "lastSeenAt": iso(r["last_seen_at"]),
                "role": r["role"],
                "grantId": str(r["grant_id"]) if r["grant_id"] else None,
                "effectiveRole": r["effective_role"],
                "groupIds": [str(g) for g in r["group_ids"]],
            }
            for r in rows
        ]

    async def groups(self) -> list[dict[str, Any]]:
        async with self.pool.connection() as conn:
            cur = await conn.execute(
                """
                SELECT g.id, g.parent_id, g.name,
                       coalesce(array_agg(m.user_id) FILTER (WHERE m.user_id IS NOT NULL), '{}')
                FROM groups g LEFT JOIN group_members m ON m.group_id = g.id
                WHERE g.workspace_id = %s
                GROUP BY g.id
                ORDER BY nlevel(g.path), lower(g.name)""",
                (self.workspace_id,),
            )
            rows = await cur.fetchall()
        return [
            {
                "id": str(gid),
                "parentId": str(parent) if parent else None,
                "name": name,
                "memberIds": [str(m) for m in members],
            }
            for gid, parent, name, members in rows
        ]

    async def _hold_groups(self, conn: AsyncConnection) -> None:
        """
        Lets one request at a time add or delete groups, and waits for member
        removals (workspaces.py, _lock). NO KEY: a transaction that only refers
        to the workspace, as every audit entry does, isn't held up, and so can't
        deadlock with a deletion that waits for a row it changed.
        """
        await conn.execute(
            "SELECT 1 FROM workspaces WHERE id = %s FOR NO KEY UPDATE", (self.workspace_id,)
        )

    async def create_group(
        self, parent_id: str | None, name: str, in_tx: Callable[..., Awaitable[Any]]
    ) -> str:
        clean = _clean_name(name, "group")
        if parent_id is not None and not is_uuid(parent_id):
            raise AccessError("Parent group not found")
        try:
            async with self.pool.connection() as conn, conn.transaction():
                await self._hold_groups(conn)
                cur = await conn.execute(
                    "INSERT INTO groups (workspace_id, parent_id, name) VALUES (%s, %s, %s) RETURNING id",
                    (self.workspace_id, parent_id, clean),
                )
                (gid,) = await cur.fetchone()  # pyrefly: ignore[not-iterable]
                await in_tx(conn, str(gid))
                return str(gid)
        except errors.Error as err:
            raise _explain(err) from err

    async def rename_group(self, group_id: str, name: str, in_tx: InTx) -> bool:
        clean = _clean_name(name, "group")
        if not is_uuid(group_id):
            return False
        try:
            async with self.pool.connection() as conn, conn.transaction():
                cur = await conn.execute(
                    "UPDATE groups SET name = %s WHERE id = %s AND workspace_id = %s",
                    (clean, group_id, self.workspace_id),
                )
                if not cur.rowcount:
                    return False
                await in_tx(conn)
                return True
        except errors.Error as err:
            raise _explain(err) from err

    async def delete_group(self, group_id: str, in_tx: InTx) -> bool:
        """
        Deletes the group, its sub-groups, their memberships and grants, and
        their places on shared chats.
        """
        if not is_uuid(group_id):
            return False
        async with self.pool.connection() as conn, conn.transaction():
            await self._hold_groups(conn)
            # By id, as sharing a chat holds them (chat_shares.py, _hold_audience):
            # the deletion below goes through sub-groups in an order of its own.
            cur = await conn.execute(
                """
                SELECT id FROM groups
                WHERE workspace_id = %s AND path <@ (SELECT path FROM groups WHERE id = %s)
                ORDER BY id FOR UPDATE""",
                (self.workspace_id, group_id),
            )
            gone = [gid for (gid,) in await cur.fetchall()]
            # A new revision, so a change made from the old list is refused.
            await conn.execute(
                """
                UPDATE chat_shares SET revision = revision + 1
                WHERE id IN (SELECT share_id FROM chat_share_access WHERE group_id = ANY (%s))""",
                (gone,),
            )
            cur = await conn.execute(
                "DELETE FROM groups WHERE id = %s AND workspace_id = %s",
                (group_id, self.workspace_id),
            )
            if not cur.rowcount:
                return False
            await in_tx(conn)
            return True

    async def set_member(
        self, group_id: str, user_id: str, member: bool, in_tx: InTx, actor: str | None = None
    ) -> bool:
        """
        Adds or removes a group member. Adding one for `actor` is refused when the
        group reaches inside a restricted node they don't have Full access on
        (docs/specs/restricted-knowledge.md, decision 7).
        """
        if not is_uuid(group_id) or not is_uuid(user_id):
            return False
        try:
            async with self.pool.connection() as conn, conn.transaction():
                cur = await conn.execute(
                    "SELECT 1 FROM groups WHERE id = %s AND workspace_id = %s",
                    (group_id, self.workspace_id),
                )
                if not await cur.fetchone():
                    return False
                if member:
                    await self._need_member(conn, user_id)
                    if actor is not None:
                        await self._need_no_crossing(conn, actor, group_id)
                    cur = await conn.execute(
                        "INSERT INTO group_members (group_id, user_id) VALUES (%s, %s) ON CONFLICT DO NOTHING",
                        (group_id, user_id),
                    )
                else:
                    cur = await conn.execute(
                        "DELETE FROM group_members WHERE group_id = %s AND user_id = %s",
                        (group_id, user_id),
                    )
                if cur.rowcount:
                    await in_tx(conn)
                return True
        except errors.Error as err:
            raise _explain(err) from err

    _ALL = object()

    async def grants(self, node_id: str | object | None = _ALL) -> list[dict[str, Any]]:
        """Grants on one node (None = workspace), or on every node by default."""
        if isinstance(node_id, str) and node_id and not is_uuid(node_id):
            return []
        where = ""
        params: list[Any] = [self.workspace_id]
        if node_id is None:
            where = "AND node_id IS NULL"
        elif node_id is not self._ALL:
            where = "AND node_id = %s"
            params.append(node_id)
        async with self.pool.connection() as conn:
            cur = await conn.execute(
                "SELECT id, node_id, principal_type, principal_id, role, created_at FROM grants "  # pyrefly: ignore[bad-argument-type]
                f"WHERE workspace_id = %s {where} ORDER BY created_at",
                params,
            )
            rows = await cur.fetchall()
        return [
            {
                "id": str(gid),
                "nodeId": str(node) if node else None,
                "principalType": ptype,
                "principalId": str(pid),
                "role": role,
                "createdAt": iso(created),
            }
            for gid, node, ptype, pid, role, created in rows
        ]

    async def set_grant(
        self,
        node_id: str | None,
        principal_type: str,
        principal_id: str,
        role: str,
        created_by: str,
        in_tx: InTx,
    ) -> str:
        """Gives a user or group a role on a node (None = workspace); replaces their earlier role there."""
        if role not in ROLES:
            raise AccessError("Role must be viewer, editor or owner")
        if not is_uuid(principal_id):
            raise AccessError("Unknown user or group")
        try:
            async with self.pool.connection() as conn, conn.transaction():
                if principal_type == "user":
                    cur = await conn.execute("SELECT 1 FROM users WHERE id = %s", (principal_id,))
                else:
                    cur = await conn.execute(
                        "SELECT 1 FROM groups WHERE id = %s AND workspace_id = %s",
                        (principal_id, self.workspace_id),
                    )
                if not await cur.fetchone():
                    raise AccessError(f"Unknown {principal_type}")
                if principal_type == "user":
                    await self._need_member(conn, principal_id)
                await self._keep_an_owner(conn, node_id, principal_type, principal_id, role)
                cur = await conn.execute(
                    """
                    INSERT INTO grants (workspace_id, node_id, principal_type, principal_id, role, created_by)
                    VALUES (%s, %s, %s, %s, %s, %s)
                    ON CONFLICT (workspace_id, node_id, principal_type, principal_id)
                    DO UPDATE SET role = EXCLUDED.role
                    RETURNING id""",
                    (self.workspace_id, node_id, principal_type, principal_id, role, created_by),
                )
                (gid,) = await cur.fetchone()  # pyrefly: ignore[not-iterable]
                await in_tx(conn)
                return str(gid)
        except errors.Error as err:
            raise _explain(err) from err

    async def revoke(self, grant_id: str, in_tx: InTx) -> bool:
        if not is_uuid(grant_id):
            return False
        async with self.pool.connection() as conn, conn.transaction():
            cur = await conn.execute(
                "SELECT node_id, principal_type, principal_id FROM grants WHERE id = %s AND workspace_id = %s",
                (grant_id, self.workspace_id),
            )
            grant = await cur.fetchone()
            if not grant:
                return False
            node, ptype, pid = grant
            await self._keep_an_owner(conn, str(node) if node else None, ptype, str(pid), None)
            await conn.execute("DELETE FROM grants WHERE id = %s", (grant_id,))
            await in_tx(conn)
            return True

    async def _need_member(self, conn: AsyncConnection, user_id: str) -> None:
        """
        Grants and groups are for the workspace's members: add someone to the
        workspace first. Holds their membership until the transaction ends
        (lock_workspace_member, 025_experiment_maintainers.sql), so a removal
        (workspaces.py, remove_member) either waits for this write and then
        deletes what it added, or goes first and this finds no member.
        """
        cur = await conn.execute(
            "SELECT lock_workspace_member(%s, %s)", (self.workspace_id, user_id)
        )
        row = await cur.fetchone()
        if not (row and row[0]):
            raise AccessError("They aren't a member of this workspace; add them to it first")

    async def _need_no_crossing(self, conn: AsyncConnection, actor: str, group_id: str) -> None:
        cur = await conn.execute(
            "SELECT name FROM group_crossings(%s, %s, %s) ORDER BY lower(name)",
            (self.workspace_id, actor, group_id),
        )
        names = [name for (name,) in await cur.fetchall()]
        if names:
            raise ForbiddenError(
                f"This group has access inside {', '.join(names)}, which "
                f"{'is' if len(names) == 1 else 'are'} restricted: adding people to it "
                "needs Full access there"
            )

    async def _keep_a_restricted_owner(
        self,
        conn: AsyncConnection,
        node_id: str,
        principal_type: str,
        principal_id: str,
        role: str | None,
    ) -> None:
        """Refuses taking away the last Full access grant on a restricted node."""
        if role == "owner":
            return
        # The node's row lock serializes two people each taking away the other's.
        cur = await conn.execute(
            "SELECT 1 FROM nodes WHERE id = %s AND workspace_id = %s AND restricted FOR UPDATE",
            (node_id, self.workspace_id),
        )
        if not await cur.fetchone():
            return
        cur = await conn.execute(
            """
            SELECT bool_or(principal_type = %(ptype)s AND principal_id = %(pid)s),
                   bool_or(NOT (principal_type = %(ptype)s AND principal_id = %(pid)s))
            FROM grants WHERE node_id = %(node)s AND role = 'owner'""",
            {"node": node_id, "ptype": principal_type, "pid": principal_id},
        )
        theirs, others = await cur.fetchone() or (None, None)  # pyrefly: ignore[not-iterable]
        if theirs and not others:
            raise LastOwnerError(
                "A restricted node needs someone with Full access: give someone else Full access first"
            )

    async def _keep_an_owner(
        self,
        conn: AsyncConnection,
        node_id: str | None,
        principal_type: str,
        principal_id: str,
        role: str | None,
    ) -> None:
        """Refuses a change that would leave the workspace, or a restricted node, without an owner."""
        if node_id is not None:
            await self._keep_a_restricted_owner(conn, node_id, principal_type, principal_id, role)
            return
        if role == "owner":
            return
        await conn.execute(
            "SELECT pg_advisory_xact_lock(hashtext('knowledge-chatroom:first-owner'))"
        )
        # Once people sign in, the local user can't, so it doesn't count as an owner.
        local = await self.local_user_id()
        changing_local = principal_type == "user" and principal_id == local
        cur = await conn.execute(
            """
            SELECT 1 FROM grants
            WHERE workspace_id = %(ws)s AND node_id IS NULL AND role = 'owner'
              AND principal_type = 'user'
              AND NOT (principal_type = %(ptype)s AND principal_id = %(pid)s)
              AND (%(changing_local)s OR principal_id <> %(local)s)""",
            {
                "ws": self.workspace_id,
                "ptype": principal_type,
                "pid": principal_id,
                "changing_local": changing_local,
                "local": local,
            },
        )
        if not await cur.fetchone():
            raise AccessError(
                "The workspace needs at least one owner; make someone else owner first"
            )

    async def own_new_node(self, conn: AsyncConnection, user_id: str, node_id: str) -> None:
        """Makes the user owner of a node they just added (013_node_creator_owns.sql)."""
        await conn.execute(
            "SELECT own_new_node(workspace_id, %s, id, path) FROM nodes WHERE id = %s AND workspace_id = %s",
            (user_id, node_id, self.workspace_id),
        )

    async def audit(
        self, conn: AsyncConnection, principal: Principal, action: str, target: dict[str, Any]
    ) -> None:
        recorded = {**target, "via": principal.via} if principal.via else target
        if principal.pipeline is not None:
            recorded = {
                **recorded,
                "pipeline": principal.pipeline.id,
                "key": principal.pipeline.key_id,
            }
        await conn.execute(
            "INSERT INTO audit_log (workspace_id, actor_type, actor_id, action, target) VALUES (%s, %s, %s, %s, %s)",
            (self.workspace_id, principal.actor, principal.user_id, action, Jsonb(recorded)),
        )

    async def audit_log(
        self,
        limit: int = 100,
        kinds: list[str] | None = None,
        actor: str | None = None,
        before: int | None = None,
    ) -> tuple[list[dict[str, Any]], str | None]:
        """
        One page, newest first, and the `before` of the next one (None on the last).
        `kinds` keeps only actions starting with those (e.g. "group" for group.*), and
        `actor` only what that user did, or what was done for them.

        A page starts after the entry `before` names, in the order the log is listed in, so
        entries added meanwhile move nothing between pages.
        """
        limit = min(max(limit, 1), 1000)
        where = ""
        if kinds:
            where += " AND split_part(action, '.', 1) = ANY(%(kinds)s)"
        if actor:
            where += " AND actor_id = %(actor)s"
        if before is not None:
            where += (
                " AND (at, id) < (SELECT at, id FROM audit_log"
                " WHERE id = %(before)s AND workspace_id = %(ws)s)"
            )
        async with self.pool.connection() as conn:
            cur = await conn.execute(
                "SELECT id, actor_type, actor_id, action, target, at FROM audit_log "  # pyrefly: ignore[bad-argument-type]
                f"WHERE workspace_id = %(ws)s{where} ORDER BY at DESC, id DESC LIMIT %(limit)s",
                {
                    "ws": self.workspace_id,
                    "kinds": kinds,
                    "actor": actor,
                    "before": before,
                    "limit": limit + 1,
                },
            )
            rows = await cur.fetchall()
        page = rows[:limit]
        entries = [
            {
                "id": str(eid),
                "actorType": actor_type,
                "actorId": str(actor_id) if actor_id else None,
                "action": action,
                "target": target,
                "at": iso(at),
            }
            for eid, actor_type, actor_id, action, target, at in page
        ]
        return entries, str(page[-1][0]) if len(rows) > limit else None
