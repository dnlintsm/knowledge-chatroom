"""Workspace memberships: the backfill, the one-time owner bootstrap and selectors.

The isolation rules across two workspaces are in the conformance suite
(packages/contracts/conformance/workspaces.test.ts); these need the database
before and after the migration, or many sign-ins at once.
"""

from __future__ import annotations

import asyncio
import time
import uuid
from collections.abc import AsyncIterator

import psycopg
import pytest
from psycopg import conninfo
from support import (
    DEFAULT_WS,
    SECRET,
    URL,
    WS_HEADER,
    Client,
    join,
    signed_in_id,
    storage_token,
    user,
)

from api import db, tokens
from api import session as session_module
from api import workspaces as workspaces_module
from api.access import AccessError, AccessService, Principal
from api.config import DEFAULT_MIGRATIONS_DIR
from api.experiments import ExperimentError

pytestmark = [
    pytest.mark.skipif(not URL, reason="needs TEST_DATABASE_URL"),
    pytest.mark.anyio,
]
MEMBERSHIPS = "023_workspace_members.sql"
CUT_OFF = "032_sign_in_bootstrap_only.sql"


async def _apply(conn: psycopg.AsyncConnection, name: str) -> None:
    async with conn.transaction():
        await conn.execute((DEFAULT_MIGRATIONS_DIR / name).read_text())  # type: ignore[arg-type]
        await conn.execute("INSERT INTO schema_migrations (name) VALUES (%s)", (name,))


@pytest.fixture
async def before() -> AsyncIterator[tuple[str, psycopg.AsyncConnection]]:
    """A database with every migration before the memberships, and a connection to it."""
    name = f"api_py_ws_{uuid.uuid4().hex[:12]}"
    async with await psycopg.AsyncConnection.connect(URL, autocommit=True) as admin:  # pyrefly: ignore[bad-argument-type]
        await admin.execute(f'CREATE DATABASE "{name}"')  # pyrefly: ignore[bad-argument-type]
        try:
            url = conninfo.make_conninfo(URL, dbname=name)  # pyrefly: ignore[bad-argument-type]
            async with await psycopg.AsyncConnection.connect(url, autocommit=True) as conn:
                await conn.execute(
                    "CREATE TABLE schema_migrations (name text PRIMARY KEY, applied_at timestamptz DEFAULT now())"
                )
                for migration in db.known_migrations(DEFAULT_MIGRATIONS_DIR):
                    if migration == MEMBERSHIPS:
                        break
                    await _apply(conn, migration)
                yield url, conn
        finally:
            await admin.execute(f'DROP DATABASE "{name}" WITH (FORCE)')  # pyrefly: ignore[bad-argument-type]


async def _one(conn: psycopg.AsyncConnection, query: str, *params) -> object:
    cur = await conn.execute(query, params)  # pyrefly: ignore[bad-argument-type]
    row = await cur.fetchone()
    return row[0] if row else None


async def _user(conn: psycopg.AsyncConnection, subject: str) -> str:
    return str(
        await _one(
            conn, "INSERT INTO users (subject, name) VALUES (%s, %s) RETURNING id", subject, subject
        )
    )


async def _rights(conn: psycopg.AsyncConnection, ws: str) -> list[tuple]:
    """Every user's effective role on the root and on every node: what the backfill must not change."""
    cur = await conn.execute(
        """
        SELECT u.subject, n.name, effective_role(%(ws)s, u.id, n.id)
        FROM users u CROSS JOIN (SELECT id, name FROM nodes UNION ALL SELECT NULL, '(root)') n
        ORDER BY 1, 2""",
        {"ws": ws},
    )
    return await cur.fetchall()


