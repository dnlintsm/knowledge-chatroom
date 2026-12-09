"""A database whose schema and data have separate accounts, as some admins require.

The admins create every role and grant: a group that owns the schema, a
migrator login that acts as that group (DDL and DML), a group with DML
privileges by default privileges, and an app login in that group (DML only,
no BYPASSRLS). The server runs as the app login and never changes the schema
or grants anything; `python -m api.migrate` runs as the migrator.

Needs TEST_DATABASE_URL as a superuser that may create roles and databases,
and S3_ENDPOINT, as test_files.py.
"""

from __future__ import annotations

import logging
import os
import uuid
from collections.abc import AsyncIterator
from dataclasses import dataclass
from typing import cast

import anyio
import psycopg
import pytest
from psycopg import conninfo, errors
from support import ALICE, BOB, SECRET, URL, Client, join
from test_files import s3
from test_search import TopicEmbedder

from api import app as app_module
from api import db, migrate
from api.semantic import EmbeddingSettings, SchemaNotPreparedError, SemanticIndex

pytestmark = [
    pytest.mark.anyio,
    pytest.mark.skipif(
        not URL or not os.environ.get("S3_ENDPOINT"),
        reason="TEST_DATABASE_URL and S3_ENDPOINT are not set",
    ),
]
PASSWORD = "split-accounts-test"


@dataclass
class Layout:
    owner: str
    rw: str
    admin: str  # the new database, as the superuser
    app: str  # the app login: DML only
    migrator: str  # the migrator login, acting as the owner group
    workspace: str = ""


@pytest.fixture
def anyio_backend():
    return "asyncio"


@pytest.fixture(autouse=True)
def fast_polls(monkeypatch):
    monkeypatch.setattr(app_module, "SCHEMA_POLL_SECONDS", 0.05)


@pytest.fixture
async def layout() -> AsyncIterator[Layout]:
    tag = uuid.uuid4().hex[:10]
    owner, rw = f"split_owner_{tag}", f"split_rw_{tag}"
    migrator, app = f"split_migrator_{tag}", f"split_app_{tag}"
    name = f"api_py_split_{tag}"
    assert URL
    async with await psycopg.AsyncConnection.connect(URL, autocommit=True) as su:
        await su.execute(
            f"DO $$ BEGIN CREATE ROLE {db.APP_ROLE} NOLOGIN; EXCEPTION WHEN duplicate_object THEN NULL; END $$"
        )
        await su.execute(f"CREATE ROLE {owner} NOLOGIN")
        await su.execute(f"CREATE ROLE {rw} NOLOGIN")
        await su.execute(f"CREATE ROLE {migrator} LOGIN PASSWORD '{PASSWORD}' IN ROLE {owner}")
        await su.execute(f"CREATE ROLE {app} LOGIN PASSWORD '{PASSWORD}' IN ROLE {rw}")
        await su.execute(f'CREATE DATABASE "{name}" OWNER {owner}')
        admin = conninfo.make_conninfo(URL, dbname=name)
        try:
            async with await psycopg.AsyncConnection.connect(admin, autocommit=True) as conn:
                # The admins install the extensions.
                await conn.execute("CREATE EXTENSION ltree")
                await conn.execute("CREATE EXTENSION pg_trgm")
                cur = await conn.execute(
                    "SELECT 1 FROM pg_available_extensions WHERE name = 'vector'"
                )
                if await cur.fetchone():
                    await conn.execute("CREATE EXTENSION vector")
                await conn.execute("REVOKE CREATE ON SCHEMA public FROM PUBLIC")
                await conn.execute(f"ALTER SCHEMA public OWNER TO {owner}")
                await conn.execute(f"GRANT USAGE ON SCHEMA public TO {rw}")
                await conn.execute(
                    f"ALTER DEFAULT PRIVILEGES FOR ROLE {owner} IN SCHEMA public "
                    f"GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO {rw}"
                )
                await conn.execute(
                    f"ALTER DEFAULT PRIVILEGES FOR ROLE {owner} IN SCHEMA public "
                    f"GRANT USAGE, SELECT ON SEQUENCES TO {rw}"
                )
            yield Layout(
                owner=owner,
                rw=rw,
                admin=admin,
                app=conninfo.make_conninfo(URL, dbname=name, user=app, password=PASSWORD),
                migrator=conninfo.make_conninfo(
                    URL, dbname=name, user=migrator, password=PASSWORD, options=f"-c role={owner}"
                ),
            )
        finally:
            await su.execute(f'DROP DATABASE "{name}" WITH (FORCE)')
            for role in (app, migrator, rw, owner):
                await su.execute(f"DROP ROLE {role}")


