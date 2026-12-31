"""The workspace storage this server serves, once the database is ready.

It holds the default workspace, whether row-level security can be used, and
the change events that every process hears through LISTEN/NOTIFY
(events.py). A request in another workspace (workspaces.py) uses
in_workspace(), the same storage bound to that workspace's id. It opens only
once the database has exactly the migrations this server knows (db.py, which
applies them); until then the storage routes answer 503.
"""

from __future__ import annotations

import json
import logging
from collections.abc import AsyncGenerator
from contextlib import asynccontextmanager
from dataclasses import dataclass, field, replace
from typing import Any, LiteralString

from psycopg import AsyncConnection, sql
from psycopg_pool import AsyncConnectionPool

from .access import AccessService
from .blobs import BlobStore, S3Settings
from .db import APP_ROLE, as_user
from .events import EVERYONE, EventHub
from .search import SearchService
from .semantic import SemanticIndex

logger = logging.getLogger("api")

# The LISTEN/NOTIFY channel change events travel on (events.py reads the payload).
EVENTS_CHANNEL = "workspace_files"

# What the restricted role needs, table by table: `python -m api.migrate` (or a
# server whose account owns the tables) grants it to APP_ROLE; a role the
# database's admins manage (ROW_SECURITY_ROLE) must already have it.
_READ: LiteralString = "workspaces, node_types, blobs, nodes, files, file_versions, experiments, users, blob_texts, blob_chunks, proposals, run_reads"
_WRITE: LiteralString = "blobs, nodes, files, file_versions, experiments, audit_log, blob_texts, blob_chunks, proposals, run_reads"
_MEMORY: LiteralString = (
    "memories, memory_versions, memory_events, memory_settings, memory_incognito_chats, memory_inbox, "
    "memory_learned_chats, shared_memories, shared_memory_versions, shared_memory_proposals, shared_memory_settings"
)
TABLE_PRIVILEGES: tuple[tuple[LiteralString, LiteralString], ...] = (
    ("SELECT", _READ),
    ("INSERT", _WRITE),
    ("UPDATE", "nodes, files, experiments, proposals"),
    # An Experiment's Runs (029_runs.sql).
    ("SELECT, INSERT, UPDATE", "runs"),
    # Who works on an experiment (025_experiment_maintainers.sql).
    ("SELECT, INSERT, DELETE", "experiment_collaborators"),
    # Discussion on Experiments (031_comments.sql).
    ("SELECT, INSERT, UPDATE", "experiment_comments"),
    ("SELECT, INSERT, DELETE", "experiment_comment_versions"),
    ("SELECT, INSERT, UPDATE, DELETE", "chats, chat_runs"),
    ("SELECT, INSERT", "chat_snapshot_messages"),
    # Shared copies of chats, and who they are for (044_chat_shares.sql).
    ("SELECT, INSERT, UPDATE, DELETE", "chat_shares"),
    ("SELECT, INSERT, DELETE", "chat_share_access"),
    # What happened that involves a person (050_notifications.sql).
    ("SELECT, UPDATE", "notifications"),
    # What people report from inside the app (047_reports.sql).
    ("SELECT, INSERT", "reports, report_attachments"),
    # Draft skills tried in one chat (034_skill_draft_trials.sql).
    ("SELECT, INSERT, UPDATE, DELETE", "chat_skill_trials"),
    ("SELECT, INSERT, UPDATE, DELETE", _MEMORY),
    ("SELECT", "memory_pack_installs, hub_memory_packs, hub_memory_pack_versions"),
)
SEQUENCES = ("audit_log_id_seq",)
# The advisory lock schema changes take (db.MIGRATE_LOCK): grants are one too.
_LOCK = "SELECT pg_advisory_xact_lock(hashtext('knowledge-chatroom:migrate'))"