async def test_backfill_keeps_effective_access_and_records_the_bootstrap(before):
    _, conn = before
    ws = str(await _one(conn, "SELECT id FROM workspaces WHERE slug = 'default'"))
    direct = await _user(conn, "test|direct-owner")
    nested = await _user(conn, "test|nested-owner")
    node_only = await _user(conn, "test|node-only")
    chats_only = await _user(conn, "test|chats-only")
    await _user(conn, "test|nothing")
    tech = await _one(
        conn,
        """
        INSERT INTO nodes (workspace_id, type_id, parent_id, name)
        SELECT %s, id, NULL, 'Etch' FROM node_types WHERE workspace_id = %s AND depth = 1 RETURNING id""",
        ws,
        ws,
    )
    # A root owner grant to a parent group reaches members of its sub-group.
    org = await _one(
        conn, "INSERT INTO groups (workspace_id, name) VALUES (%s, 'Org') RETURNING id", ws
    )
    team = await _one(
        conn,
        "INSERT INTO groups (workspace_id, parent_id, name) VALUES (%s, %s, 'Team') RETURNING id",
        ws,
        org,
    )
    await conn.execute(
        "INSERT INTO group_members (group_id, user_id) VALUES (%s, %s)", (team, nested)
    )
    grants = [
        (None, "user", direct, "owner"),
        (None, "group", org, "owner"),
        (tech, "user", node_only, "viewer"),
    ]
    for node, ptype, pid, role in grants:
        await conn.execute(
            "INSERT INTO grants (workspace_id, node_id, principal_type, principal_id, role) VALUES (%s, %s, %s, %s, %s)",
            (ws, node, ptype, pid, role),
        )
    await conn.execute(
        "INSERT INTO chats (id, workspace_id, user_id, agent_id) VALUES ('c1', %s, %s, 'default')",
        (ws, chats_only),
    )
    rights = await _rights(conn, ws)
    grant_rows = await (await conn.execute("SELECT * FROM grants ORDER BY id")).fetchall()

    await _apply(conn, MEMBERSHIPS)

    cur = await conn.execute(
        """
        SELECT u.subject, m.role FROM workspace_members m JOIN users u ON u.id = m.user_id
        WHERE m.workspace_id = %s ORDER BY u.subject""",
        (ws,),
    )
    assert await cur.fetchall() == [
        ("local", "owner"),
        ("test|chats-only", "member"),
        ("test|direct-owner", "owner"),
        ("test|nested-owner", "owner"),
        ("test|node-only", "member"),
    ]
    assert await _rights(conn, ws) == rights
    assert await (await conn.execute("SELECT * FROM grants ORDER BY id")).fetchall() == grant_rows
    assert await _one(
        conn, "SELECT auth_bootstrapped_at IS NOT NULL FROM workspaces WHERE id = %s", ws
    )

    # Running the backfill's statements again changes nothing.
    async with conn.transaction():
        await conn.execute(
            "INSERT INTO workspace_members (workspace_id, user_id, role) VALUES (%s, %s, 'member') ON CONFLICT DO NOTHING",
            (ws, direct),
        )
    assert (
        await _one(
            conn,
            "SELECT role FROM workspace_members WHERE workspace_id = %s AND user_id = %s",
            ws,
            direct,
        )
        == "owner"
    )


async def test_a_database_only_the_local_user_owns_stays_open_for_the_first_sign_in(before):
    url, conn = before
    await _apply(conn, MEMBERSHIPS)
    ws = str(await _one(conn, "SELECT id FROM workspaces WHERE slug = 'default'"))
    assert await _one(conn, "SELECT auth_bootstrapped_at FROM workspaces WHERE id = %s", ws) is None

    pool = db.open_pool(url)
    await pool.open()
    try:
        access = AccessService(pool, ws)
        # Concurrent first sign-ins: exactly one becomes the owner.
        ids = await asyncio.gather(*(access.user_for_subject(f"test|first-{i}") for i in range(8)))
        cur = await conn.execute(
            """
            SELECT m.user_id::text, m.role, effective_role(m.workspace_id, m.user_id, NULL)
            FROM workspace_members m WHERE m.workspace_id = %s AND m.user_id = ANY(%s::uuid[])""",
            (ws, ids),
        )
        rows = await cur.fetchall()
        owners = [r for r in rows if r[1] == "owner"]
        assert len(owners) == 1 and owners[0][2] == "owner"
        # Everyone else is a Member of the default workspace (until the cut-off), with no access.
        assert sorted(r[1] for r in rows) == ["member"] * 7 + ["owner"]
        assert all(r[2] is None for r in rows if r[1] == "member")
        assert await _one(
            conn, "SELECT auth_bootstrapped_at IS NOT NULL FROM workspaces WHERE id = %s", ws
        )

        # Later sign-ins get no ownership, even after the bootstrap owner is gone.
        await conn.execute(
            "DELETE FROM grants WHERE workspace_id = %s AND principal_id = %s::uuid",
            (ws, owners[0][0]),
        )
        later = await access.user_for_subject("test|later")
        assert (
            await _one(
                conn,
                "SELECT role FROM workspace_members WHERE workspace_id = %s AND user_id = %s",
                ws,
                later,
            )
            == "member"
        )
        assert await _one(conn, "SELECT effective_role(%s, %s, NULL)", ws, later) is None
    finally:
        await pool.close()


async def test_after_the_cut_off_only_the_first_sign_in_joins(before):
    url, conn = before
    for migration in db.known_migrations(DEFAULT_MIGRATIONS_DIR):
        if migration >= MEMBERSHIPS:
            await _apply(conn, migration)
    ws = str(await _one(conn, "SELECT id FROM workspaces WHERE slug = 'default'"))
    pool = db.open_pool(url)
    await pool.open()
    try:
        access = AccessService(pool, ws)
        # Concurrent first sign-ins: exactly one becomes the owner, and nobody else joins.
        ids = await asyncio.gather(*(access.user_for_subject(f"test|first-{i}") for i in range(8)))
        cur = await conn.execute(
            """
            SELECT m.role, effective_role(m.workspace_id, m.user_id, NULL)
            FROM workspace_members m WHERE m.workspace_id = %s AND m.user_id = ANY(%s::uuid[])""",
            (ws, ids),
        )
        assert await cur.fetchall() == [("owner", "owner")]
        later = await access.user_for_subject("test|later")
        assert (
            await _one(conn, "SELECT count(*) FROM workspace_members WHERE user_id = %s", later)
            == 0
        )
    finally:
        await pool.close()