async def run_migrate(env: dict[str, str]) -> None:
    await anyio.to_thread.run_sync(migrate.main, {"EMBEDDING_MODEL": "off", **env})


async def fetch(url: str, query: str, *params) -> list[tuple]:
    async with await psycopg.AsyncConnection.connect(url, autocommit=True) as conn:
        cur = await conn.execute(query, params)  # pyrefly: ignore[no-matching-overload]
        return await cur.fetchall()


async def storage_opens(app) -> bool:
    for _ in range(200):
        if app.state.storage is not None:
            return True
        await anyio.sleep(0.05)
    return False


async def default_workspace(layout: Layout) -> str:
    [(ws,)] = await fetch(layout.admin, "SELECT id::text FROM workspaces WHERE slug = 'default'")
    return ws


async def test_the_app_account_waits_for_the_migrate_command_and_grants_nothing(layout, capsys):
    settings = {"row_security_role": layout.rw, "row_security_required": True}
    async with Client(layout.app, SECRET, workspace=None, s3=s3(), **settings) as (api, app):
        # It may not change the schema, so it doesn't try: it waits, and says for what.
        await anyio.sleep(0.3)
        assert app.state.can_migrate is False
        assert app.state.schema.state is db.SchemaState.BEHIND
        assert (await api.get("/health")).json()["database"] == "behind"
        assert await fetch(layout.admin, "SELECT to_regclass('schema_migrations')") == [(None,)]

        await run_migrate(
            {"MIGRATION_DATABASE_URL": layout.migrator, "ROW_SECURITY_ROLE": layout.rw}
        )
        assert capsys.readouterr().out.startswith("applied: 001_init.sql, ")
        assert await storage_opens(app)
        assert (await api.get("/health")).json() == {"status": "ok", "rowSecurity": "on"}

        # The owner group owns everything the migrations made, and nobody granted
        # anything: the rw group has only what the admins' default privileges give.
        owners = await fetch(
            layout.admin,
            "SELECT DISTINCT tableowner FROM pg_tables WHERE schemaname = 'public'",
        )
        assert owners == [(layout.owner,)]
        granted = await fetch(
            layout.admin,
            "SELECT DISTINCT grantor, grantee FROM information_schema.role_table_grants "
            "WHERE table_schema = 'public' AND grantee IN (%s, %s)",
            layout.rw,
            db.APP_ROLE,
        )
        assert granted == [(layout.owner, layout.rw)]

        # Signed-in users' queries run as the rw group: row-level security applies.
        ws = await default_workspace(layout)
        await join(api, ALICE, BOB, ws=ws)
        alice, bob = ({**who, "X-Knowledge-Workspace": ws} for who in (ALICE, BOB))
        made = await api.post("/nodes", headers=alice, json={"parentId": None, "name": "Etch"})
        assert made.status_code == 201, made.text
        node = made.json()["id"]
        put = await api.put(f"/files/notes/recipe.md?node={node}", headers=alice, content=b"recipe")
        assert put.status_code in (200, 201), put.text
        read = await api.get(f"/files/notes/recipe.md?node={node}", headers=alice)
        assert (read.status_code, read.content) == (200, b"recipe")
        hidden = await api.get(f"/files?node={node}", headers=bob)
        assert (hidden.status_code, hidden.json()) == (404, {"error": "Node not found"})
        made = await api.post("/experiments", headers=alice, json={"nodeId": node, "title": "X"})
        assert made.status_code == 201, made.text
        experiment = made.json()["id"]
        said = await api.post(
            f"/experiments/{experiment}/comments", headers=alice, json={"body": "first"}
        )
        assert said.status_code == 201, said.text

    # The app's own work, outside a user's transaction, sees every row (038_service_policy.sql);
    # the same login switched to the rw group, for nobody in particular, sees none.
    every = await fetch(layout.admin, "SELECT count(*) FROM files")
    assert every[0][0] > 0
    assert await fetch(layout.app, "SELECT count(*) FROM files") == every
    async with await psycopg.AsyncConnection.connect(layout.app) as conn, conn.transaction():
        await conn.execute(f"SET LOCAL ROLE {layout.rw}")
        cur = await conn.execute("SELECT count(*) FROM files")
        assert await cur.fetchone() == (0,)

    # The guard triggers check users' own queries under this role too, not only knowledge_user's.
    [(alice_id,)] = await fetch(
        layout.admin, "SELECT id::text FROM users WHERE email = 'alice@example.com'"
    )
    [(bob_id,)] = await fetch(
        layout.admin, "SELECT id::text FROM users WHERE email = 'bob@example.com'"
    )
    for query, refused in (
        ("UPDATE experiments SET author_id = %s WHERE id = %s", "author never changes"),
        (
            "UPDATE experiment_comments SET author_id = %s WHERE experiment_id = %s",
            "stays where it was written",
        ),
    ):
        async with await psycopg.AsyncConnection.connect(layout.app) as conn:
            with pytest.raises(errors.RaiseException, match=refused):
                async with conn.transaction():
                    await conn.execute(f"SET LOCAL ROLE {layout.rw}")
                    await conn.execute("SELECT set_config('app.user_id', %s, true)", (alice_id,))
                    await conn.execute(query, (bob_id, experiment))  # pyrefly: ignore[no-matching-overload]

    # And it may not change the schema.
    async with await psycopg.AsyncConnection.connect(layout.app, autocommit=True) as conn:
        for statement in (
            "CREATE TABLE added (id int)",
            "ALTER TABLE files ADD COLUMN added int",
            "DROP TABLE chats",
        ):
            with pytest.raises(errors.InsufficientPrivilege):
                await conn.execute(statement)  # pyrefly: ignore[no-matching-overload]


