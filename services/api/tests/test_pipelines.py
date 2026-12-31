"""Pipelines (docs/specs/pipeline-identities.md): keys that act for their owner, narrowed.

Needs TEST_DATABASE_URL and S3_ENDPOINT, as test_files.py.
"""

from __future__ import annotations

import asyncio
import dataclasses
import hashlib
import uuid

import httpx
import psycopg
import pytest
from support import ALICE, BOB, DEFAULT_WS, WS_HEADER, Client, join, storage_token, user
from test_experiment_restore import user_id
from test_files import S3_ENDPOINT, SECRET, URL, s3
from test_proposals import meta, upload
from test_restricted_nodes import grant, make_node

pytestmark = [pytest.mark.anyio]
CAROL = user("kc|carol", "Carol")
needs_services = pytest.mark.skipif(
    not URL or not S3_ENDPOINT, reason="TEST_DATABASE_URL and S3_ENDPOINT are not set"
)


@pytest.fixture
async def api_and_app(database):
    async with Client(database, SECRET, s3=s3(), pipelines=True) as (client, app):
        await join(client, ALICE, BOB, CAROL)
        yield client, app


@pytest.fixture
def api(api_and_app):
    return api_and_app[0]


def key(secret: str, ws: str = DEFAULT_WS) -> dict[str, str]:
    """
    A pipeline's key as the web app forwards it, naming the key's workspace
    `ws`: the test client names the default one on every request, and a header
    that disagrees with the key is refused.
    """
    return {"X-Knowledge-Pipeline": secret, WS_HEADER: ws}


async def make(api, headers=ALICE, **body) -> dict:
    made = await api.post(
        "/pipelines",
        headers=headers,
        json={"name": "Nightly import", "places": None, "operations": ["read"], **body},
    )
    assert made.status_code == 201, made.text
    return made.json()


async def files_in(api, node: str | None, headers) -> int:
    where = f"?node={node}" if node else ""
    return (await api.get(f"/files{where}", headers=headers)).status_code


@needs_services
async def test_a_key_is_shown_once_and_only_its_hash_is_kept(api, database):
    made = await make(api)
    secret = made["key"]["secret"]
    assert secret.startswith("kcp_") and len(secret) == 47
    assert made["key"]["hint"] == secret[-4:]
    pipeline = made["pipeline"]
    assert (pipeline["status"], pipeline["operations"], pipeline["places"]) == (
        "active",
        ["read"],
        None,
    )
    listed = (await api.get("/pipelines", headers=ALICE)).json()["pipelines"]
    assert [p["id"] for p in listed] == [pipeline["id"]]
    assert "secret" not in listed[0]["keys"][0]
    async with await psycopg.AsyncConnection.connect(database) as raw:
        cur = await raw.execute("SELECT sha256, hint FROM pipeline_keys")
        stored, hint = await cur.fetchone()
    assert bytes(stored) == hashlib.sha256(secret.encode()).digest() and hint == secret[-4:]
    # Its key reads as its owner, and its reads are credited to the pipeline.
    assert await files_in(api, None, key(secret)) == 200


