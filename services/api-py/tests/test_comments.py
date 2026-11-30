"""Discussion on Experiments (docs/discussion.md): comments, threads and conclusions.

Needs TEST_DATABASE_URL and S3_ENDPOINT, as test_files.py.
"""

from __future__ import annotations

import asyncio
import json

import httpx
import psycopg
import pytest
from support import ALICE, BOB, Client, storage_token, user
from test_experiment_restore import make, user_id
from test_files import S3_ENDPOINT, SECRET, URL, events, s3, served
from test_restricted_nodes import grant, make_node, restrict

pytestmark = [
    pytest.mark.anyio,
    pytest.mark.skipif(
        not URL or not S3_ENDPOINT, reason="TEST_DATABASE_URL and S3_ENDPOINT are not set"
    ),
]
CAROL = user("kc|carol", "Carol")
DAN = user("kc|dan", "Dan")


@pytest.fixture(params=[True, False], ids=["row-security-on", "row-security-off"])
async def api_and_app(database, request):
    """The API with row security on, and with only the app's own checks."""
    async with Client(database, SECRET, s3=s3(), pipelines=True) as (client, app):
        for who in (ALICE, BOB, CAROL, DAN):
            await client.get("/access", headers=who)
        assert await app.state.storage_ready()
        app.state.storage.row_security = request.param
        yield client, app


@pytest.fixture
def api(api_and_app):
    return api_and_app[0]


async def etch(api, viewers=("Bob",)) -> str:
    """A node Alice owns, which each of `viewers` can view."""
    node = await make_node(api, "Etch")
    for name in viewers:
        await grant(api, node, await user_id(api, name), "viewer")
    return node


async def say(api, exp: str, text: str, headers=ALICE, **more) -> dict:
    made = await api.post(
        f"/experiments/{exp}/comments", headers=headers, json={"body": text, **more}
    )
    assert made.status_code == 201, made.text
    return made.json()


async def threads(api, exp: str, headers=ALICE) -> list[dict]:
    found = await api.get(f"/experiments/{exp}/comments", headers=headers)
    assert found.status_code == 200, found.text
    return found.json()["threads"]


async def audit(api, kind: str = "comment") -> list[tuple[str, dict]]:
    entries = (await api.get(f"/access/audit?kind={kind}", headers=ALICE)).json()["entries"]
    return [(e["action"], e["target"]) for e in entries]


async def make_admin(api, name: str) -> None:
    workspace = (await api.get("/workspaces", headers=ALICE)).json()["workspaces"][0]["id"]
    who = await user_id(api, name)
    made = await api.patch(
        f"/workspaces/{workspace}/members/{who}", headers=ALICE, json={"role": "admin"}
    )
    assert made.status_code == 200, made.text


async def test_anyone_who_sees_a_shared_experiment_comments_and_nobody_else(api):
    node = await etch(api)
    shared = await make(api, node, "Overnight sweep", status="shared")
    draft = await make(api, node, "Scratch")
    # Bob views the node: he reads and comments on the shared one.
    asked = await say(api, shared, "Why did the rate drop after run 2?", headers=BOB)
    assert asked["author"]["name"] == "Bob" and asked["body"].startswith("Why")
    assert [t["id"] for t in await threads(api, shared, headers=ALICE)] == [asked["id"]]
    # The draft is its maintainer's: Bob gets not found, as for anything he can't see.
    assert (await api.get(f"/experiments/{draft}/comments", headers=BOB)).status_code == 404
    refused = await api.post(f"/experiments/{draft}/comments", headers=BOB, json={"body": "hi"})
    assert refused.status_code == 404
    # Carol can't view the node at all.
    assert (await api.get(f"/experiments/{shared}/comments", headers=CAROL)).status_code == 404
    # An Admin sees the shared one and comments, and never sees the draft.
    await make_admin(api, "Dan")
    await grant(api, node, await user_id(api, "Dan"), "viewer")
    await say(api, shared, "Looks fine to me", headers=DAN)
    assert (await api.get(f"/experiments/{draft}/comments", headers=DAN)).status_code == 404
    # A collaborator comments on the draft.
    bob = await user_id(api, "Bob")
    assert (
        await api.put(f"/experiments/{draft}/collaborators/{bob}", headers=ALICE)
    ).status_code in (200, 201)
    await say(api, draft, "Draft note", headers=BOB)