async def test_the_cut_off_keeps_members_who_joined_by_signing_in(before):
    url, conn = before
    for migration in db.known_migrations(DEFAULT_MIGRATIONS_DIR):
        if MEMBERSHIPS <= migration < CUT_OFF:
            await _apply(conn, migration)
    ws = str(await _one(conn, "SELECT id FROM workspaces WHERE slug = 'default'"))
    pool = db.open_pool(url)
    await pool.open()
    try:
        access = AccessService(pool, ws)
        owner = await access.user_for_subject("test|owner")
        joined = await access.user_for_subject("test|joined")
        await _apply(conn, CUT_OFF)
        # A new process: nothing cached, so these sign-ins run sign_in_memberships again.
        access = AccessService(pool, ws)
        assert await access.user_for_subject("test|joined") == joined
        later = await access.user_for_subject("test|later")
        cur = await conn.execute(
            "SELECT user_id::text, role FROM workspace_members WHERE workspace_id = %s "
            "AND user_id = ANY(%s::uuid[]) ORDER BY role DESC",
            (ws, [owner, joined, later]),
        )
        assert await cur.fetchall() == [(owner, "owner"), (joined, "member")]
    finally:
        await pool.close()


async def test_a_request_or_token_that_names_no_workspace_is_refused(database):
    unnamed = {"error": workspaces_module.UNNAMED}
    unbound = {"error": workspaces_module.UNBOUND_TOKEN}
    async with Client(database, SECRET, workspace=None, memory=True) as (api, _app):
        alice = user("test|alice", "Alice")
        assert (await api.get("/workspaces", headers=alice)).status_code == 200
        for path in ("/access", "/nodes", "/memory"):
            answer = await api.get(path, headers=alice)
            assert (answer.status_code, answer.json()) == (400, unnamed), path
            named = await api.get(path, headers={**alice, WS_HEADER: DEFAULT_WS})
            assert named.status_code == 200, (path, named.text)
        assert (await api.get(f"/nodes?workspace={DEFAULT_WS}", headers=alice)).status_code == 200
        # A token bound to the workspace names it on its own.
        bound = storage_token("test|alice", via="remote")
        assert (await api.get("/nodes", headers=bound)).status_code == 200
        # A storage or memory token without a `ws` claim is refused, whatever else names one.
        legacy = storage_token("test|alice", via="remote", ws=None)
        memory = {
            tokens.MEMORY_HEADER: tokens.sign(
                {
                    "sub": "test|alice",
                    "aud": tokens.MEMORY_AUDIENCE,
                    "via": "remote",
                    "thread": "t-1",
                    "node": None,
                    "exp": int(time.time()) + 600,
                },
                SECRET,
            )
        }
        for headers, path in ((legacy, "/nodes"), (memory, "/memory/agent")):
            for named in ({}, {WS_HEADER: DEFAULT_WS}):
                answer = await api.get(path, headers={**headers, **named})
                assert (answer.status_code, answer.json()) == (401, unbound), (path, named)
    # Without login too: the local user names a workspace like anyone.
    async with Client(database, None, workspace=None) as (api, _app):
        answer = await api.get("/nodes")
        assert (answer.status_code, answer.json()) == (400, unnamed)
        assert (await api.get("/nodes", headers={WS_HEADER: DEFAULT_WS})).status_code == 200


async def test_the_last_owner_stays(before):
    _, conn = before
    await _apply(conn, MEMBERSHIPS)
    ws = await _one(conn, "SELECT id FROM workspaces WHERE slug = 'default'")
    with pytest.raises(psycopg.errors.RaiseException, match="at least one owner"):
        await conn.execute(
            "UPDATE workspace_members SET role = 'member' WHERE workspace_id = %s", (ws,)
        )


async def test_a_new_workspace_never_bootstraps_and_signing_in_joins_nothing(database):
    async with Client(database, SECRET) as (api, _app):
        alice, bob = user("test|alice", "Alice"), user("test|bob", "Bob")
        assert (await api.get("/access", headers=alice)).json()["rootRole"] == "owner"
        lab = (await api.post("/workspaces", headers=alice, json={"name": "Lab"})).json()
        assert lab["slug"] == "lab" and lab["role"] == "owner"
        again = (await api.post("/workspaces", headers=alice, json={"name": "Lab"})).json()
        assert again["slug"] == "lab-2"
        assert (await api.get("/workspaces", headers=bob)).json()["workspaces"] == []
        for ws in (DEFAULT_WS, lab["id"]):
            assert (
                await api.get("/nodes", headers={**bob, "X-Knowledge-Workspace": ws})
            ).status_code == 404
        # The new workspace has its levels, and its creator Full access on its root.
        here = {**alice, "X-Knowledge-Workspace": lab["id"]}
        tree = (await api.get("/nodes", headers=here)).json()
        assert [t["name"] for t in tree["types"]] == ["tech", "module", "loop", "process"]
        assert tree["rootRole"] == "owner"
        bare = (
            await api.post("/workspaces", headers=alice, json={"name": "Bare", "levels": []})
        ).json()
        tree = (
            await api.get("/nodes", headers={**alice, "X-Knowledge-Workspace": bare["id"]})
        ).json()
        assert tree["types"] == []