async def test_a_role_lacking_a_privilege_is_refused_not_served(layout, caplog):
    await run_migrate({"MIGRATION_DATABASE_URL": layout.migrator, "ROW_SECURITY_ROLE": layout.rw})
    async with await psycopg.AsyncConnection.connect(layout.admin, autocommit=True) as conn:
        await conn.execute(f"REVOKE UPDATE ON files FROM {layout.rw}")
    settings = {"row_security_role": layout.rw, "row_security_required": True}
    with caplog.at_level(logging.ERROR, logger="api"):
        async with Client(layout.app, SECRET, workspace=None, s3=s3(), **settings) as (api, app):
            await anyio.sleep(0.3)
            assert app.state.storage is None
            health = await api.get("/health")
            assert (health.status_code, health.json()["rowSecurity"]) == (503, "off")
            assert (await api.get("/files", headers=ALICE)).status_code == 503
            assert f"role {layout.rw} lacks UPDATE on files" in caplog.text
            assert "the database's admins must grant them" in caplog.text

            # The admins grant it: the next poll serves storage.
            async with await psycopg.AsyncConnection.connect(layout.admin, autocommit=True) as conn:
                await conn.execute(f"GRANT UPDATE ON files TO {layout.rw}")
            assert await storage_opens(app)
            assert (await api.get("/health")).json() == {"status": "ok", "rowSecurity": "on"}