async def test_discussion_closes_while_archived_and_opens_again(api):
    node = await etch(api)
    exp = await make(api, node, "Sweep", status="shared")
    first = await say(api, exp, "Before archiving", headers=BOB)
    archived = await api.patch(f"/experiments/{exp}", headers=ALICE, json={"status": "archived"})
    assert archived.status_code == 200, archived.text
    answer = (await api.get(f"/experiments/{exp}/comments", headers=BOB)).json()
    assert answer["open"] is False and answer["canComment"] is False
    assert answer["threads"][0]["body"] == "Before archiving"
    for request in (
        api.post(f"/experiments/{exp}/comments", headers=BOB, json={"body": "late"}),
        api.patch(
            f"/comments/{first['id']}", headers=BOB, json={"body": "edited", "editedAt": None}
        ),
        api.post(f"/comments/{first['id']}/resolve", headers=BOB),
        api.post(f"/comments/{first['id']}/conclusion", headers=BOB, json={"text": "x"}),
    ):
        refused = await request
        assert refused.status_code == 403, refused.text
        assert "archived" in refused.json()["error"]
    restored = await api.patch(f"/experiments/{exp}", headers=ALICE, json={"status": "shared"})
    assert restored.status_code == 200
    await say(api, exp, "After restoring", headers=BOB)


async def test_losing_the_node_or_a_restriction_hides_the_discussion(api):
    # Carol views it through the workspace root, which a restriction stops.
    node = await etch(api)
    await grant(api, None, await user_id(api, "Carol"), "viewer")
    exp = await make(api, node, "Sweep", status="shared")
    await say(api, exp, "Visible", headers=CAROL)
    restricted = await restrict(api, node)
    assert restricted.status_code == 200, restricted.text
    assert (await api.get(f"/experiments/{exp}/comments", headers=CAROL)).status_code == 404
    assert len(await threads(api, exp, headers=BOB)) == 1


async def test_edit_keeps_the_old_text_and_only_its_author_edits(api):
    node = await etch(api)
    exp = await make(api, node, "Sweep", status="shared")
    first = await say(api, exp, "The rate is 410", headers=BOB)
    edited = await api.patch(
        f"/comments/{first['id']}", headers=BOB, json={"body": "The rate is 420", "editedAt": None}
    )
    assert edited.status_code == 200, edited.text
    assert edited.json()["body"] == "The rate is 420" and edited.json()["editedAt"]
    versions = (await api.get(f"/comments/{first['id']}/versions", headers=ALICE)).json()
    assert [v["body"] for v in versions["versions"]] == ["The rate is 410"]
    # Nobody else edits it, the maintainer included.
    other = await api.patch(
        f"/comments/{first['id']}", headers=ALICE, json={"body": "mine", "editedAt": None}
    )
    assert other.status_code == 403
    # Empty and too long are refused.
    for body in ("", "   ", "x" * 10_001):
        bad = await api.patch(
            f"/comments/{first['id']}", headers=BOB, json={"body": body, "editedAt": None}
        )
        assert bad.status_code == 400, body


async def test_deleting_leaves_its_place_and_removing_is_audited(api):
    node = await etch(api, viewers=("Bob", "Carol"))
    exp = await make(api, node, "Sweep", status="shared")
    thread = await say(api, exp, "Question", headers=BOB)
    reply = await say(api, exp, "Answer", headers=CAROL, threadId=thread["id"])
    await api.patch(
        f"/comments/{thread['id']}", headers=BOB, json={"body": "Question?", "editedAt": None}
    )
    # Bob deletes his own: the thread keeps its place and its reply, without the text.
    gone = await api.delete(f"/comments/{thread['id']}", headers=BOB)
    assert gone.status_code == 200, gone.text
    (only,) = await threads(api, exp)
    assert only["deleted"] and only["body"] is None
    assert [r["id"] for r in only["replies"]] == [reply["id"]]
    assert (await api.get(f"/comments/{thread['id']}/versions", headers=ALICE)).json() == {
        "versions": []
    }
    assert (await api.delete(f"/comments/{thread['id']}", headers=BOB)).status_code == 409
    # Bob can't remove Carol's reply; the maintainer can, and that is audited with its text.
    assert (await api.delete(f"/comments/{reply['id']}", headers=BOB)).status_code == 403
    removed = await api.delete(f"/comments/{reply['id']}", headers=ALICE)
    assert removed.status_code == 200
    assert removed.json()["removedBy"]["name"] == "Alice" and removed.json()["body"] is None
    ((action, target),) = await audit(api)
    assert action == "comment.remove" and target["text"] == "Answer"
    assert target["comment"] == reply["id"] and target["experiment"] == exp


