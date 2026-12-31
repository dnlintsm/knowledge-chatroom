"""/access and /nodes served by api-py, against a real, migrated Postgres.

Set TEST_DATABASE_URL to a Postgres this test may create databases on; each
test module run gets a new database with the migrations applied. The
conformance suite (pnpm test:conformance) checks the same routes against the
spec.
"""

from __future__ import annotations

import asyncio
import json
import uuid

import psycopg
import pytest
from psycopg import conninfo
from support import ALICE, BOB, SECRET, URL, Client, join, storage_token

from api import tokens
from api.storage import EVENTS_CHANNEL

pytestmark = [pytest.mark.anyio, pytest.mark.skipif(not URL, reason="TEST_DATABASE_URL is not set")]


async def test_without_login_everything_is_the_local_user(database):
    async with Client(database, None) as (api, _):
        me = (await api.get("/access")).json()
        assert me["rootRole"] == "owner"
        assert me["me"]["subject"] == "local"
        tree = (await api.get("/nodes")).json()
        assert tree["rootRole"] == "owner"
        assert [t["name"] for t in tree["types"]] == ["tech", "module", "loop", "process"]
        assert tree["nodes"] == []


async def test_sign_in_first_owner_and_refusals(api):
    assert (await api.get("/nodes")).status_code == 401
    assert (await api.get("/nodes")).json() == {"error": "Sign in to use the workspace"}
    # The first person to sign in owns the workspace; the next joins nothing.
    assert (await api.get("/access", headers=ALICE)).json()["rootRole"] == "owner"
    assert (await api.get("/access", headers=BOB)).json() == {"error": "Workspace not found"}
    people = (await api.get("/access/people", headers=ALICE)).json()["people"]
    assert [p["name"] for p in people] == ["Alice"]
    # Added by an Owner, as a Member with no access, he has none.
    await join(api, ALICE, BOB)
    bob = (await api.get("/access", headers=BOB)).json()
    assert bob["rootRole"] is None and bob["me"]["name"] == "Bob"
    assert (await api.get("/access/people", headers=BOB)).status_code == 403
    refused = await api.post("/nodes", headers=BOB, json={"parentId": None, "name": "Etch"})
    assert (refused.status_code, refused.json()) == (
        403,
        {"error": "You have no access to this workspace"},
    )
    people = (await api.get("/access/people", headers=ALICE)).json()["people"]
    assert [(p["name"], p["role"], p["effectiveRole"]) for p in people] == [
        ("Alice", "owner", "owner"),
        ("Bob", None, None),
    ]
    assert people[0]["createdAt"].endswith("Z") and len(people[0]["createdAt"]) == 24