@dataclass
class Storage:
    pool: AsyncConnectionPool
    workspace_id: str
    # Whether users' queries also run as the restricted role, so Postgres checks access too.
    row_security: bool
    access: AccessService
    # That role: APP_ROLE, or ROW_SECURITY_ROLE.
    role: str = APP_ROLE
    # The blob store and change events, for /files; None in tests that leave them out.
    blobs: BlobStore | None = None
    events: EventHub | None = None
    # Search by meaning, when an embedding model is set (semantic.py).
    semantic: SemanticIndex | None = None
    # The default workspace's storage, and this storage bound to other workspaces, by id.
    _views: dict[str, Storage] = field(default_factory=dict, repr=False)

    def in_workspace(self, workspace_id: str) -> Storage:
        """
        This storage for another workspace: the same pool, blob store, events
        and search index, with the workspace's own id. Whether the caller may
        use that workspace is checked before (workspaces.py).
        """
        if workspace_id == self.workspace_id:
            return self
        view = self._views.get(workspace_id)
        if view is None:
            view = replace(
                self, workspace_id=workspace_id, access=self.access.in_workspace(workspace_id)
            )
            self._views[workspace_id] = view
        return view

    def require_blobs(self) -> BlobStore:
        """Return the blob store required by a content operation."""
        if self.blobs is None:
            raise RuntimeError("Blob store is not configured")
        return self.blobs

    def require_events(self) -> EventHub:
        """Return the event hub required by a watch operation."""
        if self.events is None:
            raise RuntimeError("Event hub is not configured")
        return self.events

    @property
    def search(self) -> SearchService:
        return SearchService(self.workspace_id, self.blobs, self.semantic)

    @asynccontextmanager
    async def as_person(self, user_id: str) -> AsyncGenerator[AsyncConnection]:
        """One transaction for this user: as the restricted role when row security is on."""
        if self.row_security:
            async with as_user(self.pool, user_id, self.role) as conn:
                yield conn
        else:
            async with self.pool.connection() as conn, conn.transaction():
                yield conn

    async def notify(self, conn: AsyncConnection, event: dict[str, Any]) -> None:
        """Tells every process about a change, when `conn`'s transaction commits."""
        payload = json.dumps(
            {**event, "workspaceId": self.workspace_id}, separators=(",", ":"), ensure_ascii=False
        )
        await conn.execute("SELECT pg_notify(%s, %s)", (EVENTS_CHANNEL, payload))


async def notify_people(
    conn: AsyncConnection, event: dict[str, Any], user_id: str | None = None
) -> None:
    """
    Tells one person's open apps about something, whichever workspace each is
    in, or everyone's without `user_id`, when `conn`'s transaction commits.
    """
    payload = json.dumps(
        {**event, "people": user_id or EVERYONE}, separators=(",", ":"), ensure_ascii=False
    )
    await conn.execute("SELECT pg_notify(%s, %s)", (EVENTS_CHANNEL, payload))


def _pairs() -> list[tuple[str, str]]:
    """(table, privilege) for every privilege in TABLE_PRIVILEGES."""
    return [
        (table.strip(), privilege.strip())
        for privileges, tables in TABLE_PRIVILEGES
        for table in tables.split(",")
        for privilege in privileges.split(",")
    ]


async def grant_app_role(conn: AsyncConnection, role: str = APP_ROLE) -> None:
    """
    Grants `role` what the services need. Only the tables' owner can: the
    migrate command runs this, and so does a server whose account owns them.
    Idempotent; the caller holds the migration lock.
    """
    who = sql.Identifier(role)
    await conn.execute(
        sql.SQL("GRANT USAGE ON SCHEMA {} TO {}").format(
            sql.Identifier(await _current_schema(conn)), who
        )
    )
    for privileges, tables in TABLE_PRIVILEGES:
        await conn.execute(
            sql.SQL("GRANT {} ON {} TO {}").format(sql.SQL(privileges), sql.SQL(tables), who)
        )
    for sequence in SEQUENCES:
        await conn.execute(
            sql.SQL("GRANT USAGE ON SEQUENCE {} TO {}").format(sql.Identifier(sequence), who)
        )


async def missing_privileges(conn: AsyncConnection, role: str) -> list[str]:
    """What `role` lacks of what the services need, as "SELECT on nodes"; empty when nothing."""
    pairs = _pairs()
    cur = await conn.execute(
        """
        SELECT 'USAGE on schema ' || current_schema()
        WHERE NOT has_schema_privilege(%(role)s, current_schema(), 'USAGE')
        UNION ALL
        SELECT p || ' on ' || t
        FROM unnest(%(tables)s::text[], %(privileges)s::text[]) AS x(t, p)
        WHERE to_regclass(t) IS NULL OR NOT has_table_privilege(%(role)s, t, p)
        UNION ALL
        SELECT 'USAGE on sequence ' || s
        FROM unnest(%(sequences)s::text[]) AS y(s)
        WHERE to_regclass(s) IS NULL OR NOT has_sequence_privilege(%(role)s, s, 'USAGE')""",
        {
            "role": role,
            "tables": [t for t, _ in pairs],
            "privileges": [p for _, p in pairs],
            "sequences": list(SEQUENCES),
        },
    )
    return [what for (what,) in await cur.fetchall()]