async def test_knowledge_user_is_granted_by_the_migrate_command_not_the_app(layout, caplog):
    """
    The default restricted role, with an app account that doesn't own the tables.
    The server used to grant knowledge_user at startup; from such an account
    the grants did nothing, yet it served storage with rowSecurity "on" and
    every signed-in query failed with "permission denied". It now refuses until
    the migrate command, with the schema's account, has granted them.
    """
    assert URL
    async with await psycopg.AsyncConnection.connect(URL, autocommit=True) as su:
        app_login = conninfo.conninfo_to_dict(layout.app)["user"]
        await su.execute(f"GRANT {db.APP_ROLE} TO {app_login}")
    # The migrations only, as a server applying them with this account did: no grants.
    pool = db.open_pool(layout.migrator)
    await pool.open()
    try:
        await db.migrate(pool, migrate.DEFAULT_MIGRATIONS_DIR)
    finally:
        await pool.close()

    with caplog.at_level(logging.ERROR, logger="api"):
        async with Client(layout.app, SECRET, workspace=None, s3=s3()) as (api, app):
            await anyio.sleep(0.3)
            assert app.state.storage is None
            assert (await api.get("/health")).status_code == 503
            assert f"role {db.APP_ROLE} lacks " in caplog.text
            assert "run `python -m api.migrate`" in caplog.text

            await run_migrate({"MIGRATION_DATABASE_URL": layout.migrator})
            assert await storage_opens(app)
            assert (await api.get("/health")).json() == {"status": "ok", "rowSecurity": "on"}
            ws = await default_workspace(layout)
            alice = {**ALICE, "X-Knowledge-Workspace": ws}
            assert (await api.get("/workspaces", headers=ALICE)).status_code == 200
            put = await api.put("/files/notes/plan.md", headers=alice, content=b"# Plan\n")
            assert put.status_code in (200, 201), put.text
            assert (await api.get("/files/notes/plan.md", headers=alice)).content == b"# Plan\n"


async def test_search_by_meaning_is_set_up_by_the_migrate_command(layout):
    if not await fetch(layout.admin, "SELECT 1 FROM pg_extension WHERE extname = 'vector'"):
        pytest.skip("this Postgres has no pgvector")
    await run_migrate({"MIGRATION_DATABASE_URL": layout.migrator, "ROW_SECURITY_ROLE": layout.rw})
    app_pool = db.open_pool(layout.app)
    await app_pool.open()
    try:
        # The app account may not add the column for its model's vectors: it says what would.
        with pytest.raises(SchemaNotPreparedError, match="python -m api.migrate"):
            await SemanticIndex(app_pool, TopicEmbedder()).prepare()

        # The migrate command does, for the servers' EMBEDDING_* settings.
        class Settings:
            min_similarity = None

            def embedder(self):
                return TopicEmbedder()

        await migrate.apply(
            layout.migrator,
            migrate.DEFAULT_MIGRATIONS_DIR,
            role=layout.rw,
            embedding=cast(EmbeddingSettings, Settings()),
        )
        assert await fetch(layout.admin, "SELECT model, dims FROM search_embedding") == [
            ("topics", 4)
        ]
        semantic = SemanticIndex(app_pool, TopicEmbedder())
        assert await semantic.prepare() and semantic.ready
        # Another model is the migrate command's to set up again.
        with pytest.raises(SchemaNotPreparedError, match="set up for topics"):
            await SemanticIndex(app_pool, TopicEmbedder("topics-2", extra=2)).prepare()
    finally:
        await app_pool.close()


async def test_every_table_with_row_security_has_a_service_policy(database):
    missing = await fetch(
        database,
        """
        SELECT c.relname FROM pg_class c
        WHERE c.relnamespace = 'public'::regnamespace AND c.relrowsecurity
          AND NOT EXISTS (SELECT 1 FROM pg_policy p
                          WHERE p.polrelid = c.oid AND p.polname = c.relname || '_service')
        ORDER BY 1""",
    )
    assert missing == [], (
        "a migration turned on row-level security without a <table>_service policy"
    )
    assert await fetch(
        database, "SELECT count(*) > 20 FROM pg_policy WHERE polname LIKE '%%\\_service'"
    ) == [(True,)]