async def test_knowledge_tree_and_sharing(api, database):
    async with await psycopg.AsyncConnection.connect(database, autocommit=True) as listener:
        await listener.execute(f"LISTEN {EVENTS_CHANNEL}")
        await api.get("/access", headers=ALICE)
        tech = await api.post(
            "/nodes", headers=ALICE, json={"parentId": None, "name": "  Etch   tech "}
        )
        assert tech.status_code == 201
        tech = tech.json()
        assert (tech["name"], tech["type"], tech["depth"], tech["fileCount"], tech["parentId"]) == (
            "Etch tech",
            "tech",
            1,
            0,
            None,
        )
        heard = await asyncio.wait_for(anext(listener.notifies()), timeout=5)
        event = json.loads(heard.payload)
        assert event == {
            "op": "node",
            "change": "create",
            "id": tech["id"],
            "workspaceId": event["workspaceId"],
        }

    mod = (
        await api.post("/nodes", headers=ALICE, json={"parentId": tech["id"], "name": "Module 3"})
    ).json()
    assert mod["type"] == "module"
    duplicate = await api.post(
        "/nodes", headers=ALICE, json={"parentId": tech["id"], "name": "module 3"}
    )
    assert (duplicate.status_code, duplicate.json()) == (
        400,
        {"error": "A node with that name already exists here"},
    )
    assert (await api.post("/nodes", headers=ALICE, json={"name": 1})).status_code == 400
    assert (
        await api.post("/nodes", headers=ALICE, json={"parentId": 5, "name": "x"})
    ).status_code == 400

    got = (await api.get(f"/nodes/{mod['id']}", headers=ALICE)).json()
    assert [n["name"] for n in got["lineage"]] == ["Etch tech", "Module 3"] and got["node"][
        "id"
    ] == mod["id"]
    renamed = await api.patch(f"/nodes/{mod['id']}", headers=ALICE, json={"name": "Module X"})
    assert renamed.json()["name"] == "Module X"

    # Bob sees nothing until Alice shares, and then only what she shared, as a viewer.
    [bob_id] = await join(api, ALICE, BOB)
    assert (await api.get(f"/nodes/{mod['id']}", headers=BOB)).status_code == 404
    assert (await api.get("/nodes", headers=BOB)).json()["nodes"] == []
    grant = await api.post(
        "/access/grants",
        headers=ALICE,
        json={"node": tech["id"], "principalType": "user", "principalId": bob_id, "role": "viewer"},
    )
    assert grant.status_code == 200
    seen = (await api.get("/nodes", headers=BOB)).json()["nodes"]
    assert [(n["name"], n["role"]) for n in seen] == [
        ("Etch tech", "viewer"),
        ("Module X", "viewer"),
    ]
    no = await api.patch(f"/nodes/{mod['id']}", headers=BOB, json={"name": "Mine"})
    assert (no.status_code, no.json()) == (
        403,
        {"error": "You can only view here; this needs editor access"},
    )
    grants = (await api.get(f"/access/grants?node={tech['id']}", headers=ALICE)).json()["grants"]
    assert [(g["principalId"], g["role"]) for g in grants if g["principalType"] == "user"][-1] == (
        bob_id,
        "viewer",
    )
    assert (await api.get(f"/access/grants?node={tech['id']}", headers=BOB)).status_code == 403

    assert (await api.delete(f"/access/grants/{grant.json()['id']}", headers=ALICE)).json() == {
        "ok": True
    }
    assert (await api.get("/nodes", headers=BOB)).json()["nodes"] == []

    assert (await api.delete(f"/nodes/{tech['id']}", headers=ALICE)).json() == {
        "deleted": tech["id"]
    }
    assert (await api.get(f"/nodes/{mod['id']}", headers=ALICE)).status_code == 404
    assert (await api.delete(f"/nodes/{tech['id']}", headers=ALICE)).status_code == 404

    actions = [
        e["action"]
        for e in (await api.get("/access/audit?limit=20", headers=ALICE)).json()["entries"]
    ]
    assert actions[:7] == [
        "node.delete",
        "grant.revoke",
        "grant.set",
        "member.add",
        "node.rename",
        "node.create",
        "node.create",
    ]
    only = (await api.get("/access/audit?kind=grant&limit=x", headers=ALICE)).json()["entries"]
    assert {e["action"] for e in only} == {"grant.set", "grant.revoke"}


