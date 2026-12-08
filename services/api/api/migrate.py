"""Applies the SQL migrations and exits: `python -m api.migrate`.

For deployments that run api with MIGRATIONS=off (several replicas), or with a
database account for the server that may not change the schema (one for data
only, beside an account that owns the schema): a deploy step runs this once,
and the servers start serving storage when it is done. It takes the same
advisory lock a server does, so running both is safe.

It connects with MIGRATION_DATABASE_URL, the account that may change the
schema, or else DATABASE_URL (and reads MIGRATIONS_DIR when not the
repository's). After the migrations it grants the restricted role
knowledge_user what the services need, unless ROW_SECURITY_ROLE names a role
the database's admins manage. With MIGRATION_DATABASE_URL, the server's
account can't change the schema, so this also sets up search by meaning for
the EMBEDDING_* settings the servers use (unless EMBEDDING_MODEL=off).
"""

from __future__ import annotations

import asyncio
import os
from collections.abc import Mapping
from pathlib import Path

from . import db, storage
from .config import DEFAULT_MIGRATIONS_DIR, row_security_role
from .semantic import EmbeddingSettings, SemanticIndex, embedding_settings


async def apply(
    database_url: str,
    directory: Path,
    *,
    role: str = db.APP_ROLE,
    embedding: EmbeddingSettings | None = None,
) -> list[str]:
    """
    Applies what is missing, grants `role` what the services need when it is
    APP_ROLE (and exists), and with `embedding` sets up search by meaning.
    The names applied. RuntimeError for a database newer than this code.
    """
    pool = db.open_pool(database_url)
    await pool.open()
    try:
        found = await db.schema(pool, directory)
        if found.state is db.SchemaState.AHEAD:
            raise RuntimeError(
                f"The database has migrations this version doesn't know ({', '.join(found.unknown)}): update api"
            )
        applied = await db.migrate(pool, directory)
        if role == db.APP_ROLE:
            async with pool.connection() as conn, conn.transaction():
                await conn.execute(db.MIGRATE_LOCK)
                cur = await conn.execute("SELECT 1 FROM pg_roles WHERE rolname = %s", (role,))
                # Without the role (no CREATEROLE when 004 ran) row-level security stays off.
                if await cur.fetchone():
                    await storage.grant_app_role(conn, role)
        if embedding is not None:
            semantic = SemanticIndex(pool, embedding.embedder(), embedding.min_similarity)
            if not await semantic.prepare():
                print("search by meaning is not set up: this Postgres has no pgvector")
        return applied
    finally:
        await pool.close()


def main(env: Mapping[str, str] = os.environ) -> None:
    schema_url = (env.get("MIGRATION_DATABASE_URL") or "").strip()
    database_url = schema_url or (env.get("DATABASE_URL") or "").strip()
    if not database_url:
        raise SystemExit(
            "[api] neither MIGRATION_DATABASE_URL nor DATABASE_URL is set: there is no database to migrate"
        )
    directory = Path(env.get("MIGRATIONS_DIR") or DEFAULT_MIGRATIONS_DIR)
    try:
        applied = asyncio.run(
            apply(
                database_url,
                directory,
                role=row_security_role(env),
                embedding=embedding_settings(env) if schema_url else None,
            )
        )
    except Exception as err:
        raise SystemExit(f"[api] couldn't apply the migrations: {err}") from err
    print(
        f"applied: {', '.join(applied)}"
        if applied
        else "nothing to apply: the database is up to date"
    )


if __name__ == "__main__":
    main()