@needs_services
async def test_who_sees_and_changes_pipelines(api):
    mine = await make(api, headers=BOB, name="Bob's")
    await make(api, name="Alice's")
    # A Member sees their own; Owners and Admins see them all, never a key.
    assert [p["name"] for p in (await api.get("/pipelines", headers=BOB)).json()["pipelines"]] == [
        "Bob's"
    ]
    assert (await api.get("/pipelines?all", headers=BOB)).status_code == 403
    every = (await api.get("/pipelines?all", headers=ALICE)).json()["pipelines"]
    assert sorted(p["name"] for p in every) == ["Alice's", "Bob's"]
    assert all("secret" not in k for p in every for k in p["keys"])
    bobs = mine["pipeline"]["id"]
    # Only its owner changes it; an Owner can revoke it or hand it over.
    assert (
        await api.patch(f"/pipelines/{bobs}", headers=ALICE, json={"name": "Mine now"})
    ).status_code == 403
    assert (
        await api.patch(f"/pipelines/{bobs}", headers=CAROL, json={"name": "x"})
    ).status_code == 404
    renamed = await api.patch(f"/pipelines/{bobs}", headers=BOB, json={"name": "Nightly"})
    assert renamed.status_code == 200 and renamed.json()["name"] == "Nightly"
    # Claude can't make, see or revoke pipelines; a key can't either.
    assert (await api.get("/pipelines", headers=storage_token("kc|alice"))).status_code == 403
    assert (await api.get("/pipelines", headers=key(mine["key"]["secret"]))).status_code == 403
    # Bad bodies.
    for body in (
        {"name": "", "places": None, "operations": ["read"]},
        {"name": "x", "places": None, "operations": []},
        {"name": "x", "places": None, "operations": ["delete"]},
        {"name": "x", "places": [], "operations": ["read"]},
        {"name": "x", "places": [{"node": "nope"}], "operations": ["read"]},
        {"name": "x", "operations": ["read"]},
        {"name": "x", "places": None, "operations": ["read"], "expiresInDays": 400},
    ):
        assert (await api.post("/pipelines", headers=ALICE, json=body)).status_code == 400, body


@needs_services
async def test_pipelines_are_off_unless_turned_on(api_and_app):
    api, app = api_and_app
    secret = (await make(api))["key"]["secret"]
    app.state.settings = dataclasses.replace(app.state.settings, pipelines=False)
    assert (await api.get("/pipelines", headers=ALICE)).status_code == 404
    refused = await api.get("/files", headers=key(secret))
    assert refused.status_code == 401 and "PIPELINES" in refused.json()["error"]


@needs_services
async def test_a_pipeline_reaches_only_its_places_and_operations(api):
    etch = await make_node(api, "Etch")
    module = await make_node(api, "Module 3", etch)
    litho = await make_node(api, "Litho")
    secret = (await make(api, places=[{"node": etch}], operations=["read", "runs"]))["key"][
        "secret"
    ]
    pipeline = key(secret)
    assert await files_in(api, module, pipeline) == 200
    assert await files_in(api, litho, pipeline) == 404
    refused = await api.get("/files", headers=pipeline)
    assert refused.status_code == 403 and "places" in refused.json()["error"]
    # The tree shows its places (and the path to them), nothing else.
    shown = {
        n["name"]: n["role"] for n in (await api.get("/nodes", headers=pipeline)).json()["nodes"]
    }
    assert shown == {"Etch": "owner", "Module 3": "owner"}
    # A run in its places, credited to it; not outside them.
    made = await api.post("/experiments", headers=pipeline, json={"nodeId": module, "title": "Run"})
    assert made.status_code == 201, made.text
    exp = made.json()["id"]
    outside = await api.post(
        "/experiments", headers=pipeline, json={"nodeId": litho, "title": "Run"}
    )
    assert outside.status_code == 404
    started = await api.post(f"/experiments/{exp}/runs", headers=pipeline, json={})
    assert started.status_code == 201, started.text
    execution = started.json()["provenance"]["execution"]
    assert (
        execution["ranAs"]["kind"] == "pipeline" and execution["ranAs"]["name"] == "Nightly import"
    )
    assert execution["authorizedBy"] == {
        "kind": "pipeline-key",
        "key": execution["ranAs"]["key"],
        "places": [{"node": etch}],
        "operations": ["read", "runs"],
    }
    # Writing files needs the write operation, and the experiment list keeps to its places.
    wrote = await api.put(f"/files/out.csv?experiment={exp}", headers=pipeline, content=b"a\n")
    assert wrote.status_code == 403 and "write operation" in wrote.json()["error"]
    elsewhere = await api.post(
        "/experiments", headers=ALICE, json={"nodeId": litho, "title": "Mine"}
    )
    listed = (await api.get("/experiments", headers=pipeline)).json()["experiments"]
    assert [e["id"] for e in listed] == [exp]
    seen = await api.get(f"/experiments/{elsewhere.json()['id']}", headers=pipeline)
    assert seen.status_code == 404
    # Claude's limits hold: no deleting, no managing access.
    assert (await api.delete(f"/experiments/{exp}", headers=pipeline)).status_code == 403
    grants = await api.get("/access/grants", headers=pipeline)
    assert (
        grants.status_code == 403 and "A pipeline doesn't manage access" in grants.json()["error"]
    )