async def test_activity_pages_while_entries_arrive(api):
    alice = (await api.get("/access", headers=ALICE)).json()["me"]["id"]
    await join(api, ALICE, BOB)
    bob = (await api.get("/access", headers=BOB)).json()["me"]["id"]
    for i in range(7):
        await api.post("/access/groups", headers=ALICE, json={"parentId": None, "name": f"G{i}"})
    listed = (await api.get("/access/audit?limit=1000", headers=ALICE)).json()
    assert listed["next"] is None
    whole = [e["id"] for e in listed["entries"]]

    # A new entry before each page: every earlier entry shows once, in order.
    read, before = [], ""
    for i in range(50):
        page = (await api.get(f"/access/audit?limit=2{before}", headers=ALICE)).json()
        assert len(page["entries"]) <= 2
        read += [e["id"] for e in page["entries"]]
        if page["next"] is None:
            break
        before = f"&before={page['next']}"
        await api.post("/access/groups", headers=ALICE, json={"parentId": None, "name": f"New {i}"})
    assert read == whole

    # A filter holds on every page.
    page = (await api.get("/access/audit?kind=member&kind=group&limit=3", headers=ALICE)).json()
    rest = await api.get(
        f"/access/audit?kind=member&kind=group&limit=1000&before={page['next']}", headers=ALICE
    )
    seen = page["entries"] + rest.json()["entries"]
    assert {e["action"] for e in seen} == {"group.create", "member.add"}
    assert len({e["id"] for e in seen}) == len(seen)

    # Who did it, not whom it was done to.
    by_alice = (await api.get(f"/access/audit?actor={alice}", headers=ALICE)).json()["entries"]
    assert {e["actorId"] for e in by_alice} == {alice}
    by_bob = (await api.get(f"/access/audit?actor={bob}", headers=ALICE)).json()
    assert by_bob == {"entries": [], "next": None}

    for wrong in ("before=x", "before=-1", "before=", f"before={'9' * 30}", "actor=x", "actor="):
        assert (await api.get(f"/access/audit?{wrong}", headers=ALICE)).status_code == 400, wrong
    assert (await api.get("/access/audit?limit=2", headers=BOB)).status_code == 403


async def test_activity_pages_keep_entries_made_at_the_same_moment(api, database):
    ws = (await api.get("/workspaces", headers=ALICE)).json()["workspaces"][0]["id"]
    # One transaction's entries share a time; an entry can also be older than one numbered before it.
    async with await psycopg.AsyncConnection.connect(database) as conn:
        for minutes in (0, 0, 0, 0, 0, 5):
            await conn.execute(
                "INSERT INTO audit_log (workspace_id, actor_type, action, at)"
                " VALUES (%s, 'user', 'paging.test', now() - make_interval(mins => %s))",
                (ws, minutes),
            )
    whole = (await api.get("/access/audit?kind=paging", headers=ALICE)).json()["entries"]
    read, before = [], ""
    while True:
        page = (await api.get(f"/access/audit?kind=paging&limit=2{before}", headers=ALICE)).json()
        read += page["entries"]
        if page["next"] is None:
            break
        before = f"&before={page['next']}"
    assert len(whole) == 6
    assert read == whole


async def test_paths_methods_and_bodies(api):
    await api.get("/access", headers=ALICE)
    # A %2F is part of the id, not a separator, as the TypeScript server reads it.
    assert (await api.get("/nodes/a%2Fb", headers=ALICE)).json() == {"error": "Node not found"}
    assert (await api.put("/nodes", headers=ALICE)).status_code == 405
    assert (await api.post("/access", headers=ALICE)).status_code == 405
    assert (await api.get("/access/nope", headers=ALICE)).json() == {"error": "Not found"}
    assert (await api.post("/nodes", headers=ALICE, content=b"[1]")).status_code == 400
    big = json.dumps({"parentId": None, "name": "x" * (64 * 1024)})
    assert (await api.post("/nodes", headers=ALICE, content=big)).status_code == 400