async def test_a_collaborator_cant_remove_others_and_an_admin_can_on_a_shared_one(api):
    node = await etch(api, viewers=("Bob", "Carol", "Dan"))
    exp = await make(api, node, "Sweep", status="shared")
    bob = await user_id(api, "Bob")
    await api.put(f"/experiments/{exp}/collaborators/{bob}", headers=ALICE)
    said = await say(api, exp, "Off topic", headers=CAROL)
    assert (await api.delete(f"/comments/{said['id']}", headers=BOB)).status_code == 403
    await make_admin(api, "Dan")
    removed = await api.delete(f"/comments/{said['id']}", headers=DAN)
    assert removed.status_code == 200 and removed.json()["removedBy"]["name"] == "Dan"
    # Archived: still removable by the maintainer, not deletable by its author.
    other = await say(api, exp, "Later", headers=CAROL)
    await api.patch(f"/experiments/{exp}", headers=ALICE, json={"status": "archived"})
    assert (await api.delete(f"/comments/{other['id']}", headers=CAROL)).status_code == 403
    assert (await api.delete(f"/comments/{other['id']}", headers=ALICE)).status_code == 200


async def test_replies_join_one_thread_and_name_its_run(api):
    node = await etch(api)
    exp = await make(api, node, "Sweep", status="shared")
    run = await api.post(f"/experiments/{exp}/runs", headers=ALICE, json={})
    assert run.status_code == 201, run.text
    run_id = run.json()["id"]
    thread = await say(api, exp, "On this run", headers=BOB, runId=run_id)
    assert (thread["runId"], thread["runNumber"]) == (run_id, 1)
    reply = await say(api, exp, "Reply", threadId=thread["id"])
    deeper = await say(api, exp, "Reply to the reply", headers=BOB, threadId=reply["id"])
    assert deeper["threadId"] == thread["id"] and deeper["runId"] == run_id
    (only,) = await threads(api, exp)
    assert [r["body"] for r in only["replies"]] == ["Reply", "Reply to the reply"]
    # A Run or thread of another Experiment is refused.
    other = await make(api, node, "Other", status="shared")
    other_run = (await api.post(f"/experiments/{other}/runs", headers=ALICE, json={})).json()
    for extra in ({"runId": other_run["id"]}, {"runId": "not-a-uuid"}):
        bad = await api.post(
            f"/experiments/{exp}/comments", headers=BOB, json={"body": "x", **extra}
        )
        assert bad.status_code == 400, extra
    elsewhere = await say(api, other, "There")
    bad = await api.post(
        f"/experiments/{exp}/comments",
        headers=BOB,
        json={"body": "x", "threadId": elsewhere["id"]},
    )
    assert bad.status_code == 400


async def test_commenting_on_a_finished_run_leaves_it_as_recorded(api):
    node = await etch(api)
    exp = await make(api, node, "Sweep", status="shared")
    run = (await api.post(f"/experiments/{exp}/runs", headers=ALICE, json={})).json()
    finished = await api.post(
        f"/runs/{run['id']}/finish", headers=ALICE, json={"results": {"rate": 410}}
    )
    assert finished.status_code == 200, finished.text
    before = (await api.get(f"/runs/{run['id']}", headers=ALICE)).json()
    await say(api, exp, "410 looks low", headers=BOB, runId=run["id"])
    after = (await api.get(f"/runs/{run['id']}", headers=ALICE)).json()
    assert after == before
    compared = await api.get(f"/runs/compare?ids={run['id']}", headers=ALICE)
    if compared.status_code == 200:
        assert "410 looks low" not in compared.text


async def test_threads_resolve_and_reopen(api):
    node = await etch(api, viewers=("Bob", "Carol"))
    exp = await make(api, node, "Sweep", status="shared")
    thread = await say(api, exp, "Is 410 right?", headers=CAROL)
    reply = await say(api, exp, "Yes", headers=BOB, threadId=thread["id"])
    # Bob neither started it nor works on it; a reply isn't a thread.
    assert (await api.post(f"/comments/{thread['id']}/resolve", headers=BOB)).status_code == 403
    assert (await api.post(f"/comments/{reply['id']}/resolve", headers=CAROL)).status_code == 400
    # Its author resolves it; anyone who may comment reopens it; the maintainer resolves it.
    done = await api.post(f"/comments/{thread['id']}/resolve", headers=CAROL)
    assert done.status_code == 200 and done.json()["resolvedBy"]["name"] == "Carol"
    (listed,) = await threads(api, exp, headers=BOB)
    assert listed["canReopen"] and not listed["canResolve"]
    assert (await api.post(f"/comments/{thread['id']}/reopen", headers=BOB)).status_code == 200
    assert (await api.post(f"/comments/{thread['id']}/resolve", headers=ALICE)).status_code == 200
    assert [a for a, _ in await audit(api)] == [
        "comment.resolve",
        "comment.reopen",
        "comment.resolve",
    ]