@needs_services
async def test_writes_in_knowledge_are_proposals(api):
    etch = await make_node(api, "Etch")
    secret = (await make(api, operations=["read", "write"]))["key"]["secret"]
    direct = await api.put(f"/files/notes.md?node={etch}", headers=key(secret), content=b"x")
    assert direct.status_code == 403 and "proposals" in direct.json()["error"]
    proposed = await api.put(
        f"/files/notes.md?node={etch}&propose", headers=key(secret), content=b"x"
    )
    assert proposed.status_code in (200, 201), proposed.text
    open_ = (await api.get(f"/proposals?node={etch}", headers=ALICE)).json()["proposals"]
    assert [p["author"] for p in open_] == ["pipeline"]


@needs_services
async def test_it_never_reaches_past_its_owner(api):
    etch = await make_node(api, "Etch")
    bob = await user_id(api, "Bob")
    grant_id = await grant(api, etch, bob, "viewer")
    secret = (await make(api, headers=BOB, places=[{"node": etch}]))["key"]["secret"]
    assert await files_in(api, etch, key(secret)) == 200
    revoked = await api.delete(f"/access/grants/{grant_id}", headers=ALICE)
    assert revoked.status_code == 200, revoked.text
    assert await files_in(api, etch, key(secret)) == 404
    # Nor can a place be one its owner can't see.
    litho = await make_node(api, "Litho")
    beyond = await api.post(
        "/pipelines",
        headers=BOB,
        json={"name": "x", "places": [{"node": litho}], "operations": ["read"]},
    )
    assert beyond.status_code == 404


@needs_services
async def test_what_stops_a_pipeline(api, database):
    await grant(api, None, await user_id(api, "Bob"), "viewer")
    made = await make(api, headers=BOB)
    pipeline, secret = made["pipeline"]["id"], made["key"]["secret"]
    second = await api.post(f"/pipelines/{pipeline}/keys", headers=BOB, json={})
    assert second.status_code == 201, second.text
    other = second.json()["key"]
    assert (await api.post(f"/pipelines/{pipeline}/keys", headers=BOB, json={})).status_code == 409
    # A revoked key.
    revoked = await api.delete(f"/pipelines/{pipeline}/keys/{made['key']['id']}", headers=BOB)
    assert revoked.status_code == 200
    answer = await api.get("/files", headers=key(secret))
    assert answer.status_code == 401 and answer.json()["error"] == "This pipeline key was revoked"
    assert await files_in(api, None, key(other["secret"])) == 200
    # An expired key.
    async with await psycopg.AsyncConnection.connect(database) as raw:
        await raw.execute(
            "UPDATE pipeline_keys SET expires_at = now() - interval '1 minute' WHERE id = %s",
            (other["id"],),
        )
        await raw.commit()
    answer = await api.get("/files", headers=key(other["secret"]))
    assert answer.status_code == 401 and "expired" in answer.json()["error"]
    third = (await api.post(f"/pipelines/{pipeline}/keys", headers=BOB, json={})).json()["key"]
    assert await files_in(api, None, key(third["secret"])) == 200
    # Its owner leaving suspends it, until an Owner hands it over.
    workspace = (await api.get("/workspaces", headers=ALICE)).json()["workspaces"][0]["id"]
    bob = await user_id(api, "Bob")
    left = await api.delete(f"/workspaces/{workspace}/members/{bob}", headers=BOB)
    assert left.status_code == 200, left.text
    answer = await api.get("/files", headers=key(third["secret"]))
    assert answer.status_code == 401 and "suspended" in answer.json()["error"]
    listed = (await api.get("/pipelines?all", headers=ALICE)).json()["pipelines"]
    assert listed[0]["status"] == "suspended"
    carol = await user_id(api, "Carol")
    await grant(api, None, carol, "viewer")
    handed = await api.post(f"/pipelines/{pipeline}/owner", headers=ALICE, json={"userId": carol})
    assert handed.status_code == 200 and handed.json()["owner"]["id"] == carol
    # Bob's key never acts for Carol: the new owner makes one of their own.
    answer = await api.get("/files", headers=key(third["secret"]))
    assert answer.status_code == 401 and answer.json()["reason"] == "key-revoked"
    fresh = (await api.post(f"/pipelines/{pipeline}/keys", headers=CAROL, json={})).json()["key"]
    assert await files_in(api, None, key(fresh["secret"])) == 200
    # A revoked pipeline: all its keys stop, and it stays listed.
    assert (await api.delete(f"/pipelines/{pipeline}", headers=ALICE)).status_code == 200
    answer = await api.get("/files", headers=key(fresh["secret"]))
    assert answer.status_code == 401 and answer.json()["error"] == "This pipeline key was revoked"
    listed = (await api.get("/pipelines?all", headers=ALICE)).json()["pipelines"]
    assert listed[0]["status"] == "revoked"
    # Unknown keys, and a key sent with a session.
    unknown = await api.get("/files", headers=key("kcp_" + "A" * 43))
    assert unknown.status_code == 401 and unknown.json()["reason"] == "invalid"
    assert (await api.get("/files", headers={**key(fresh["secret"]), **ALICE})).status_code == 400