async def test_groups_and_the_last_owner(api):
    alice = (await api.get("/access", headers=ALICE)).json()["me"]["id"]
    [bob] = await join(api, ALICE, BOB)
    made = await api.post(
        "/access/groups", headers=ALICE, json={"parentId": None, "name": "Etch team"}
    )
    assert made.status_code == 201
    group = made.json()["id"]
    again = await api.post(
        "/access/groups", headers=ALICE, json={"parentId": None, "name": "etch TEAM"}
    )
    assert again.json() == {"error": "That name is already taken here"}
    assert (
        await api.post("/access/groups", headers=BOB, json={"parentId": None, "name": "Nope"})
    ).status_code == 403
    assert (await api.put(f"/access/groups/{group}/members/{bob}", headers=ALICE)).json() == {
        "ok": True
    }
    groups = (await api.get("/access/groups", headers=BOB)).json()["groups"]
    assert groups == [{"id": group, "parentId": None, "name": "Etch team", "memberIds": [bob]}]
    assert (
        await api.patch(f"/access/groups/{group}", headers=ALICE, json={"name": "Etch"})
    ).json() == {"ok": True}
    assert (await api.delete(f"/access/groups/{group}/members/{bob}", headers=ALICE)).json() == {
        "ok": True
    }
    assert (await api.delete(f"/access/groups/{group}", headers=ALICE)).json() == {"ok": True}
    assert (await api.delete(f"/access/groups/{group}", headers=ALICE)).status_code == 404

    # The workspace keeps a signed-in owner.
    root = (await api.get("/access/grants", headers=ALICE)).json()["grants"]
    mine = next(g for g in root if g["principalId"] == alice)
    last = await api.delete(f"/access/grants/{mine['id']}", headers=ALICE)
    assert last.json() == {
        "error": "The workspace needs at least one owner; make someone else owner first"
    }
    to_bob = {"node": None, "principalType": "user", "principalId": bob, "role": "owner"}
    assert (await api.post("/access/grants", headers=ALICE, json=to_bob)).status_code == 200
    assert (await api.delete(f"/access/grants/{mine['id']}", headers=ALICE)).json() == {"ok": True}
    assert (await api.get("/access", headers=ALICE)).json()["rootRole"] is None


async def test_storage_tokens_act_as_claude_for_the_user(api):
    await api.get("/access", headers=ALICE)
    claude = storage_token("kc|alice")
    assert (await api.get("/access", headers=claude)).json()["rootRole"] == "owner"
    assert (await api.get("/access/users", headers=claude)).json() == {
        "error": "Claude doesn't manage access"
    }
    made = await api.post("/nodes", headers=claude, json={"parentId": None, "name": "From Claude"})
    assert made.status_code == 201
    refused = await api.patch(f"/nodes/{made.json()['id']}", headers=claude, json={"name": "x"})
    assert (refused.status_code, refused.json()) == (
        403,
        {"error": "Claude doesn't rename or delete nodes"},
    )
    assert (
        await api.post("/access/groups", headers=claude, json={"parentId": None, "name": "x"})
    ).status_code == 403
    entry = (await api.get("/access/audit?limit=1", headers=ALICE)).json()["entries"][0]
    assert (entry["action"], entry["actorType"], entry["target"]["via"]) == (
        "node.create",
        "agent",
        "mcp:lab",
    )
    # A storage token must name who it is for, and a user token is no storage token.
    assert (await api.get("/nodes", headers=storage_token("kc|alice", via=None))).status_code == 401
    assert (
        await api.get("/nodes", headers={tokens.STORAGE_HEADER: ALICE[tokens.IDENTITY_HEADER]})
    ).status_code == 401
    # An encoded prefix is no way around those limits: the prefix is read as
    # sent, so another spelling of it is not served at all.
    for path in ("/%61ccess/users", "/access%2Fusers", "/%6Eodes/x"):
        answer = await api.get(path, headers=claude)
        assert (answer.status_code, answer.json()) == (404, {"error": "Not found"}), path


async def test_storage_is_unavailable_until_the_database_is_migrated():
    name = f"api_py_routes_{uuid.uuid4().hex[:12]}"
    async with await psycopg.AsyncConnection.connect(URL, autocommit=True) as admin:
        await admin.execute(f'CREATE DATABASE "{name}"')
        url = conninfo.make_conninfo(URL, dbname=name)
        try:
            # MIGRATIONS=off: another process applies them, and until then storage isn't ready.
            async with Client(url, SECRET, migrations=False) as (api, _):
                waiting = await api.get("/nodes")
                assert (waiting.status_code, waiting.json()) == (
                    503,
                    {"error": "Storage is not ready"},
                )
            # Otherwise the first request finds them applied by this server.
            async with Client(url, SECRET) as (api, _):
                assert (await api.get("/nodes")).json() == {"error": "Sign in to use the workspace"}
        finally:
            await admin.execute(f'DROP DATABASE "{name}" WITH (FORCE)')