async def test_a_new_workspace_can_ask_for_its_slug(database):
    async with Client(database, SECRET) as (api, _app):
        alice = user("test|alice", "Alice")
        await api.get("/access", headers=alice)
        made = await api.post(
            "/workspaces", headers=alice, json={"name": "Lab", "slug": "the-lab-2026"}
        )
        assert made.status_code == 201 and made.json()["slug"] == "the-lab-2026"
        # A slug asked for that is taken is refused, never numbered.
        taken = await api.post(
            "/workspaces", headers=alice, json={"name": "Lab", "slug": "default"}
        )
        assert taken.status_code == 409 and "address" in taken.json()["error"]
        for slug in ("Lab", "lab_1", "-lab", "lab-", "a--b", "", "x" * 49, 7):
            refused = await api.post(
                "/workspaces", headers=alice, json={"name": "Lab", "slug": slug}
            )
            assert refused.status_code == 400, slug
        mine = (await api.get("/workspaces", headers=alice)).json()["workspaces"]
        assert sorted(w["slug"] for w in mine) == ["default", "the-lab-2026"]


async def test_a_deployment_can_limit_who_creates_workspaces(database):
    # Any signed-in user may, without the setting.
    async with Client(database, SECRET) as (api, _app):
        bob = user("test|bob", "Bob")
        assert (await api.get("/workspaces", headers=bob)).json()["canCreate"] is True
    # With it, only the people it names, by login subject or email (case ignored).
    async with Client(database, SECRET, workspace_creators="test|alice, Carol@Example.com") as (
        api,
        _app,
    ):
        alice, bob = user("test|alice", "Alice"), user("test|bob", "Bob")
        carol = user("test|carol", "Carol")
        await api.get("/access", headers=alice)
        assert (await api.get("/workspaces", headers=alice)).json()["canCreate"] is True
        listed = (await api.get("/workspaces", headers=bob)).json()
        assert listed["canCreate"] is False and [w["slug"] for w in listed["workspaces"]] == [
            "default"
        ]
        refused = await api.post("/workspaces", headers=bob, json={"name": "Mine"})
        assert refused.status_code == 403 and "limited" in refused.json()["error"]
        assert (
            await api.post("/workspaces", headers=alice, json={"name": "Lab"})
        ).status_code == 201
        assert (
            await api.post("/workspaces", headers=carol, json={"name": "Fab"})
        ).status_code == 201


async def test_grants_and_groups_are_for_members(database):
    async with Client(database, SECRET) as (api, _app):
        alice, bob = user("test|alice", "Alice"), user("test|bob", "Bob")
        await api.get("/access", headers=alice)
        bob_id = await signed_in_id(api, alice, bob)
        lab = (await api.post("/workspaces", headers=alice, json={"name": "Lab"})).json()
        here = {**alice, "X-Knowledge-Workspace": lab["id"]}
        share = {"node": None, "principalType": "user", "principalId": bob_id, "role": "viewer"}
        refused = await api.post("/access/grants", headers=here, json=share)
        assert refused.status_code == 400 and "member" in refused.json()["error"]
        group = (
            await api.post("/access/groups", headers=here, json={"parentId": None, "name": "Team"})
        ).json()["id"]
        assert (
            await api.put(f"/access/groups/{group}/members/{bob_id}", headers=here)
        ).status_code == 400
        added = await api.post(
            f"/workspaces/{lab['id']}/members",
            headers=alice,
            json={"userId": bob_id, "role": "admin", "access": "none"},
        )
        assert added.status_code == 201
        grant = (await api.post("/access/grants", headers=here, json=share)).json()["id"]
        # An Admin manages groups and reads the audit log, like an Owner.
        as_admin = {**bob, "X-Knowledge-Workspace": lab["id"]}
        assert (
            await api.put(f"/access/groups/{group}/members/{bob_id}", headers=as_admin)
        ).status_code == 200
        entries = (await api.get("/access/audit", headers=as_admin)).json()["entries"]
        assert {"workspace.create", "member.add", "group.add_member"} <= {
            e["action"] for e in entries
        }

        # Without access to a target, an Admin sees its ids, not its name.
        assert (await api.delete(f"/access/grants/{grant}", headers=here)).status_code == 200
        node = (
            await api.post("/nodes", headers=here, json={"parentId": None, "name": "Secret"})
        ).json()["id"]
        entries = (await api.get("/access/audit", headers=as_admin)).json()["entries"]
        created = next(e for e in entries if e["action"] == "node.create")
        assert created["target"] == {"node": node, "parent": None, "redacted": True}
        # The same on a later page.
        await api.patch(f"/access/groups/{group}", headers=here, json={"name": "Team"})
        newer = (await api.get("/access/audit?limit=1", headers=as_admin)).json()
        assert newer["entries"][0]["action"] == "group.rename"
        later = f"/access/audit?limit=1&before={newer['next']}"
        assert (await api.get(later, headers=as_admin)).json()["entries"] == [created]
        # Another workspace's entry is no place to start from.
        assert (await api.get(later, headers=alice)).json() == {"entries": [], "next": None}
        own = (await api.get("/access/audit", headers=here)).json()["entries"]
        assert next(e for e in own if e["action"] == "node.create")["target"]["name"] == "Secret"
        renamed = next(e for e in entries if e["action"] == "group.create")
        assert renamed["target"]["name"] == "Team"