@needs_services
async def test_a_handover_revokes_every_key_at_once(api, database):
    """A key its former owner kept would act with the new owner's rights, drafts included."""
    await grant(api, None, await user_id(api, "Bob"), "viewer")
    carol = await user_id(api, "Carol")
    await grant(api, None, carol, "viewer")
    made = await make(api, headers=BOB)
    pipeline = made["pipeline"]["id"]
    second = (await api.post(f"/pipelines/{pipeline}/keys", headers=BOB, json={})).json()["key"]
    kept = [made["key"]["secret"], second["secret"]]
    for secret in kept:
        assert await files_in(api, None, key(secret)) == 200
    handed = await api.post(f"/pipelines/{pipeline}/owner", headers=ALICE, json={"userId": carol})
    assert handed.status_code == 200, handed.text
    assert [k["status"] for k in handed.json()["keys"]] == ["revoked", "revoked"]
    for secret in kept:
        answer = await api.get("/files", headers=key(secret))
        assert answer.status_code == 401 and answer.json()["reason"] == "key-revoked"
    # Bob no longer owns it, so he can't make a key; Carol can.
    assert (await api.post(f"/pipelines/{pipeline}/keys", headers=BOB, json={})).status_code == 404
    fresh = await api.post(f"/pipelines/{pipeline}/keys", headers=CAROL, json={})
    assert fresh.status_code == 201, fresh.text
    assert await files_in(api, None, key(fresh.json()["key"]["secret"])) == 200
    async with await psycopg.AsyncConnection.connect(database) as raw:
        cur = await raw.execute(
            "SELECT target->>'keysRevoked' FROM audit_log WHERE action = 'pipeline.handover'"
        )
        assert await cur.fetchall() == [("2",)]


@needs_services
async def test_a_pipeline_cant_watch_for_changes(api):
    etch = await make_node(api, "Etch")
    secret = (await make(api, operations=["read"]))["key"]["secret"]
    for where in ("", f"&node={etch}"):
        watched = await api.get(f"/files?watch{where}", headers=key(secret))
        assert watched.status_code == 403 and "watch" in watched.json()["error"]
    assert await files_in(api, etch, key(secret)) == 200