@pytest.mark.parametrize("row_security", [True, False])
async def test_whoever_adds_a_node_owns_it(database, row_security):
    """By the trigger as the restricted role, or by own_new_node() without row security."""
    async with Client(database, SECRET) as (api, app):
        [bob] = await join(api, ALICE, BOB)
        assert await app.state.storage_ready()
        app.state.storage.row_security = row_security
        root = {"node": None, "principalType": "user", "principalId": bob, "role": "editor"}
        assert (await api.post("/access/grants", headers=ALICE, json=root)).status_code == 200
        made = (
            await api.post(
                "/nodes", headers=BOB, json={"parentId": None, "name": f"Bob's {row_security}"}
            )
        ).json()
        assert made["id"]
        # Bob may delete his own node (owner), though he only edits the workspace.
        assert (await api.delete(f"/nodes/{made['id']}", headers=BOB)).json() == {
            "deleted": made["id"]
        }


async def test_json_bodies_are_bounded_and_big_ones_parsed_off_the_loop(api, monkeypatch):
    """No route reads a body without a limit, and megabytes of JSON don't stall the server."""
    import threading

    from api import request_body

    # /workspaces and /platform read their bodies with the 64 KiB reader the other routers use.
    big = json.dumps({"name": "Lab", "pad": "x" * 70_000})
    for path in ("/workspaces", "/platform/workspaces/00000000-0000-4000-8000-000000000000/owners"):
        answer = await api.post(
            path, headers={**ALICE, "content-type": "application/json"}, content=big
        )
        assert answer.status_code in (400, 403), (path, answer.text)
    made = await api.post("/workspaces", headers=ALICE, json={"name": "Lab"})
    assert made.status_code == 201, made.text

    # A small body is parsed where it is read; a large one in a worker thread.
    seen: list[str] = []
    parse = request_body.parse_json

    def spy(text: str):
        seen.append(threading.current_thread().name)
        return parse(text)

    monkeypatch.setattr(request_body, "parse_json", spy)
    assert await request_body.parse_body(b'{"a": 1}') == {"a": 1}
    large = json.dumps({"events": ["x" * 1000] * 400}).encode()
    assert len(large) > request_body.PARSE_INLINE_BYTES
    assert (await request_body.parse_body(large))["events"][0] == "x" * 1000
    assert seen[0] == threading.current_thread().name and seen[1] != seen[0]


async def test_a_malformed_escape_or_id_is_a_bad_request_not_a_server_error(api):
    """An id that isn't one must not reach the database or a traceback."""
    from api import identity, memory, shared_memory

    await api.get("/access", headers=ALICE)
    # Bytes that aren't UTF-8, where a handler decodes an id out of the path
    # (test_experiments.py has /experiments, which needs the blob store).
    bad = "%E0%A4%A"
    for path in (
        f"/nodes/{bad}",
        f"/access/grants/{bad}",
    ):
        for method in ("GET", "PATCH", "DELETE"):
            answer = await api.request(method, path, headers=ALICE, json={})
            assert answer.status_code in (400, 404, 405), (method, path, answer.status_code)
    # Thirty-six dashes used to pass as an id and fail in Postgres.
    dashes = "-" * 36
    real = "11111111-2222-4333-8444-555555555555"
    for pattern in (identity._UUID, memory._ID, shared_memory._UUID):
        assert not pattern.fullmatch(dashes) and pattern.fullmatch(real)
    assert not shared_memory.is_uuid("1111111122224333-8444-555555555555----")