async def test_someone_removed_from_the_default_workspace_stays_out(database):
    async with Client(database, SECRET) as (api, _app):
        alice, bob = user("test|alice", "Alice"), user("test|bob", "Bob")
        [bob_id] = await join(api, alice, bob)
        default = (await api.get("/workspaces", headers=alice)).json()["workspaces"][0]
        assert default["slug"] == "default" and default["status"] == "active"
        removed = await api.delete(f"/workspaces/{default['id']}/members/{bob_id}", headers=alice)
        assert removed.status_code == 200
    # A new server, so bob's sign-in runs again (it is cached per process).
    async with Client(database, SECRET) as (api, _app):
        assert (await api.get("/workspaces", headers=bob)).json()["workspaces"] == []
        assert (await api.get("/nodes", headers=bob)).status_code == 404
        # Added again, the departure is gone: signing in keeps him a member.
        added = await api.post(
            f"/workspaces/{default['id']}/members",
            headers=alice,
            json={"userId": bob_id, "role": "member", "access": "none"},
        )
        assert added.status_code == 201
    async with Client(database, SECRET) as (api, _app):
        mine = (await api.get("/workspaces", headers=bob)).json()["workspaces"]
        assert [w["slug"] for w in mine] == ["default"]
        # Leaving works the same way.
        assert (
            await api.delete(f"/workspaces/{default['id']}/members/{bob_id}", headers=bob)
        ).status_code == 200
    async with Client(database, SECRET) as (api, _app):
        assert (await api.get("/workspaces", headers=bob)).json()["workspaces"] == []


async def test_the_local_user_doesnt_count_as_an_owner_for_someone_who_signs_in(database):
    # An authenticated deployment that once ran without login: the built-in
    # local user owns the default workspace too (023), but nobody signs in as it.
    async with await psycopg.AsyncConnection.connect(database, autocommit=True) as conn:
        local = str(await _one(conn, "SELECT id FROM users WHERE subject = 'local'"))
        await conn.execute(
            "INSERT INTO workspace_members (workspace_id, user_id, role) "
            "SELECT id, %s, 'owner' FROM workspaces WHERE slug = 'default' "
            "ON CONFLICT (workspace_id, user_id) DO UPDATE SET role = 'owner'",
            (local,),
        )
    async with Client(database, SECRET) as (api, _app):
        alice = user("test|alice", "Alice")
        alice_id = (await api.get("/access", headers=alice)).json()["me"]["id"]
        default = (await api.get("/workspaces", headers=alice)).json()["workspaces"][0]
        assert default["role"] == "owner"
        members = f"/workspaces/{default['id']}/members"
        left = await api.delete(f"{members}/{alice_id}", headers=alice)
        assert left.status_code == 409
        demoted = await api.patch(f"{members}/{alice_id}", headers=alice, json={"role": "admin"})
        assert demoted.status_code == 409
    # The trigger agrees, when the routes are bypassed; the local user itself may go.
    async with await psycopg.AsyncConnection.connect(database, autocommit=True) as conn:
        with pytest.raises(psycopg.errors.RaiseException, match="at least one owner"):
            await conn.execute(
                "DELETE FROM workspace_members WHERE workspace_id = %s AND user_id = %s",
                (default["id"], alice_id),
            )
        await conn.execute(
            "DELETE FROM workspace_members WHERE workspace_id = %s AND user_id = %s",
            (default["id"], local),
        )


async def test_signing_in_while_being_removed_doesnt_add_them_back(database):
    async with Client(database, SECRET) as (api, _app):
        alice, bob = user("test|alice", "Alice"), user("test|bob", "Bob")
        [bob_id] = await join(api, alice, bob)
        default = (await api.get("/workspaces", headers=alice)).json()["workspaces"][0]
    async with (
        await psycopg.AsyncConnection.connect(database) as removing,
        await psycopg.AsyncConnection.connect(database) as signing_in,
    ):
        # What remove_member does, held open at the point of committing.
        await removing.execute(
            "SELECT 1 FROM workspaces WHERE id = %s FOR UPDATE", (default["id"],)
        )
        await removing.execute(
            "DELETE FROM workspace_members WHERE workspace_id = %s AND user_id = %s",
            (default["id"], bob_id),
        )
        await removing.execute(
            "INSERT INTO workspace_departures (workspace_id, user_id) VALUES (%s, %s)",
            (default["id"], bob_id),
        )
        # Bob's sign-in on a server with a cold cache, while the removal is uncommitted.
        waiting = asyncio.create_task(
            signing_in.execute("SELECT sign_in_memberships(%s)", (bob_id,))
        )
        await asyncio.sleep(0.3)
        await removing.commit()
        await waiting
        await signing_in.commit()
        cur = await signing_in.execute(
            "SELECT count(*) FROM workspace_members WHERE workspace_id = %s AND user_id = %s",
            (default["id"], bob_id),
        )
        assert (await cur.fetchone())[0] == 0  # pyrefly: ignore[unsupported-operation]