async def test_a_conclusion_is_an_ordinary_proposal_linked_to_its_thread(api):
    node = await etch(api)
    exp = await make(api, node, "Overnight sweep", status="shared")
    run = (await api.post(f"/experiments/{exp}/runs", headers=ALICE, json={})).json()
    thread = await say(api, exp, "The rate holds at 410", headers=BOB, runId=run["id"])
    reply = await say(api, exp, "Agreed", threadId=thread["id"])
    # From a reply too: it concludes the thread.
    made = await api.post(
        f"/comments/{reply['id']}/conclusion",
        headers=BOB,
        json={"text": "The etch rate holds at 410 nm/min."},
    )
    assert made.status_code == 201, made.text
    proposal = made.json()
    assert proposal["path"] == "conclusions/Overnight sweep.md"
    assert (proposal["node"], proposal["experiment"], proposal["commentId"]) == (
        node,
        exp,
        thread["id"],
    )
    assert proposal["status"] == "open" and proposal["isNew"]
    content = (await api.get(f"/proposals/{proposal['id']}/content", headers=ALICE)).text
    assert content.startswith("# Overnight sweep\n\nThe etch rate holds at 410 nm/min.")
    assert f"/?experiment_id={exp}" in content and f"comment_id={thread['id']}" in content
    assert f"run_id={run['id']}" in content
    # Proposing never changes Knowledge: the file isn't there until an editor accepts.
    assert (
        await api.get(f"/files/conclusions/Overnight sweep.md?node={node}", headers=ALICE)
    ).status_code == 404
    (listed,) = await threads(api, exp)
    assert listed["conclusions"] == [
        {"id": proposal["id"], "node": node, "path": proposal["path"], "status": "open"}
    ]
    accepted = await api.post(f"/proposals/{proposal['id']}/accept", headers=ALICE, json={})
    assert accepted.status_code == 200, accepted.text
    (listed,) = await threads(api, exp)
    assert listed["conclusions"][0]["status"] == "accepted"
    # The file is there now: by default another goes to the next free name, and naming
    # the file as a new one is a conflict that says what it is now.
    again = await api.post(
        f"/comments/{thread['id']}/conclusion", headers=BOB, json={"text": "More"}
    )
    assert again.status_code == 201 and again.json()["path"] == "conclusions/Overnight sweep 2.md"
    taken = await api.post(
        f"/comments/{thread['id']}/conclusion",
        headers=BOB,
        json={"text": "More", "path": "conclusions/Overnight sweep.md"},
    )
    assert taken.status_code == 409 and taken.json()["changed"] is True
    assert taken.json()["sha256"] == accepted.json()["sha256"]


async def test_a_conclusion_as_a_section_names_what_it_adds_to(api, monkeypatch):
    node = await etch(api)
    exp = await make(api, node, "Sweep", status="shared")
    put = await api.put(f"/files/README.md?node={node}", headers=ALICE, content=b"# Etch\n")
    assert put.status_code in (200, 201), put.text
    thread = await say(api, exp, "Conclusion?", headers=BOB)
    base = put.json()["sha256"]
    body = {"text": "Rate holds.", "path": "README.md", "mode": "section", "base": base}
    made = await api.post(f"/comments/{thread['id']}/conclusion", headers=BOB, json=body)
    assert made.status_code == 201, made.text
    content = (await api.get(f"/proposals/{made.json()['id']}/content", headers=ALICE)).text
    assert content.startswith("# Etch\n\n## Conclusion: Sweep\n\nRate holds.")
    # The file changes between reading it and proposing: refused, not overwritten.
    from api_py import files as files_module

    real_read = files_module.FileService.content

    async def changed_meanwhile(self, info):
        data = await real_read(self, info)
        await api.put(f"/files/README.md?node={node}", headers=ALICE, content=b"# Etch v2\n")
        return data

    monkeypatch.setattr(files_module.FileService, "content", changed_meanwhile)
    raced = await api.post(f"/comments/{thread['id']}/conclusion", headers=BOB, json=body)
    assert raced.status_code == 409 and raced.json()["changed"] is True
    monkeypatch.undo()
    now = (await api.get(f"/files?node={node}", headers=ALICE)).json()
    v2 = next(f["sha256"] for f in now["files"] if f["path"] == "README.md")
    assert raced.json()["sha256"] == v2
    # Saved after the proposer's preview: the base they saw is refused, and the proposal
    # keeps the text it had.
    stale = await api.post(f"/comments/{thread['id']}/conclusion", headers=BOB, json=body)
    assert stale.status_code == 409 and stale.json() == {
        "error": "README.md changed since you looked at it",
        "changed": True,
        "sha256": v2,
    }
    kept = (await api.get(f"/proposals/{made.json()['id']}/content", headers=ALICE)).text
    assert kept.startswith("# Etch\n\n## Conclusion")
    # Gone meanwhile, or a new file whose path filled: the same conflict.
    gone = {**body, "path": "notes/gone.md"}
    refused = await api.post(f"/comments/{thread['id']}/conclusion", headers=BOB, json=gone)
    assert refused.status_code == 409 and refused.json()["sha256"] is None
    filled = {"text": "x", "path": "README.md", "base": None}
    refused = await api.post(f"/comments/{thread['id']}/conclusion", headers=BOB, json=filled)
    assert refused.status_code == 409 and refused.json()["sha256"] == v2
    # Bad requests: a section of a file that isn't there, a file that isn't Markdown.
    for bad in (
        {"text": "x", "path": "README.md", "mode": "section"},
        {"text": "x", "path": "a.md", "base": "abc"},
        {"text": "x", "path": "README.md", "mode": "section", "base": 3},
        {"text": "x", "path": "data.csv"},
        {"text": "x", "mode": "section"},
        {"text": "", "path": "a.md"},
        {"text": "x", "mode": "append"},
    ):
        refused = await api.post(f"/comments/{thread['id']}/conclusion", headers=BOB, json=bad)
        assert refused.status_code == 400, bad