@needs_services
async def test_run_inputs_are_checked_at_their_source(api):
    etch = await make_node(api, "Etch")
    litho = await make_node(api, "Litho")
    for node in (etch, litho):
        await api.put(f"/files/data/a.csv?node={node}", headers=ALICE, content=b"x\n1\n")
    theirs = (
        await api.post("/experiments", headers=ALICE, json={"nodeId": litho, "title": "Litho"})
    ).json()["id"]
    await api.put(f"/files/out.csv?experiment={theirs}", headers=ALICE, content=b"r\n2\n")
    narrow = key(
        (await make(api, places=[{"node": etch}], operations=["read", "runs"]))["key"]["secret"]
    )
    blind = key((await make(api, places=None, operations=["runs"]))["key"]["secret"])

    async def experiments() -> int:
        return len((await api.get("/experiments", headers=ALICE)).json()["experiments"])

    async def runs_of(exp: str) -> int:
        return len((await api.get(f"/experiments/{exp}/runs", headers=ALICE)).json()["runs"])

    mine = (
        await api.post("/experiments", headers=narrow, json={"nodeId": etch, "title": "Etch"})
    ).json()["id"]
    before = await experiments()
    # Alice reads Litho, but the pipeline's places don't reach it: not found, nothing made.
    for source in (
        {"node": litho, "path": "data/a.csv"},
        {"experiment": theirs, "path": "out.csv"},
    ):
        started = await api.post(
            f"/experiments/{mine}/runs", headers=narrow, json={"inputs": [source]}
        )
        assert started.status_code == 404, started.text
        made = await api.post(
            "/experiments/runs",
            headers=narrow,
            json={"nodeId": etch, "title": "Etch", "inputs": [source]},
        )
        assert made.status_code == 404, made.text
    assert await runs_of(mine) == 0 and await experiments() == before
    # Within its places, an input is copied.
    ok = await api.post(
        f"/experiments/{mine}/runs",
        headers=narrow,
        json={"inputs": [{"node": etch, "path": "data/a.csv"}]},
    )
    assert ok.status_code == 201, ok.text
    # Without read, a pipeline copies nothing, even from where it may start runs.
    blinds = (
        await api.post("/experiments", headers=blind, json={"nodeId": etch, "title": "Blind"})
    ).json()["id"]
    before = await experiments()
    started = await api.post(
        f"/experiments/{blinds}/runs",
        headers=blind,
        json={"inputs": [{"node": etch, "path": "data/a.csv"}]},
    )
    assert started.status_code == 403 and "read operation" in started.json()["error"]
    imported = await api.post(
        "/experiments/import", headers=blind, json={"node": etch, "folder": "data"}
    )
    # Importing a folder is refused to pipelines anyway, as to Claude.
    assert imported.status_code == 403
    assert await runs_of(blinds) == 0 and await experiments() == before


@needs_services
async def test_an_archived_workspace_suspends_its_pipelines_until_restored(api_and_app):
    api, app = api_and_app
    lab = (await api.post("/workspaces", headers=ALICE, json={"name": "Lab"})).json()["id"]
    in_lab = {**ALICE, "X-Knowledge-Workspace": lab}
    made = await make(api, headers=in_lab)
    pipeline, secret = made["pipeline"]["id"], key(made["key"]["secret"], lab)
    assert await files_in(api, None, secret) == 200
    # The key alone names its workspace; another one named beside it is refused.
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="http://api"
    ) as bare:
        alone = {"X-Knowledge-Pipeline": made["key"]["secret"]}
        assert await files_in(bare, None, alone) == 200
        assert await files_in(bare, None, {**alone, WS_HEADER: DEFAULT_WS}) == 400
    archived = await api.patch(f"/workspaces/{lab}", headers=ALICE, json={"status": "archived"})
    assert archived.status_code == 200, archived.text
    answer = await api.get("/files", headers=secret)
    assert answer.status_code == 401 and answer.json()["reason"] == "workspace-archived"
    # Nothing resumes it while archived: its pipelines can't be reached to hand over.
    carol = await user_id(api, "Carol")
    handed = await api.post(f"/pipelines/{pipeline}/owner", headers=in_lab, json={"userId": carol})
    assert handed.status_code == 404
    assert (await api.get("/files", headers=secret)).status_code == 401
    # Restoring the workspace resumes it, with the same key and no handover.
    restored = await api.patch(f"/workspaces/{lab}", headers=ALICE, json={"status": "active"})
    assert restored.status_code == 200, restored.text
    assert await files_in(api, None, secret) == 200
    listed = (await api.get(f"/pipelines/{pipeline}", headers=in_lab)).json()
    assert listed["status"] == "active" and listed["owner"]["name"] == "Alice"


