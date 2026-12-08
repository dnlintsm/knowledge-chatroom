"""Postgres connection pool, migrations and row-level security.

This server applies the SQL migrations (MIGRATIONS_DIR) under an advisory lock,
unless MIGRATIONS=off or its database account can't change the schema (one kept
for data only, beside another that owns the schema): then it waits for another
process to apply them (`python -m api.migrate`, with MIGRATION_DATABASE_URL).
Either way it checks that the database has exactly the ones it was built for,
and refuses a database with migrations it doesn't know.
Each signed-in user's queries run in one transaction as the restricted role
(APP_ROLE, or ROW_SECURITY_ROLE) with `app.user_id` set, so the row-level
security policies (004_row_security.sql) back up every access check.
"""

from __future__ import annotations

import re
from collections.abc import AsyncGenerator
from contextlib import asynccontextmanager
from dataclasses import dataclass
from enum import StrEnum
from pathlib import Path

from psycopg import AsyncConnection, sql
from psycopg_pool import AsyncConnectionPool

APP_ROLE = "knowledge_user"
_MIGRATION = re.compile(r"^\d+_.*\.sql$")


class SchemaState(StrEnum):
    READY = "ready"  # exactly the migrations this server knows
    BEHIND = "behind"  # some not applied yet: this server applies them (or, with MIGRATIONS=off, the migrate command)
    AHEAD = "ahead"  # migrations this server doesn't know: it is older than the database


@dataclass(frozen=True)
class Schema:
    state: SchemaState
    missing: tuple[str, ...] = ()
    unknown: tuple[str, ...] = ()


def known_migrations(directory: Path) -> list[str]:
    """The migration files this server was built for, in order."""
    return sorted(p.name for p in directory.iterdir() if _MIGRATION.match(p.name))


def compare(known: list[str], applied: set[str]) -> Schema:
    unknown = tuple(sorted(applied - set(known)))
    if unknown:
        return Schema(SchemaState.AHEAD, unknown=unknown)
    missing = tuple(name for name in known if name not in applied)
    return Schema(SchemaState.BEHIND, missing=missing) if missing else Schema(SchemaState.READY)


async def applied_migrations(conn: AsyncConnection) -> set[str]:
    """The migrations recorded in schema_migrations; none before the first one ran."""
    cur = await conn.execute("SELECT to_regclass('schema_migrations') IS NOT NULL")
    row = await cur.fetchone()
    if not row or not row[0]:
        return set()
    cur = await conn.execute("SELECT name FROM schema_migrations")
    return {name for (name,) in await cur.fetchall()}


async def schema(pool: AsyncConnectionPool, directory: Path) -> Schema:
    async with pool.connection() as conn:
        return compare(known_migrations(directory), await applied_migrations(conn))


# The advisory lock migrate() takes: one process changes the schema at a time.
MIGRATE_LOCK = "SELECT pg_advisory_xact_lock(hashtext('knowledge-chatroom:migrate'))"


async def migrate(pool: AsyncConnectionPool, directory: Path) -> list[str]:
    """
    Applies the migrations not applied yet, in order, and records them in
    schema_migrations, all in one transaction.
    Returns the ones applied.
    """
    files = known_migrations(directory)
    async with pool.connection() as conn, conn.transaction():
        await conn.execute(MIGRATE_LOCK)
        await conn.execute(
            """
            CREATE TABLE IF NOT EXISTS schema_migrations (
              name       text PRIMARY KEY,
              applied_at timestamptz NOT NULL DEFAULT now()
            )"""
        )
        cur = await conn.execute("SELECT name FROM schema_migrations")
        done = {name for (name,) in await cur.fetchall()}
        applied: list[str] = []
        for name in files:
            if name in done:
                continue
            # The file's statements, as written (several at once, without parameters); as
            # bytes, which psycopg sends as they are (the files are UTF-8, as the connection).
            await conn.execute((directory / name).read_bytes())
            await conn.execute("INSERT INTO schema_migrations (name) VALUES (%s)", (name,))
            applied.append(name)
        return applied


async def can_migrate(conn: AsyncConnection) -> bool:
    """
    Whether this database account may change the schema: create in it and, once
    the migrations have begun, act as the owner of what they made. An account
    for data only (DML) may not; the migrate command, run with the schema's
    account, applies them instead.
    """
    cur = await conn.execute(
        """
        SELECT has_schema_privilege(current_schema(), 'CREATE')
           AND coalesce((SELECT pg_has_role(current_user, relowner, 'USAGE')
                         FROM pg_class WHERE oid = to_regclass('schema_migrations')), true)"""
    )
    row = await cur.fetchone()
    return bool(row and row[0])


def open_pool(database_url: str) -> AsyncConnectionPool:
    """
    A small pool, opened by the app's lifespan (await pool.open()). Statements
    outside `conn.transaction()` commit on their own.
    """
    return AsyncConnectionPool(
        database_url, min_size=1, max_size=10, open=False, kwargs={"autocommit": True}
    )


@asynccontextmanager
async def as_user(
    pool: AsyncConnectionPool, user_id: str, role: str = APP_ROLE
) -> AsyncGenerator[AsyncConnection]:
    """One transaction as the restricted `role` for `user_id`, so row-level security decides what it sees."""
    async with pool.connection() as conn, conn.transaction():
        await conn.execute(sql.SQL("SET LOCAL ROLE {}").format(sql.Identifier(role)))
        await conn.execute("SELECT set_config('app.user_id', %s, true)", (user_id,))
        yield conn