async def test_claude_reads_and_concludes_but_doesnt_comment_and_pipelines_cant_reach(api):
    node = await etch(api)
    exp = await make(api, node, "Sweep", status="shared")
    thread = await say(api, exp, "Question", headers=BOB)
    claude = storage_token("kc|bob", via="remote")
    assert (await api.get(f"/experiments/{exp}/comments", headers=claude)).status_code == 200
    for request in (
        api.post(f"/experiments/{exp}/comments", headers=claude, json={"body": "x"}),
        api.patch(
            f"/comments/{thread['id']}", headers=claude, json={"body": "x", "editedAt": None}
        ),
        api.delete(f"/comments/{thread['id']}", headers=claude),
        api.post(f"/comments/{thread['id']}/resolve", headers=claude),
    ):
        refused = await request
        assert refused.status_code == 403 and "Claude doesn't write comments" in refused.text
    made = await api.post(
        f"/comments/{thread['id']}/conclusion", headers=claude, json={"text": "Concluded."}
    )
    assert made.status_code == 201, made.text
    assert made.json()["author"] == "agent" and made.json()["commentId"] == thread["id"]
    # A pipeline's key gets nothing, even with read.
    pipeline = await api.post(
        "/pipelines",
        headers=ALICE,
        json={"name": "Nightly", "places": None, "operations": ["read", "write", "runs"]},
    )
    secret = {"X-Knowledge-Pipeline": pipeline.json()["key"]["secret"]}
    for request in (
        api.get(f"/experiments/{exp}/comments", headers=secret),
        api.post(f"/experiments/{exp}/comments", headers=secret, json={"body": "x"}),
        api.get(f"/comments/{thread['id']}/versions", headers=secret),
    ):
        refused = await request
        assert refused.status_code == 403 and "pipeline can't reach comments" in refused.text


async def _as(database: str, user: str, query: str, *params) -> int:
    """Runs `query` as `user`'s own query, with the routes' checks skipped; rows changed."""
    async with await psycopg.AsyncConnection.connect(database) as conn, conn.transaction():
        await conn.execute("SET LOCAL ROLE knowledge_user")
        await conn.execute("SELECT set_config('app.user_id', %s, true)", (user,))
        cur = await conn.execute(query, params)  # pyrefly: ignore[bad-argument-type]
        return cur.rowcount


async def test_the_database_keeps_the_rules_when_the_routes_are_bypassed(api, database):
    node = await etch(api)
    exp = await make(api, node, "Sweep", status="shared")
    said = (await say(api, exp, "Alice's note"))["id"]
    alice, bob, carol = [await user_id(api, n) for n in ("Alice", "Bob", "Carol")]
    # Carol can't see the Experiment, so she sees none of its comments.
    assert await _as(database, carol, "UPDATE experiment_comments SET resolved_at = NULL") == 0
    # Bob sees it, but changes neither the text nor the place of Alice's comment.
    for query in (
        "UPDATE experiment_comments SET body = 'mine now' WHERE id = %s",
        "UPDATE experiment_comments SET body = '', deleted_at = now() WHERE id = %s",
        "UPDATE experiment_comments SET author_id = NULL WHERE id = %s",
        "UPDATE experiment_comments SET body = '', removed_at = now(), removed_by = author_id WHERE id = %s",
    ):
        with pytest.raises(psycopg.errors.RaiseException):
            await _as(database, bob, query, said)
    # Nor does he write as someone else.
    with pytest.raises(psycopg.errors.InsufficientPrivilege):
        await _as(
            database,
            bob,
            "INSERT INTO experiment_comments (id, workspace_id, experiment_id, author_id, body)"
            " SELECT gen_random_uuid(), workspace_id, id, %s, 'forged' FROM experiments WHERE id = %s",
            alice,
            exp,
        )
    # Removing takes the text away and nothing else, even for the maintainer.
    with pytest.raises(psycopg.errors.RaiseException):
        await _as(
            database,
            alice,
            "UPDATE experiment_comments SET body = 'x', removed_at = now(), removed_by = %s WHERE id = %s",
            alice,
            said,
        )
    # While archived, even its author can't change it.
    archived = await api.patch(f"/experiments/{exp}", headers=ALICE, json={"status": "archived"})
    assert archived.status_code == 200
    with pytest.raises(psycopg.errors.RaiseException):
        await _as(
            database, alice, "UPDATE experiment_comments SET body = 'late' WHERE id = %s", said
        )
    assert (await threads(api, exp))[0]["body"] == "Alice's note"