@needs_services
async def test_search_keeps_to_its_places_before_the_limit(api):
    """Matches outside a pipeline's places must not fill the results and leave its own out."""
    etch = await make_node(api, "Etch")
    litho = await make_node(api, "Litho")
    await api.put(f"/files/etch.md?node={etch}", headers=ALICE, content=b"Chamber sweep notes.")
    # Newer, so they rank first for the owner.
    for i in range(3):
        await api.put(
            f"/files/litho-{i}.md?node={litho}", headers=ALICE, content=b"Chamber sweep notes."
        )
    owners = (await api.get("/search?q=sweep&limit=2", headers=ALICE)).json()["results"]
    assert [r["node"] for r in owners] == [litho, litho]
    pipeline = key((await make(api, places=[{"node": etch}], operations=["read"]))["key"]["secret"])
    found = await api.get("/search?q=sweep&limit=2", headers=pipeline)
    assert found.status_code == 200, found.text
    assert [(r["path"], r["node"]) for r in found.json()["results"]] == [("etch.md", etch)]


@needs_services
async def test_an_upload_that_starts_running_records_its_execution(api):
    await make_node(api, "Etch")
    made = await make(api, operations=["read", "runs", "upload"])
    eid = str(uuid.uuid4())
    uploaded = await upload(
        api,
        [meta(id=eid, path="Etch///", title="Live", state="running")],
        headers=key(made["key"]["secret"]),
    )
    assert uploaded.status_code == 201, uploaded.text
    runs = (await api.get(f"/experiments/{eid}/runs", headers=ALICE)).json()["runs"]
    assert len(runs) == 1 and runs[0]["state"] == "running"
    execution = runs[0]["provenance"]["execution"]
    assert execution["ranAs"]["key"] == made["key"]["id"]
    assert execution["authorizedBy"]["kind"] == "pipeline-key"


@needs_services
async def test_the_execution_record_is_taken_before_a_connection_is_held(api_and_app, monkeypatch):
    """execution() takes a connection of its own; holding one meanwhile can exhaust the pool."""
    from api.session import Session

    api, app = api_and_app
    pool = app.state.storage.pool
    held: list[int] = []
    original = Session.execution

    async def watched(self):
        stats = pool.get_stats()
        held.append(stats["pool_size"] - stats["pool_available"])
        return await original(self)

    monkeypatch.setattr(Session, "execution", watched)
    exp = (
        await api.post("/experiments", headers=ALICE, json={"nodeId": None, "title": "Etch"})
    ).json()["id"]
    await api.patch(f"/experiments/{exp}", headers=ALICE, json={"state": "running"})
    run = (await api.get(f"/experiments/{exp}/runs", headers=ALICE)).json()["runs"][0]
    finished = await api.post(f"/runs/{run['id']}/finish", headers=ALICE, json={"results": {}})
    assert finished.status_code == 200, finished.text
    assert held and held == [0] * len(held), held