async def test_two_owners_removing_each_other_at_once_keep_one(database):
    async with Client(database, SECRET) as (api, _app):
        alice, bob = user("test|alice", "Alice"), user("test|bob", "Bob")
        await api.get("/access", headers=alice)
        bob_id = await signed_in_id(api, alice, bob)
        alice_id = (await api.get("/access", headers=alice)).json()["me"]["id"]
        lab = (await api.post("/workspaces", headers=alice, json={"name": "Lab"})).json()
        await api.post(
            f"/workspaces/{lab['id']}/members",
            headers=alice,
            json={"userId": bob_id, "role": "member", "access": "none"},
        )
        await api.patch(
            f"/workspaces/{lab['id']}/members/{bob_id}", headers=alice, json={"role": "owner"}
        )
        answers = await asyncio.gather(
            api.delete(f"/workspaces/{lab['id']}/members/{bob_id}", headers=alice),
            api.delete(f"/workspaces/{lab['id']}/members/{alice_id}", headers=bob),
        )
        # The one who lost the race has been removed by then: the workspace isn't theirs to see.
        assert sorted(a.status_code for a in answers) == [200, 404]
        stays = alice if answers[0].status_code == 200 else bob
        members = (await api.get(f"/workspaces/{lab['id']}/members", headers=stays)).json()
        assert [m["role"] for m in members["members"]] == ["owner"]


async def test_the_trigger_keeps_an_owner_when_the_routes_are_bypassed(database):
    async with Client(database, SECRET) as (api, _app):
        alice, bob = user("test|alice", "Alice"), user("test|bob", "Bob")
        alice_id = (await api.get("/access", headers=alice)).json()["me"]["id"]
        bob_id = await signed_in_id(api, alice, bob)
        lab = (await api.post("/workspaces", headers=alice, json={"name": "Lab"})).json()
        await api.post(
            f"/workspaces/{lab['id']}/members",
            headers=alice,
            json={"userId": bob_id, "role": "member", "access": "none"},
        )
        await api.patch(
            f"/workspaces/{lab['id']}/members/{bob_id}", headers=alice, json={"role": "owner"}
        )
    demote = "UPDATE workspace_members SET role = 'member' WHERE workspace_id = %s AND user_id = %s"
    async with (
        await psycopg.AsyncConnection.connect(database) as first,
        await psycopg.AsyncConnection.connect(database) as second,
    ):
        await first.execute(demote, (lab["id"], alice_id))
        # The second waits on the workspace lock the first holds, then sees its change.
        waiting = asyncio.create_task(second.execute(demote, (lab["id"], bob_id)))
        await asyncio.sleep(0.3)
        assert not waiting.done()
        await first.commit()
        with pytest.raises(psycopg.errors.RaiseException, match="at least one owner"):
            await waiting
        await second.rollback()
        cur = await first.execute(
            "SELECT count(*) FROM workspace_members WHERE workspace_id = %s AND role = 'owner'",
            (lab["id"],),
        )
        assert (await cur.fetchone())[0] == 1  # pyrefly: ignore[unsupported-operation]


async def test_two_owners_demoting_each_other_at_once_keep_one(database):
    async with Client(database, SECRET) as (api, _app):
        alice, bob = user("test|alice", "Alice"), user("test|bob", "Bob")
        alice_id = (await api.get("/access", headers=alice)).json()["me"]["id"]
        bob_id = await signed_in_id(api, alice, bob)
        lab = (await api.post("/workspaces", headers=alice, json={"name": "Lab"})).json()
        await api.post(
            f"/workspaces/{lab['id']}/members",
            headers=alice,
            json={"userId": bob_id, "role": "member", "access": "none"},
        )
        await api.patch(
            f"/workspaces/{lab['id']}/members/{bob_id}", headers=alice, json={"role": "owner"}
        )
        answers = await asyncio.gather(
            api.patch(
                f"/workspaces/{lab['id']}/members/{bob_id}", headers=alice, json={"role": "admin"}
            ),
            api.patch(
                f"/workspaces/{lab['id']}/members/{alice_id}", headers=bob, json={"role": "admin"}
            ),
        )
        # The one who lost the race is a Member by then, and Members change no roles.
        assert sorted(a.status_code for a in answers) == [200, 403]
        members = (await api.get(f"/workspaces/{lab['id']}/members", headers=alice)).json()
        assert sorted(m["role"] for m in members["members"]) == ["admin", "owner"]