async def test_bad_comment_requests(api):
    node = await etch(api)
    exp = await make(api, node, "Sweep", status="shared")
    for body in ({}, {"body": 3}, {"body": "x", "runId": 3}, {"body": "x", "threadId": []}):
        assert (
            await api.post(f"/experiments/{exp}/comments", headers=BOB, json=body)
        ).status_code == 400, body
    assert (await api.get("/comments/nope/versions", headers=BOB)).status_code == 404
    missing = await api.patch("/comments/nope", headers=BOB, json={"body": "x", "editedAt": None})
    assert missing.status_code == 404
    assert (await api.get("/comments", headers=BOB)).status_code == 404


async def test_whoever_sees_the_experiment_hears_of_its_comments(database):
    async with (
        Client(database, SECRET, s3=s3(), pipelines=True) as (api, app),
        served(app) as base,
    ):
        for who in (ALICE, BOB, CAROL):
            await api.get("/access", headers=who)
        node = await etch(api)
        shared = await make(api, node, "Sweep", status="shared")
        draft = await make(api, node, "Scratch")
        async with httpx.AsyncClient(base_url=base, timeout=10) as http:
            bob: list[str] = []
            carol: list[str] = []
            async with (
                http.stream("GET", "/files?watch", headers=BOB) as b,
                http.stream("GET", "/files?watch", headers=CAROL) as c,
            ):
                readers = [
                    asyncio.create_task(events(b, bob)),
                    asyncio.create_task(events(c, carol)),
                ]
                await say(api, draft, "Only mine")
                said = await say(api, shared, "Why?", headers=BOB)
                async with asyncio.timeout(10):
                    while len(bob) < 2:
                        await asyncio.sleep(0.02)
                await asyncio.sleep(0.2)
                for reader in readers:
                    reader.cancel()
    heard = {
        "op": "comment",
        "change": "create",
        "id": said["id"],
        "experiment": shared,
        "node": node,
    }
    # Bob hears of the shared one's comment, never the draft's; Carol can't see either.
    assert bob == [": watching", "data: " + json.dumps(heard, separators=(",", ":"))]
    assert carol == [": watching"]


async def test_each_thread_keeps_its_own_conclusion(api):
    node = await etch(api)
    exp = await make(api, node, "Sweep", status="shared")
    first = await say(api, exp, "Rate?", headers=BOB)
    second = await say(api, exp, "Uniformity?", headers=BOB)

    async def conclude(thread: dict, text: str, **more) -> httpx.Response:
        return await api.post(
            f"/comments/{thread['id']}/conclusion", headers=BOB, json={"text": text, **more}
        )

    one = await conclude(first, "Rate holds.")
    assert one.status_code == 201 and one.json()["path"] == "conclusions/Sweep.md"
    # The default path skips the file another thread's open proposal holds.
    two = await conclude(second, "Uniform.")
    assert two.status_code == 201, two.text
    assert two.json()["path"] == "conclusions/Sweep 2.md"
    assert two.json()["commentId"] == second["id"]
    # Naming that file: refused, and the first thread keeps its proposal and text.
    held = await conclude(second, "Uniform.", path="conclusions/Sweep.md")
    assert held.status_code == 409 and held.json()["openProposal"] == one.json()["id"]
    kept = await api.get(f"/proposals/{one.json()['id']}", headers=ALICE)
    assert kept.json()["commentId"] == first["id"] and kept.json()["sha256"] == one.json()["sha256"]
    # Any other change of the proposer's to the file is held the same way.
    await api.put(f"/files/notes.md?node={node}&propose", headers=BOB, content=b"draft")
    assert (await conclude(first, "x", path="notes.md")).status_code == 409
    # The same thread again revises its own proposal.
    revised = await conclude(first, "Rate holds at 410.")
    assert revised.status_code == 201 and revised.json()["id"] == one.json()["id"]
    assert revised.json()["path"] == "conclusions/Sweep.md"