@needs_services
async def test_one_accepted_call_and_one_queued_call(api_and_app, database):
    api, app = api_and_app
    made = await make(api, operations=["read", "runs", "upload"])
    pipeline, secret = made["pipeline"]["id"], made["key"]
    blobs = app.state.storage.blobs
    put = blobs.put
    entered, release = asyncio.Event(), asyncio.Event()

    async def held(sha256: str, data: bytes, mime: str) -> None:
        if data == b"held":
            entered.set()
            await release.wait()
        await put(sha256, data, mime)

    blobs.put = held
    eid = str(uuid.uuid4())
    # Accepted: its key and access were checked, and it is writing.
    accepted = asyncio.create_task(
        upload(
            api,
            [
                meta(id=eid, path="Etch///", title="Nightly", state="done"),
                ("out.csv", b"held", {"file": "1"}),
            ],
            headers=key(secret["secret"]),
        )
    )
    await asyncio.wait_for(
        asyncio.wait(
            [accepted, asyncio.ensure_future(entered.wait())], return_when=asyncio.FIRST_COMPLETED
        ),
        10,
    )
    assert not accepted.done(), accepted.result().text
    revoked = await api.delete(f"/pipelines/{pipeline}", headers=ALICE)
    assert revoked.status_code == 200
    # Queued behind it: refused, and nothing of it is written.
    queued = await upload(
        api,
        [
            meta(id=str(uuid.uuid4()), path="Etch///", title="Queued"),
            ("out.csv", b"next", {"file": "1"}),
        ],
        headers=key(secret["secret"]),
    )
    assert queued.status_code == 401
    release.set()
    done = await asyncio.wait_for(accepted, 10)
    assert done.status_code == 201, done.text
    # The accepted one is kept, and its Run and audit entry name the key it ran with.
    runs = (await api.get(f"/experiments/{eid}/runs", headers=ALICE)).json()["runs"]
    execution = runs[0]["provenance"]["execution"]
    assert execution["ranAs"]["key"] == secret["id"]
    assert execution["finishedBy"]["ranAs"]["key"] == secret["id"]
    async with await psycopg.AsyncConnection.connect(database) as raw:
        cur = await raw.execute(
            "SELECT actor_type, target->>'key', target->>'title' FROM audit_log "
            "WHERE action = 'experiment.create' ORDER BY id"
        )
        assert await cur.fetchall() == [("pipeline", secret["id"], "Nightly")]


@needs_services
async def test_every_run_says_what_it_ran_as(api):
    made = await api.post("/experiments", headers=ALICE, json={"nodeId": None, "title": "Etch"})
    exp = made.json()["id"]
    # A client's own execution is dropped.
    started = await api.post(
        f"/experiments/{exp}/runs",
        headers=ALICE,
        json={"provenance": {"execution": {"ranAs": {"kind": "pipeline"}}}},
    )
    assert started.status_code == 201, started.text
    execution = started.json()["provenance"]["execution"]
    alice = await user_id(api, "Alice")
    assert execution == {
        "initiatedBy": {"id": alice, "name": "Alice"},
        "ranAs": {"kind": "user"},
        "authorizedBy": {"kind": "session"},
    }
    claude = storage_token("kc|alice", via="remote")
    finished = await api.post(
        f"/runs/{started.json()['id']}/finish", headers=claude, json={"results": {"rate": 1}}
    )
    assert finished.status_code == 200, finished.text
    assert finished.json()["provenance"]["execution"]["finishedBy"] == {
        "user": {"id": alice, "name": "Alice"},
        "ranAs": {"kind": "agent", "via": "remote"},
        "authorizedBy": {"kind": "storage-token", "via": "remote"},
    }


@needs_services
async def test_similarity_requires_an_enabled_provider_and_a_human_viewer(database, monkeypatch):
    monkeypatch.delenv("SIMILARITY_PROVIDER", raising=False)
    async with Client(database, SECRET, pipelines=True) as (client, _):
        await join(client, ALICE)
        node = None
        for name in ("Tech", "Module", "Loop", "Process"):
            node = await make_node(client, name, node)
        url = f"/nodes/{node}/similarity"
        for method in ("GET", "POST"):
            assert (await client.request(method, url, headers=ALICE)).status_code == 404

    monkeypatch.setenv("SIMILARITY_PROVIDER", "mock")
    async with Client(database, SECRET, pipelines=True) as (client, _):
        pipeline = key((await make(client))["key"]["secret"])
        assert (await client.get(f"/nodes/{node}", headers=pipeline)).status_code == 200
        assert (await client.get(url, headers=ALICE)).status_code == 200
        for method in ("GET", "POST"):
            assert (await client.request(method, url, headers=pipeline)).status_code == 403
