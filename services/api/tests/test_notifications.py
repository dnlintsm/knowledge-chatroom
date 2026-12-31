"""Notifications (notifications.py): what happened that involves you, for the bell.

Needs TEST_DATABASE_URL; proposals, the change stream and pipelines need
S3_ENDPOINT too, as test_files.py.
"""

from __future__ import annotations

import asyncio
import uuid

import anyio
import psycopg
import pytest
from support import (
    ALICE,
    BOB,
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
from test_announcements import listening
from test_chat_shares import answer, ask, replaces, save, share
from test_files import S3_ENDPOINT, s3, served
from test_pipelines import key, make
from test_proposals import node_bob_views

from api import db, notifications

pytestmark = [
    pytest.mark.skipif(not URL, reason="needs TEST_DATABASE_URL"),
    pytest.mark.anyio,
]
needs_s3 = pytest.mark.skipif(not S3_ENDPOINT, reason="needs S3_ENDPOINT")

CAROL = user("kc|carol", "Carol")
DAVE = user("kc|dave", "Dave")
HEARD = 'data: {"op":"notification"}'


@pytest.fixture
async def api(database):
    async with Client(database, SECRET) as (client, _app):
        yield client


@pytest.fixture
async def files(database):
    async with Client(database, SECRET, s3=s3()) as (client, _app):
        await client.get("/access", headers=ALICE)  # the first to sign in owns the workspace
        yield client


async def bell(api, who=BOB, **params) -> dict:
    found = await api.get("/notifications", headers=who, params=params)
    assert found.status_code == 200, found.text
    return found.json()


async def unread(api, who=BOB) -> int:
    return (await bell(api, who))["unread"]


def shown(*lines: dict) -> dict:
    return {"items": [{"id": n["id"], "revision": n["revision"]} for n in lines]}


async def read(api, *lines: dict, who=BOB) -> int:
    marked = await api.post("/notifications/read", headers=who, json=shown(*lines))
    assert marked.status_code == 200, marked.text
    return marked.json()["unread"]


async def shared(api, who, chat: str, people, groups=(), name: str = "Etch rate", **body) -> dict:
    """Shares a chat, made first unless it is there."""
    if (await api.get(f"/chats/{chat}/share", headers=who)).status_code == 404:
        await save(api, who, chat, ask("Rate?"), answer("8%."), name=name)
    made = await share(api, who, chat, people, groups, **body)
    assert made.status_code == 200, made.text
    return made.json()


async def test_a_shared_chat_tells_who_can_open_it(api):
    bob, carol = await join(api, ALICE, BOB, CAROL)
    assert await bell(api) == {"notifications": [], "nextCursor": None, "unread": 0}
    made = await shared(api, ALICE, "t1", [bob])
    alice = await signed_in_id(api, ALICE, ALICE)
    page = await bell(api)
    [line] = page["notifications"]
    assert page["unread"] == 1
    workspace = line.pop("workspace")
    assert (workspace["id"], set(workspace)) == (DEFAULT_WS, {"id", "slug", "name"})
    assert {k: line[k] for k in line if k not in ("id", "at")} == {
        "revision": 1,
        "kind": "chat_share",
        "events": 1,
        "read": False,
        "by": {"id": alice, "name": "Alice"},
        "sharedChat": {"id": made["id"], "title": "Etch rate"},
        "proposal": None,
    }
    # Not the one who shared it, nor anyone else.
    assert await unread(api, ALICE) == await unread(api, CAROL) == 0

    # Changing its people tells the new ones; updating the copy tells nobody.
    await shared(api, ALICE, "t1", [bob, carol], version=None)
    assert (await unread(api), await unread(api, CAROL)) == (1, 1)
    await save(api, ALICE, "t1", ask("Rate?"), answer("8%."), ask("Sure?"), run="r2")
    await shared(api, ALICE, "t1", [bob, carol])
    [still] = (await bell(api))["notifications"]
    assert (still["id"], still["revision"]) == (line["id"], 1)

    # Taken off it, the line and its count are gone; stopped, everyone's are.
    await shared(api, ALICE, "t1", [carol], version=None)
    assert await bell(api) == {"notifications": [], "nextCursor": None, "unread": 0}
    # Shared again before they read it: the same line, with both.
    await shared(api, ALICE, "t1", [bob, carol], version=None)
    [again] = (await bell(api))["notifications"]
    assert (again["id"], again["events"], again["revision"]) == (line["id"], 2, 2)
    assert (await api.delete("/chats/t1/share", headers=ALICE)).status_code == 200
    assert await unread(api) == await unread(api, CAROL) == 0


async def test_a_group_and_a_person_named_twice_get_one_line(api):
    [bob] = await join(api, ALICE, BOB)

    async def group(name: str, parent: str | None) -> str:
        body = {"parentId": parent, "name": name}
        return (await api.post("/access/groups", headers=ALICE, json=body)).json()["id"]

    fab = await group("Fab", None)
    etch = await group("Etch", fab)
    alice = await signed_in_id(api, ALICE, ALICE)
    for member in (alice, bob):
        await api.put(f"/access/groups/{etch}/members/{member}", headers=ALICE)
    await shared(api, ALICE, "t1", [bob], [fab, etch])
    [line] = (await bell(api))["notifications"]
    assert line["events"] == 1 and await unread(api, ALICE) == 0
    # Still in it through the group: nothing new for them.
    await shared(api, ALICE, "t1", [], [fab], version=None)
    assert (await bell(api))["notifications"] == [line]
    # Out of the group, out of the list.
    await api.delete(f"/access/groups/{etch}/members/{bob}", headers=ALICE)
    assert await unread(api) == 0


async def test_leaving_the_workspace_takes_its_lines_and_archiving_hides_them(api):
    [bob] = await join(api, ALICE, BOB)
    lab = (await api.post("/workspaces", headers=ALICE, json={"name": "Lab"})).json()["id"]
    await join(api, ALICE, BOB, ws=lab)
    there = {**ALICE, WS_HEADER: lab}
    await shared(api, ALICE, "t1", [bob], name="Here")
    await shared(api, there, "t2", [bob], name="There")
    # From both, whichever they are in.
    lines = (await bell(api))["notifications"]
    assert [(n["sharedChat"]["title"], n["workspace"]["id"]) for n in lines] == [
        ("There", lab),
        ("Here", DEFAULT_WS),
    ]
    out = await api.delete(f"/workspaces/{DEFAULT_WS}/members/{bob}", headers=ALICE)
    assert out.status_code == 200
    # In no workspace the request could name but Lab, and without naming it.
    page = await bell(api)
    assert ([n["sharedChat"]["title"] for n in page["notifications"]], page["unread"]) == (
        ["There"],
        1,
    )
    archived = await api.patch(f"/workspaces/{lab}", headers=ALICE, json={"status": "archived"})
    assert archived.status_code == 200, archived.text
    assert await unread(api) == 0


async def test_marking_names_what_was_on_screen(api, database):
    bob, carol = await join(api, ALICE, BOB, CAROL)
    first = await shared(api, ALICE, "t0", [bob], name="Chat 0")
    for n in range(1, 25):
        await shared(api, ALICE, f"t{n}", [bob], name=f"Chat {n}")
    page = await bell(api)
    assert (len(page["notifications"]), page["unread"]) == (20, 25)
    rest = await bell(api, cursor=page["nextCursor"])
    assert (len(rest["notifications"]), rest["unread"], rest["nextCursor"]) == (5, 25, None)
    seen = [*page["notifications"], *rest["notifications"]]
    assert [n["sharedChat"]["title"] for n in seen] == [f"Chat {n}" for n in range(24, -1, -1)]
    assert seen[-1]["sharedChat"]["id"] == first["id"]

    # Something is added to one of the 20 before they are marked: it stays, with the other 5.
    await shared(api, ALICE, "t10", [carol], version=None)
    await shared(api, ALICE, "t10", [bob], version=None)
    assert await read(api, *page["notifications"]) == 6
    now = await bell(api)
    assert [n["sharedChat"]["title"] for n in now["notifications"] if not n["read"]][0] == "Chat 10"
    assert await read(api, *page["notifications"]) == 6  # A second time changes nothing.
    assert await read(api, now["notifications"][0]) == 5

    # Read, the next event is a line of its own.
    await shared(api, ALICE, "t10", [carol], version=None)
    await shared(api, ALICE, "t10", [bob], version=None)
    lines = (await bell(api))["notifications"]
    about = [n for n in lines if n["sharedChat"]["title"] == "Chat 10"]
    assert [(n["read"], n["events"]) for n in about] == [(False, 1), (True, 2)]

    # Someone else's line isn't marked by its id.
    assert await read(api, about[0], who=ALICE) == 0
    assert await unread(api) == 6


async def test_an_empty_page_still_counts(api):
    [bob] = await join(api, ALICE, BOB)
    await shared(api, ALICE, "t1", [bob])
    long_ago = f"2020-01-01 00:00:00+00|{uuid.uuid4()}"
    assert await bell(api, cursor=long_ago) == {
        "notifications": [],
        "nextCursor": None,
        "unread": 1,
    }


async def test_what_commits_after_the_list_was_read_stays_unread(api, database):
    """Its time is when its transaction started, before the list was read."""
    [bob] = await join(api, ALICE, BOB)
    late = (await shared(api, ALICE, "t1", [bob]))["id"]
    await shared(api, ALICE, "t2", [bob])
    [_, line] = (await bell(api))["notifications"]
    await read(api, line)
    async with await psycopg.AsyncConnection.connect(database) as other:
        await other.execute("SELECT notify_chat_shared(%s, '{}')", (late,))
        page = await bell(api)
        assert page["unread"] == 1
        marked: list[int] = []

        async def mark():
            marked.append(await read(api, *page["notifications"]))

        async with anyio.create_task_group() as tasks:
            tasks.start_soon(mark)
            await other.commit()
    assert await unread(api) == 1


async def test_two_at_once_make_one_line_counting_both(api, database):
    [bob] = await join(api, ALICE, BOB)
    made = (await shared(api, ALICE, "t1", [bob]))["id"]
    await read(api, *(await bell(api))["notifications"])
    async with (
        await psycopg.AsyncConnection.connect(database) as one,
        await psycopg.AsyncConnection.connect(database) as two,
    ):
        tell = "SELECT notify_chat_shared(%s, '{}')"
        await one.execute(tell, (made,))

        async def second():
            await two.execute(tell, (made,))
            await two.commit()

        async with anyio.create_task_group() as tasks:
            tasks.start_soon(second)
            await anyio.sleep(0.1)
            await one.commit()
    new = [n for n in (await bell(api))["notifications"] if not n["read"]]
    assert [(n["events"], n["revision"]) for n in new] == [(2, 2)]


async def test_what_fails_tells_nobody(api):
    bob, carol = await join(api, ALICE, BOB, CAROL)
    made = await shared(api, ALICE, "t1", [carol])
    refused = await share(
        api, ALICE, "t1", [bob], [str(uuid.uuid4())], replaces=replaces(made), version=None
    )
    assert refused.status_code == 400
    assert await unread(api) == 0


async def propose(api, node: str, path: str, who=BOB, content: bytes = b"new") -> dict:
    made = await api.put(f"/files/{path}?node={node}&propose", headers=who, content=content)
    assert made.status_code == 201, made.text
    return made.json()


async def decide(api, proposal: dict, decision: str, who=ALICE) -> None:
    done = await api.post(f"/proposals/{proposal['id']}/{decision}", headers=who)
    assert done.status_code == 200, done.text


@needs_s3
async def test_a_decided_proposal_tells_its_author(files):
    [bob] = await join(files, ALICE, BOB)
    node = await node_bob_views(files)
    accepted, rejected, own = [
        await propose(files, node, path) for path in ("a.md", "b.md", "c.md")
    ]
    await decide(files, accepted, "accept")
    await decide(files, rejected, "reject")
    await decide(files, own, "withdraw", BOB)
    # Your own, and one of Claude's you had it write: nobody to tell but who decided it.
    mine = await propose(files, node, "d.md", ALICE)
    await decide(files, mine, "accept")
    lines = (await bell(files))["notifications"]
    assert [n["proposal"] for n in lines] == [
        {
            "id": proposal["id"],
            "decision": decision,
            "author": "user",
            "path": path,
            "node": {"id": node, "name": "Etch"},
            "fileExists": exists,
        }
        for proposal, decision, path, exists in (
            (rejected, "rejected", "b.md", False),
            (accepted, "accepted", "a.md", True),
        )
    ]
    assert lines[0]["by"]["name"] == "Alice" and lines[0]["sharedChat"] is None
    assert await unread(files, ALICE) == 0

    # Claude's for Bob, decided by Alice, is Bob's to hear about.
    claude = await propose(files, node, "e.md", storage_token("kc|bob"))
    await decide(files, claude, "accept")
    [newest, *_] = (await bell(files))["notifications"]
    assert (newest["proposal"]["path"], newest["proposal"]["author"]) == ("e.md", "agent")

    # Without the node, nothing of it.
    grants = (await files.get(f"/access/grants?node={node}", headers=ALICE)).json()["grants"]
    [his] = [g for g in grants if g.get("principalId") == bob]
    gone = await files.delete(f"/access/grants/{his['id']}", headers=ALICE)
    assert gone.status_code == 200, gone.text
    assert await bell(files) == {"notifications": [], "nextCursor": None, "unread": 0}


@needs_s3
async def test_a_deleted_node_takes_its_lines(files):
    await join(files, ALICE, BOB)
    node = await node_bob_views(files)
    await decide(files, await propose(files, node, "a.md"), "accept")
    assert await unread(files) == 1
    gone = await files.delete(f"/nodes/{node}", headers=ALICE)
    assert gone.status_code == 200, gone.text
    assert await unread(files) == 0


async def test_only_signed_in_people_and_what_the_requests_take(api):
    [bob] = await join(api, ALICE, BOB)
    await shared(api, ALICE, "t1", [bob])
    [line] = (await bell(api))["notifications"]
    for method, path in (("GET", "/notifications"), ("POST", "/notifications/read")):
        assert (await api.request(method, path, json={"items": []})).status_code == 401
        refused = await api.request(method, path, headers=storage_token("kc|bob"), json=shown(line))
        assert (refused.status_code, refused.json()) == (
            403,
            {"error": notifications.NOT_FOR_CLAUDE},
        )
    item = shown(line)["items"][0]
    for body in (
        None,
        {},
        [],
        {"items": {}},
        {"items": [None]},
        {"items": [{**item, "id": "x"}]},
        {"items": [{**item, "revision": 0}]},
        {"items": [{**item, "revision": True}]},
        {"items": [{**item, "revision": 2**31}]},
        {"items": [item] * (notifications.MAX_MARKED + 1)},
    ):
        bad = await api.post("/notifications/read", headers=BOB, json=body)
        assert bad.status_code == 400, body
    for query in (
        "limit=0000000101",
        "limit=" + "9" * 5000,
        "limit=0",
        "limit=101",
        "limit=x",
        "cursor=x",
        "cursor=2026-01-01|x",
    ):
        assert (await api.get(f"/notifications?{query}", headers=BOB)).status_code == 400, query
    assert (await api.get("/notifications/read", headers=BOB)).status_code == 405
    assert (await api.post("/notifications", headers=BOB)).status_code == 405
    assert (await api.get("/notifications/x", headers=BOB)).status_code == 404
    listed = await api.get("/notifications", headers=BOB)
    assert listed.headers["cache-control"] == "no-store" and listed.json()["unread"] == 1
    empty = await api.post("/notifications/read", headers=BOB, json={"items": []})
    assert empty.json() == {"unread": 1}


@needs_s3
async def test_a_pipeline_reads_none(database):
    async with Client(database, SECRET, s3=s3(), pipelines=True) as (api, _app):
        await join(api, ALICE)
        secret = (await make(api))["key"]["secret"]
        for method, path in (("GET", "/notifications"), ("POST", "/notifications/read")):
            refused = await api.request(method, path, headers=key(secret), json={"items": []})
            assert refused.status_code in (401, 403), refused.text


@needs_s3
async def test_the_stream_reaches_only_that_person_in_any_workspace(database):
    async with Client(database, SECRET, s3=s3()) as (api, app), served(app) as base:
        bob, dave = await join(api, ALICE, BOB, DAVE)
        await join(api, ALICE, CAROL)
        lab = (await api.post("/workspaces", headers=BOB, json={"name": "Lab"})).json()["id"]
        async with listening(
            base,
            (BOB, lab),
            (BOB, DEFAULT_WS),
            (ALICE, DEFAULT_WS),
            (CAROL, DEFAULT_WS),
            (storage_token("kc|bob"), DEFAULT_WS),
        ) as heard:

            async def until(count: int):
                async with asyncio.timeout(10):
                    while [lines.count(HEARD) for lines in heard[:2]] != [count, count]:
                        await asyncio.sleep(0.02)

            await shared(api, ALICE, "t1", [bob])
            await until(1)
            await read(api, *(await bell(api))["notifications"])
            await until(2)  # Their other tabs.
            await shared(api, ALICE, "t1", [dave], version=None)
            await until(3)  # The line is gone.
            await asyncio.sleep(0.2)
            assert [lines.count(HEARD) for lines in heard] == [3, 3, 0, 0, 0]


@needs_s3
async def test_a_change_of_access_tells_its_readers_to_look_again(database):
    """Their list may be open, in another workspace."""
    async with Client(database, SECRET, s3=s3()) as (api, app), served(app) as base:
        await api.get("/access", headers=ALICE)  # the first to sign in owns the workspace
        lab = (await api.post("/workspaces", headers=ALICE, json={"name": "Lab"})).json()["id"]
        [bob, _carol] = await join(api, ALICE, BOB, CAROL, ws=lab)
        own = (await api.post("/workspaces", headers=BOB, json={"name": "Own"})).json()["id"]
        there = {**ALICE, WS_HEADER: lab}
        bobs = {**BOB, WS_HEADER: lab}

        async def change(method: str, path: str, **body) -> dict:
            done = await api.request(method, path, headers=there, json=body or None)
            assert done.status_code in (200, 201, 204), done.text
            return done.json() if done.content else {}

        async def group(name: str, parent: str | None = None) -> str:
            made = await change("POST", "/access/groups", parentId=parent, name=name)
            return made["id"]

        async def node(name: str, above: str | None = None) -> tuple[str, str]:
            """A node with a proposal of Bob's accepted, and the grant, on it or `above`, he sees it with."""
            made = (await change("POST", "/nodes", parentId=above, name=name))["id"]
            grant = {"principalType": "user", "principalId": bob, "role": "viewer"}
            given = await change("POST", "/access/grants", node=above or made, **grant)
            await decide(api, await propose(api, made, "a.md", bobs), "accept", there)
            return made, given["id"]

        fab = await group("Fab")
        etch = await group("Etch", fab)
        await change("PUT", f"/access/groups/{etch}/members/{bob}")
        await shared(api, there, "t1", [], [fab])
        area = (await change("POST", "/nodes", parentId=None, name="Area"))["id"]
        hidden, _ = await node("Hidden", area)
        _, grant = await node("Granted")
        deleted, _ = await node("Deleted")
        await node("Left")
        assert await unread(api) == 5

        async with listening(base, (BOB, own), (CAROL, lab)) as heard:

            async def leaves(count: int, *request, **body):
                before = heard[0].count(HEARD)
                await change(*request, **body)
                async with asyncio.timeout(10):
                    while heard[0].count(HEARD) == before:
                        await asyncio.sleep(0.02)
                assert await unread(api) == count, request

            member = f"/access/groups/{etch}/members/{bob}"
            await leaves(4, "DELETE", member)
            await leaves(5, "PUT", member)
            await leaves(4, "DELETE", f"/access/groups/{fab}")
            await leaves(3, "PUT", f"/nodes/{hidden}/restriction", restricted=True)
            await leaves(2, "DELETE", f"/access/grants/{grant}")
            await leaves(1, "DELETE", f"/nodes/{deleted}")
            await leaves(0, "PATCH", f"/workspaces/{lab}", status="archived")
            await leaves(1, "PATCH", f"/workspaces/{lab}", status="active")
            await leaves(0, "DELETE", f"/workspaces/{lab}/members/{bob}")
            # Carol has no line that any of it could concern.
            assert heard[1].count(HEARD) == 0


async def test_row_security_shows_and_changes_only_your_own(api, database):
    bob, carol = await join(api, ALICE, BOB, CAROL)
    made = (await shared(api, ALICE, "t1", [bob]))["id"]

    async def as_(user_id: str, query: str, params=()) -> list | int:
        async with (
            await psycopg.AsyncConnection.connect(database) as conn,
            conn.transaction(force_rollback=True),
        ):
            await conn.execute(f"SET LOCAL ROLE {db.APP_ROLE}")
            await conn.execute("SELECT set_config('app.user_id', %s, true)", (user_id,))
            cur = await conn.execute(query, params)
            return await cur.fetchall() if cur.description else cur.rowcount

    assert len(await as_(bob, "SELECT id FROM notifications")) == 1
    assert await as_(carol, "SELECT id FROM notifications") == []
    assert await as_(carol, "UPDATE notifications SET read_at = now()") == 0
    for query in (
        "UPDATE notifications SET user_id = %s",
        """INSERT INTO notifications (user_id, kind, workspace_id, share_id)
           SELECT %s, kind, workspace_id, share_id FROM notifications""",
    ):
        with pytest.raises(psycopg.errors.InsufficientPrivilege):
            await as_(bob, query, (carol,))
    with pytest.raises(psycopg.errors.InsufficientPrivilege):
        await as_(bob, "DELETE FROM notifications")
    # Who a chat is shared with is only its owner's to ask.
    asked = "SELECT chat_share_readers(%s, %s)"
    assert await as_(carol, asked, (made, carol)) == []


async def test_old_ones_are_deleted(api, database):
    [bob] = await join(api, ALICE, BOB)
    for n in range(4):
        await shared(api, ALICE, f"t{n}", [bob], name=f"Chat {n}")
    async with await psycopg.AsyncConnection.connect(database, autocommit=True) as conn:
        for title, at, read_at in (
            ("Chat 0", 91, None),
            ("Chat 1", 89, None),
            ("Chat 2", 89, 31),
            ("Chat 3", 89, 29),
        ):
            await conn.execute(
                """
                UPDATE notifications SET at = now() - make_interval(days => %s),
                  read_at = now() - make_interval(days => %s)
                WHERE share_id = (SELECT id FROM chat_shares WHERE title = %s)""",
                (at, read_at, title),
            )
        await conn.execute(notifications.FORGET_OLD)
    left = [n["sharedChat"]["title"] for n in (await bell(api))["notifications"]]
    assert sorted(left) == ["Chat 1", "Chat 3"]