async def test_a_reviewer_outside_a_draft_reviews_the_conclusion_without_its_thread(api):
    # Carol edits the node; Bob works on Alice's draft with her.
    node = await etch(api)
    await grant(api, node, await user_id(api, "Carol"), "editor")
    draft = await make(api, node, "Scratch")
    bob = await user_id(api, "Bob")
    assert (
        await api.put(f"/experiments/{draft}/collaborators/{bob}", headers=ALICE)
    ).status_code in (200, 201)
    thread = await say(api, draft, "Alice, is this right?", headers=BOB)
    await say(api, draft, "Yes, the rate holds", threadId=thread["id"])
    made = await api.post(
        f"/comments/{thread['id']}/conclusion", headers=BOB, json={"text": "The rate holds."}
    )
    assert made.status_code == 201, made.text
    assert made.json()["commentId"] == thread["id"]
    # Carol reviews and decides it, but the thread behind it isn't hers to read.
    shown = await api.get(f"/proposals/{made.json()['id']}", headers=CAROL)
    assert shown.status_code == 200 and shown.json()["commentId"] is None
    listed = (await api.get(f"/proposals?node={node}", headers=CAROL)).json()["proposals"]
    assert [p["commentId"] for p in listed] == [None]
    assert shown.json()["canDecide"] is True
    assert (await api.get(f"/experiments/{draft}/comments", headers=CAROL)).status_code == 404
    assert (await api.get(f"/comments/{thread['id']}/versions", headers=CAROL)).status_code == 404
    accepted = await api.post(f"/proposals/{made.json()['id']}/accept", headers=CAROL, json={})
    assert accepted.status_code == 200 and accepted.json()["commentId"] is None
    # Alice, who works on it, sees where it came from.
    assert (await api.get(f"/proposals/{made.json()['id']}", headers=ALICE)).json()[
        "commentId"
    ] == thread["id"]


async def test_a_removal_on_a_draft_is_redacted_for_an_owner_who_cant_see_it(api):
    # Bob's draft, with Carol on it; Alice is the workspace's Owner, outside the draft.
    node = await etch(api, viewers=("Bob", "Carol"))
    draft = (
        await api.post("/experiments", headers=BOB, json={"nodeId": node, "title": "Bob's scratch"})
    ).json()["id"]
    carol = await user_id(api, "Carol")
    assert (
        await api.put(f"/experiments/{draft}/collaborators/{carol}", headers=BOB)
    ).status_code in (200, 201)
    said = await say(api, draft, "Private aside", headers=CAROL)
    assert (await api.delete(f"/comments/{said['id']}", headers=BOB)).status_code == 200
    ((action, target),) = await audit(api)
    assert action == "comment.remove" and target["redacted"] is True
    assert "text" not in target and target["experiment"] == draft
    assert "Private aside" not in json.dumps(target)


async def test_deleted_and_removed_comments_keep_no_earlier_texts(api, database):
    node = await etch(api, viewers=("Bob", "Carol"))
    exp = await make(api, node, "Sweep", status="shared")
    mine = await say(api, exp, "First try", headers=BOB)
    theirs = await say(api, exp, "Draft words", headers=CAROL)
    for comment, who in ((mine, BOB), (theirs, CAROL)):
        changed = await api.patch(
            f"/comments/{comment['id']}", headers=who, json={"body": "v2", "editedAt": None}
        )
        assert changed.status_code == 200
    assert (await api.delete(f"/comments/{mine['id']}", headers=BOB)).status_code == 200
    assert (await api.delete(f"/comments/{theirs['id']}", headers=ALICE)).status_code == 200
    # Nobody reads them back, the author included, and they aren't kept.
    for comment in (mine, theirs):
        for who in (ALICE, BOB, CAROL):
            found = await api.get(f"/comments/{comment['id']}/versions", headers=who)
            assert found.status_code == 200 and found.json() == {"versions": []}
    async with await psycopg.AsyncConnection.connect(database) as conn:
        cur = await conn.execute(
            "SELECT count(*) FROM experiment_comment_versions WHERE comment_id = ANY(%s)",
            ([mine["id"], theirs["id"]],),
        )
        assert await cur.fetchone() == (0,)