async def _current_schema(conn: AsyncConnection) -> str:
    cur = await conn.execute("SELECT current_schema()")
    row = await cur.fetchone()
    assert row is not None
    return row[0]


async def prepare_row_security(conn: AsyncConnection, role: str = APP_ROLE) -> bool:
    """
    Whether `role` can be used for users' queries. APP_ROLE gets what the
    services need first when this account owns the tables (one account for
    schema and data, the default); otherwise the migrate command granted it,
    or for a role the database's admins manage, they did. MissingPrivilegesError
    when the role can be used but lacks some of it: its queries would fail.
    """
    async with conn.transaction():
        await conn.execute(_LOCK)
        cur = await conn.execute(
            """
            SELECT r.oid IS NOT NULL AND (me.rolsuper OR pg_has_role(current_user, r.oid, 'MEMBER')),
                   coalesce((SELECT pg_has_role(current_user, relowner, 'USAGE')
                             FROM pg_class WHERE oid = to_regclass('nodes')), false)
            FROM pg_roles me LEFT JOIN pg_roles r ON r.rolname = %s
            WHERE me.rolname = current_user""",
            (role,),
        )
        row = await cur.fetchone()
        if not row or not row[0]:
            return False
        if role == APP_ROLE and row[1]:
            await grant_app_role(conn, role)
        missing = await missing_privileges(conn, role)
    if missing:
        raise MissingPrivilegesError(role, missing)
    return True


class RowSecurityRefusedError(RuntimeError):
    """Storage isn't served: Postgres can't enforce access as required."""


class RowSecurityOffError(RowSecurityRefusedError):
    """Row-level security is required, and this database user can't use the restricted role."""

    def __init__(self, role: str = APP_ROLE) -> None:
        if role == APP_ROLE:
            hint = (
                f"(see 004_row_security.sql), and ROW_SECURITY=required. An admin can run "
                f"CREATE ROLE {role} NOLOGIN; GRANT {role} TO <this user>;"
            )
        else:
            hint = f"(ROW_SECURITY_ROLE). An admin can run GRANT {role} TO <this user>;"
        super().__init__(
            f"row-level security is off: this database user can't use role {role} {hint}"
        )


class MissingPrivilegesError(RowSecurityRefusedError):
    """The restricted role can be used but lacks privileges the services need."""

    def __init__(self, role: str, missing: list[str]) -> None:
        self.missing = missing
        shown = ", ".join(missing[:8]) + (
            f" and {len(missing) - 8} more" if len(missing) > 8 else ""
        )
        fix = (
            "run `python -m api.migrate` with the account that owns the schema (MIGRATION_DATABASE_URL)"
            if role == APP_ROLE
            else "the database's admins must grant them (ROW_SECURITY_ROLE)"
        )
        super().__init__(f"role {role} lacks {shown}: {fix}")


async def open_storage(
    pool: AsyncConnectionPool,
    s3: S3Settings | None = None,
    *,
    require_row_security: bool = False,
    role: str = APP_ROLE,
) -> Storage:
    """
    The storage of the default workspace; the database must be migrated. Without
    `s3`, no file routes. Users' queries run as the restricted `role`.
    RowSecurityOffError when `require_row_security` and Postgres can't enforce
    access for this database user; MissingPrivilegesError when the role lacks
    privileges, as its queries would fail.
    """
    async with pool.connection() as conn:
        row_security = await prepare_row_security(conn, role)
        cur = await conn.execute("SELECT id FROM workspaces WHERE slug = 'default'")
        row = await cur.fetchone()
    if not row:
        raise RuntimeError("Workspace default not found")
    if not row_security and require_row_security:
        raise RowSecurityOffError(role)
    if not row_security:
        logger.warning(
            "row-level security is off: this database user can't use role %s (see 004_row_security.sql). "
            "Access is still checked by the app.",
            role,
        )
    workspace_id = str(row[0])
    blobs = None
    if s3 is not None:
        blobs = BlobStore(s3)
        await blobs.ensure_bucket()
    assert isinstance(pool.conninfo, str)
    return Storage(
        pool=pool,
        workspace_id=workspace_id,
        row_security=row_security,
        role=role,
        access=AccessService(pool, workspace_id),
        blobs=blobs,
        events=EventHub(pool.conninfo, EVENTS_CHANNEL),
    )