async def _lab_with_a_privileged_group(api, alice, bob):
    """alice's workspace with bob a Member without access, and a group with Full access on its root."""
    alice_id = (await api.get("/access", headers=alice)).json()["me"]["id"]
    bob_id = await signed_in_id(api, alice, bob)
    lab = (await api.post("/workspaces", headers=alice, json={"name": "Lab"})).json()["id"]
    in_lab = {**alice, "X-Knowledge-Workspace": lab}
    await api.post(
        f"/workspaces/{lab}/members",
        headers=alice,
        json={"userId": bob_id, "role": "member", "access": "none"},
    )
    group = (
        await api.post("/access/groups", headers=in_lab, json={"parentId": None, "name": "Admins"})
    ).json()["id"]
    granted = await api.post(
        "/access/grants",
        headers=in_lab,
        json={"node": None, "principalType": "group", "principalId": group, "role": "owner"},
    )
    assert granted.status_code == 200
    return lab, alice_id, bob_id, group


def _write(access: AccessService, kind: str, group: str, bob_id: str, alice_id: str, in_tx):
    """What a member-only permission write does: add bob to the group, or grant him a role."""
    if kind == "group":
        return access.set_member(group, bob_id, True, in_tx)
    return access.set_grant(None, "user", bob_id, "owner", alice_id, in_tx)


async def _no_access_once_added_back(api, alice, bob, lab: str, bob_id: str) -> None:
    added = await api.post(
        f"/workspaces/{lab}/members",
        headers=alice,
        json={"userId": bob_id, "role": "member", "access": "none"},
    )
    assert added.status_code == 201
    me = (await api.get("/access", headers={**bob, "X-Knowledge-Workspace": lab})).json()
    assert me["rootRole"] is None, "nothing written during the removal comes back"


@pytest.mark.parametrize("kind", ["group", "grant"])
async def test_a_removal_waits_for_a_permission_write_and_takes_it_too(database, kind):
    async with Client(database, SECRET) as (api, app):
        alice, bob = user("test|alice", "Alice"), user("test|bob", "Bob")
        lab, alice_id, bob_id, group = await _lab_with_a_privileged_group(api, alice, bob)
        access = app.state.storage.access.in_workspace(lab)
        paused, release = asyncio.Event(), asyncio.Event()

        async def hold(_conn) -> None:
            paused.set()
            await release.wait()

        # The write has checked bob is a member and written, but not committed.
        writing = asyncio.create_task(_write(access, kind, group, bob_id, alice_id, hold))
        await paused.wait()
        removing = asyncio.create_task(
            app.state.workspaces.remove_member(lab, alice_id, "owner", bob_id)
        )
        await asyncio.sleep(0.3)
        assert not removing.done(), "the removal waits for the write"
        release.set()
        await writing
        removed = await removing
        assert removed["groups" if kind == "group" else "grants"] == 1
        await _no_access_once_added_back(api, alice, bob, lab, bob_id)


@pytest.mark.parametrize("kind", ["group", "grant"])
async def test_a_permission_write_after_a_removal_finds_no_member(database, kind, monkeypatch):
    async with Client(database, SECRET) as (api, app):
        alice, bob = user("test|alice", "Alice"), user("test|bob", "Bob")
        lab, alice_id, bob_id, group = await _lab_with_a_privileged_group(api, alice, bob)
        access = app.state.storage.access.in_workspace(lab)
        paused, release = asyncio.Event(), asyncio.Event()
        audit = workspaces_module._audit

        async def held_audit(*args, **kwargs):
            paused.set()
            await release.wait()
            return await audit(*args, **kwargs)

        # The removal has locked bob's membership and deleted what he holds, but not committed.
        monkeypatch.setattr(workspaces_module, "_audit", held_audit)
        removing = asyncio.create_task(
            app.state.workspaces.remove_member(lab, alice_id, "owner", bob_id)
        )
        await paused.wait()

        async def nothing(_conn) -> None:
            return None

        writing = asyncio.create_task(_write(access, kind, group, bob_id, alice_id, nothing))
        await asyncio.sleep(0.3)
        assert not writing.done(), "the write waits for the removal"
        release.set()
        await removing
        with pytest.raises(AccessError, match="aren't a member"):
            await writing
        monkeypatch.setattr(workspaces_module, "_audit", audit)
        await _no_access_once_added_back(api, alice, bob, lab, bob_id)


async def _lab_with_an_experiment(database, api, alice, bob):
    """alice's workspace with bob a Member who can view its root, and alice's Experiment there."""
    alice_id = (await api.get("/access", headers=alice)).json()["me"]["id"]
    bob_id = await signed_in_id(api, alice, bob)
    lab = (await api.post("/workspaces", headers=alice, json={"name": "Lab"})).json()["id"]
    in_lab = {**alice, "X-Knowledge-Workspace": lab}
    await api.post(
        f"/workspaces/{lab}/members",
        headers=alice,
        json={"userId": bob_id, "role": "member", "access": "viewer"},
    )
    # An experiment in it, inserted directly.
    async with await psycopg.AsyncConnection.connect(database, autocommit=True) as conn:
        cur = await conn.execute(
            "INSERT INTO experiments (workspace_id, node_id, author_id, maintainer_id, title) "
            "VALUES (%s, NULL, %s, %s, 'Try it') RETURNING id::text",
            (lab, alice_id, alice_id),
        )
        row = await cur.fetchone()
    assert row
    return lab, in_lab, alice_id, bob_id, row[0]