async def test_a_collaborator_who_loses_the_node_stops_hearing_its_comments(database):
    async with (
        Client(database, SECRET, s3=s3(), pipelines=True) as (api, app),
        served(app) as base,
    ):
        for who in (ALICE, BOB):
            await api.get("/access", headers=who)
        node = await make_node(api, "Etch")
        bob = await user_id(api, "Bob")
        made = await api.post(
            "/access/grants",
            headers=ALICE,
            json={"node": node, "principalType": "user", "principalId": bob, "role": "viewer"},
        )
        assert made.status_code == 200, made.text
        draft = await make(api, node, "Scratch")
        assert (
            await api.put(f"/experiments/{draft}/collaborators/{bob}", headers=ALICE)
        ).status_code in (200, 201)
        async with httpx.AsyncClient(base_url=base, timeout=10) as http:
            alice: list[str] = []
            heard: list[str] = []
            async with (
                http.stream("GET", "/files?watch", headers=ALICE) as a,
                http.stream("GET", "/files?watch", headers=BOB) as b,
            ):
                readers = [
                    asyncio.create_task(events(a, alice)),
                    asyncio.create_task(events(b, heard)),
                ]
                before = await say(api, draft, "Before")
                async with asyncio.timeout(10):
                    while not any(before["id"] in line for line in heard):
                        await asyncio.sleep(0.02)
                # The grant goes; Bob is still listed on the draft, on a stream already open.
                revoked = await api.delete(f"/access/grants/{made.json()['id']}", headers=ALICE)
                assert revoked.status_code == 200, revoked.text
                after = await say(api, draft, "After")
                async with asyncio.timeout(10):
                    while not any(after["id"] in line for line in alice):
                        await asyncio.sleep(0.02)
                await asyncio.sleep(0.2)
                for reader in readers:
                    reader.cancel()
    comments_heard = [line for line in heard if '"op":"comment"' in line]
    assert len(comments_heard) == 1 and before["id"] in comments_heard[0]


async def test_an_edit_names_the_text_it_replaces(api):
    node = await etch(api)
    exp = await make(api, node, "Sweep", status="shared")
    said = await say(api, exp, "Rate 410", headers=BOB)
    at = f"/comments/{said['id']}"
    # Two tabs open the same comment; the first saves.
    first = await api.patch(at, headers=BOB, json={"body": "Rate 420", "editedAt": None})
    assert first.status_code == 200, first.text
    # The second still has the text it opened: refused, and the first save stays.
    stale = await api.patch(at, headers=BOB, json={"body": "Rate 415", "editedAt": None})
    assert stale.status_code == 409 and stale.json()["changed"] is True
    (thread,) = await threads(api, exp)
    assert thread["body"] == "Rate 420"
    # Saving from the text it has now goes through.
    again = await api.patch(
        at, headers=BOB, json={"body": "Rate 415", "editedAt": first.json()["editedAt"]}
    )
    assert again.status_code == 200 and again.json()["body"] == "Rate 415"
    # An edit that doesn't say what it edited is refused, not applied.
    blind = await api.patch(at, headers=BOB, json={"body": "Rate 999"})
    assert blind.status_code == 400 and "editedAt" in blind.json()["error"]


async def test_every_conclusion_shows_past_the_proposal_list_cap(api, database):
    node = await etch(api)
    exp = await make(api, node, "Sweep", status="shared")
    thread = await say(api, exp, "Rate?", headers=BOB)
    made = await api.post(
        f"/comments/{thread['id']}/conclusion", headers=BOB, json={"text": "Rate holds."}
    )
    assert made.status_code == 201, made.text
    # 250 newer proposals from the same Experiment, none of them a conclusion.
    async with await psycopg.AsyncConnection.connect(database, autocommit=True) as conn:
        await conn.execute(
            """
            INSERT INTO proposals (id, workspace_id, node_id, path, author_type, author_id,
                                   blob_sha256, size, mime, experiment_id, note, updated_at)
            SELECT gen_random_uuid(), workspace_id, node_id, 'filler/' || g || '.md', author_type,
                   author_id, blob_sha256, size, mime, experiment_id, '', now() + g * interval '1 ms'
            FROM proposals, generate_series(1, 250) g WHERE id = %s""",
            (made.json()["id"],),
        )
    (listed,) = await threads(api, exp)
    assert [c["id"] for c in listed["conclusions"]] == [made.json()["id"]]


async def test_a_conclusion_made_meanwhile_by_another_thread_is_never_replaced(api, monkeypatch):
    from api_py import proposals as proposals_module

    node = await etch(api)
    exp = await make(api, node, "Sweep", status="shared")
    first = await say(api, exp, "Rate?", headers=BOB)
    second = await say(api, exp, "Uniformity?", headers=BOB)
    one = await api.post(
        f"/comments/{first['id']}/conclusion", headers=BOB, json={"text": "Rate holds."}
    )
    assert one.status_code == 201, one.text

    # Both requests checked before either committed, so the check finds nothing.
    async def raced(*_args, **_kwargs):
        return None

    async def free(*_args, **_kwargs):
        return True

    monkeypatch.setattr(proposals_module, "open_by", raced)
    monkeypatch.setattr(proposals_module, "path_free", free)
    two = await api.post(
        f"/comments/{second['id']}/conclusion", headers=BOB, json={"text": "Uniform."}
    )
    monkeypatch.undo()
    assert two.status_code == 409 and "openProposal" in two.json()
    kept = (await api.get(f"/proposals/{one.json()['id']}", headers=ALICE)).json()
    assert kept["commentId"] == first["id"] and kept["sha256"] == one.json()["sha256"]