def _as_owner(app, lab: str, alice_id: str) -> session_module.Session:
    """alice's storage session in her workspace (the experiment routes need file storage here)."""
    here = app.state.storage.in_workspace(lab)
    return session_module.Session(here, here.access, Principal(alice_id), "owner")


async def _no_place_once_added_back(
    app, api, alice, lab: str, alice_id: str, bob_id: str, exp: str
) -> None:
    added = await api.post(
        f"/workspaces/{lab}/members",
        headers=alice,
        json={"userId": bob_id, "role": "member", "access": "viewer"},
    )
    assert added.status_code == 201
    experiment = await _as_owner(app, lab, alice_id).experiment(exp)
    assert bob_id not in [c["id"] for c in experiment["collaborators"]]


async def test_a_removal_waits_for_a_collaborator_write_and_takes_it_too(database, monkeypatch):
    async with Client(database, SECRET) as (api, app):
        alice, bob = user("test|alice", "Alice"), user("test|bob", "Bob")
        lab, in_lab, alice_id, bob_id, exp = await _lab_with_an_experiment(
            database, api, alice, bob
        )
        paused, release = asyncio.Event(), asyncio.Event()
        audit = session_module.Session._audit

        def held_audit(self, action, target):
            record = audit(self, action, target)

            async def held(conn):
                paused.set()
                await release.wait()
                await record(conn)

            return held

        # The add has locked bob's membership and written, but not committed.
        monkeypatch.setattr(session_module.Session, "_audit", held_audit)
        adding = asyncio.create_task(
            _as_owner(app, lab, alice_id).set_collaborator(exp, bob_id, True)
        )
        await paused.wait()
        removing = asyncio.create_task(
            app.state.workspaces.remove_member(lab, alice_id, "owner", bob_id)
        )
        await asyncio.sleep(0.3)
        assert not removing.done(), "the removal waits for the write"
        release.set()
        assert await adding
        removed = await removing
        assert removed["collaborations"] == 1
        monkeypatch.setattr(session_module.Session, "_audit", audit)
        await _no_place_once_added_back(app, api, alice, lab, alice_id, bob_id, exp)


async def test_a_collaborator_write_after_a_removal_finds_no_member(database, monkeypatch):
    async with Client(database, SECRET) as (api, app):
        alice, bob = user("test|alice", "Alice"), user("test|bob", "Bob")
        lab, in_lab, alice_id, bob_id, exp = await _lab_with_an_experiment(
            database, api, alice, bob
        )
        paused, release = asyncio.Event(), asyncio.Event()
        audit = workspaces_module._audit

        async def held_audit(*args, **kwargs):
            paused.set()
            await release.wait()
            return await audit(*args, **kwargs)

        # The removal has locked bob's membership and deleted what he holds, but not committed.
        monkeypatch.setattr(workspaces_module, "_audit", held_audit)
        removing = asyncio.create_task(
            app.state.workspaces.remove_member(lab, alice_id, "owner", bob_id)
        )
        await paused.wait()
        adding = asyncio.create_task(
            _as_owner(app, lab, alice_id).set_collaborator(exp, bob_id, True)
        )
        await asyncio.sleep(0.3)
        assert not adding.done(), "the write waits for the removal"
        release.set()
        await removing
        with pytest.raises(ExperimentError, match="aren't a member"):
            await adding
        monkeypatch.setattr(workspaces_module, "_audit", audit)
        await _no_place_once_added_back(app, api, alice, lab, alice_id, bob_id, exp)


async def test_a_role_the_caller_no_longer_holds_changes_nothing(database):
    """
    The route reads the caller's role before the workspace is locked.
    A change that then gets the lock must go by the role the caller holds now,
    not the one they held when they asked.
    """
    from api.workspaces import WorkspaceError

    async with Client(database, SECRET) as (api, app):
        alice, bob = user("test|alice", "Alice"), user("test|bob", "Bob")
        lab, alice_id, bob_id, _group = await _lab_with_a_privileged_group(api, alice, bob)
        workspaces = app.state.workspaces

        async def role_of(user_id: str) -> str:
            members = (await api.get(f"/workspaces/{lab}/members", headers=alice)).json()["members"]
            return next(m["role"] for m in members if m["id"] == user_id)

        assert await role_of(bob_id) == "member"
        # Bob "was an Owner" when the request was routed; under the lock he is a Member.
        with pytest.raises(WorkspaceError) as refused:
            await workspaces.change_role(lab, bob_id, "owner", alice_id, "member")
        assert refused.value.status == 403
        with pytest.raises(WorkspaceError) as refused:
            await workspaces.remove_member(lab, bob_id, "owner", alice_id)
        assert refused.value.status == 403
        assert await role_of(alice_id) == "owner"

        # Someone who is no longer in the workspace at all changes nothing either.
        stranger = "00000000-0000-4000-8000-000000000000"
        with pytest.raises(WorkspaceError) as refused:
            await workspaces.change_role(lab, stranger, "owner", bob_id, "admin")
        assert refused.value.status == 404
        assert await role_of(bob_id) == "member"

        # What the caller may do now still works, whatever stale role came with the call.
        assert await workspaces.change_role(lab, alice_id, "member", bob_id, "admin") == "admin"
