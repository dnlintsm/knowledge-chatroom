"""Shared copies of chats (chat_shares.py), against a real, migrated Postgres (TEST_DATABASE_URL)."""

from __future__ import annotations

import anyio
import httpx
import psycopg
import pytest
from psycopg.types.json import Jsonb
from support import (
    ALICE,
    BOB,
    DEFAULT_WS,
    SECRET,
    URL,
    WS_HEADER,
    Client,
    join,
    storage_token,
    user,
)

from api import chat_shares, db
from api.chat_shares import shared_messages, shared_version

pytestmark = [pytest.mark.anyio]
needs_database = pytest.mark.skipif(not URL, reason="TEST_DATABASE_URL is not set")
CAROL = user("kc|carol", "Carol")


def ask(text: str, **extra) -> dict:
    return {"id": "u", "role": "user", "content": text, **extra}


def answer(text: str = "", *tools: str) -> dict:
    calls = [
        {"id": f"c{n}", "type": "function", "function": {"name": name, "arguments": '{"path":"secret.md"}'}}
        for n, name in enumerate(tools)
    ]  # fmt: skip
    return {"id": "a", "role": "assistant", "content": text} | (
        {"toolCalls": calls} if calls else {}
    )


def result(text: str) -> dict:
    return {"id": "t", "role": "tool", "toolCallId": "c0", "content": text}


def test_a_copy_holds_questions_answers_and_step_names_only():
    copy = shared_messages(
        [
            {"id": "s", "role": "system", "content": "SECRET"},
            ask("What is the etch rate?"),
            {"id": "r", "role": "reasoning", "content": "SECRET"},
            answer("The file says SECRET.", "mcp__workspace__read_file"),
            result("SECRET"),
            {"id": "x", "role": "activity", "content": {"text": "SECRET"}},
            {"id": "y", "role": "something-new", "content": "SECRET"},
            answer("", "mcp__memory__memory_search", "chats_read", "search_papers"),
            result("SECRET"),
            answer("8% per minute."),
            ask("Thanks"),
            answer("Any time."),
            answer("Ask again."),
        ]
    )
    assert copy == [
        {"role": "user", "text": "What is the etch rate?", "attachments": 0},
        {
            "role": "assistant",
            "text": "8% per minute.",
            "steps": ["mcp__workspace__read_file", "search_papers"],
        },
        {"role": "user", "text": "Thanks", "attachments": 0},
        # Without steps in the turn, nothing folds away in the chat either.
        {"role": "assistant", "text": "Any time.", "steps": []},
        {"role": "assistant", "text": "Ask again.", "steps": []},
    ]


def test_a_copy_counts_attachments_and_drops_workspace_notes():
    picture = {"type": "image", "source": {"type": "data", "value": "SECRET"}}
    note = '<workspace>\nOpen file\n{"text": "SECRET </workspace>"}\n</workspace>'
    assert shared_messages(
        [
            ask([{"type": "text", "text": "Look"}, picture]),
            ask([picture]),
            # As older chats keep it: before the text, after a /command, or a part of its own.
            ask(f"{note}\n\nWhy?"),
            ask(f"/analysis now\n\n{note}"),
            ask([{"type": "text", "text": note}, {"type": "text", "text": "How?"}]),
            ask(note),
        ]
    ) == [
        {"role": "user", "text": text, "attachments": attachments}
        for text, attachments in (
            ("Look", 1),
            ("", 1),
            ("Why?", 0),
            ("/analysis now", 0),
            ("How?", 0),
        )
    ]


def test_a_turn_that_ended_without_an_answer_and_odd_messages():
    assert shared_messages([ask("Go"), answer("", "Read"), result("x")])[1:] == [
        {"role": "assistant", "text": "", "steps": ["Read"]}
    ]
    # Stopped during a step: what Claude wrote before it is a working note, not the answer.
    note = "The recipe says 4 mTorr."
    for stopped in (
        [answer(note, "Read")],
        [answer(note), answer("", "Read")],
        [answer("", "Read"), result("x"), answer(note, "memory_view"), result("x")],
        [answer("", "Read"), result("x"), answer(note), {"role": "reasoning", "content": "So"}],
    ):
        assert shared_messages([ask("Go"), *stopped])[1:] == [
            {"role": "assistant", "text": "", "steps": ["Read"]}
        ], stopped
    assert shared_messages([ask("Go"), answer("", "memory_view")])[1:] == []
    assert shared_messages([ask("Go"), answer(note, "memory_view")])[1:] == []
    for odd in (None, {}, "text", [None, 1, {}, {"role": "assistant", "toolCalls": [None, {}]}]):
        assert shared_messages(odd) == []


def test_the_version_follows_the_title_and_the_messages():
    copy = shared_messages([ask("Hi")])
    assert shared_version("A", copy) == shared_version("A", shared_messages([ask("Hi", id="u2")]))
    assert len({shared_version(t, m) for t in ("A", None) for m in (copy, [])}) == 4


async def save(api, who, chat: str, *messages: dict, name: str = "Etch rate", run: str = "r1"):
    saved = await api.post(
        f"/chats/{chat}/runs",
        headers=who,
        json={
            "agentId": "default",
            "runId": run,
            "events": [],
            "messages": [*messages],
            "name": name,
        },
    )
    assert saved.status_code == 201, saved.text


def replaces(share: dict | None) -> dict | None:
    return {"id": share["id"], "revision": share["revision"]} if share else None


async def share(api, who, chat: str, users=(), groups=(), **body):
    """Shares what the owner sees now, as the dialog does; `body` replaces what it sends."""
    now = (await api.get(f"/chats/{chat}/share", headers=who)).json()
    sent = {
        "replaces": replaces(now["share"]),
        "version": now["preview"]["version"],
        "users": list(users),
        "groups": list(groups),
        **body,
    }
    return await api.put(f"/chats/{chat}/share", headers=who, json=sent)


async def titles(api, who) -> list[str]:
    return [c["title"] for c in (await api.get("/shared-chats", headers=who)).json()["chats"]]


@needs_database
async def test_sharing_updating_and_stopping(api):
    bob, carol = await join(api, ALICE, BOB, CAROL)
    await save(api, ALICE, "t1", ask("Rate?"), answer("8%."))
    before = (await api.get("/chats/t1/share", headers=ALICE)).json()
    assert before["share"] is None
    assert [m["text"] for m in before["preview"]["messages"]] == ["Rate?", "8%."]
    assert not (await api.get("/chats", headers=ALICE)).json()["threads"][0]["shared"]

    made = await share(api, ALICE, "t1", [bob])
    assert made.status_code == 200, made.text
    got = made.json()
    assert (got["revision"], got["users"], got["groups"]) == (1, [{"id": bob, "name": "Bob"}], [])
    assert got["version"] == before["preview"]["version"]
    assert (await api.get("/chats", headers=ALICE)).json()["threads"][0]["shared"]

    listed = (await api.get("/shared-chats", headers=BOB)).json()
    assert listed["nextCursor"] is None and len(listed["chats"]) == 1
    chat = listed["chats"][0]
    assert (chat["id"], chat["title"], chat["owner"]["name"]) == (got["id"], "Etch rate", "Alice")
    path = f"/shared-chats/{got['id']}"
    opened = (await api.get(path, headers=BOB)).json()
    assert opened == {"chat": chat, "messages": before["preview"]["messages"]}
    # The owner opens the link too, but it isn't in their own list. Nobody else does.
    assert (await api.get(path, headers=ALICE)).json() == opened
    assert await titles(api, ALICE) == [] and await titles(api, CAROL) == []
    refused = await api.get(path, headers=CAROL)
    missing = await api.get(f"/shared-chats/{bob}", headers=CAROL)
    assert refused.status_code == missing.status_code == 404 and refused.json() == missing.json()
    # The copy gives nothing of the chat itself.
    for sub in ("", "/runs", "/share", "/run-metadata"):
        assert (await api.get(f"/chats/t1{sub}", headers=BOB)).status_code == 404, sub
    assert (await api.delete("/chats/t1/share", headers=BOB)).status_code == 404

    # Later messages, and a new name, wait for an update.
    await save(api, ALICE, "t1", ask("Rate?"), answer("8%."), ask("Sure?"), run="r2")
    await api.patch("/chats/t1", headers=ALICE, json={"name": "Private"})
    assert (await api.get(path, headers=BOB)).json() == opened
    # Changing who has it leaves the copy as it was.
    moved = await share(api, ALICE, "t1", [carol], version=None)
    assert (moved.json()["revision"], moved.json()["updatedAt"]) == (2, got["updatedAt"])
    assert (await api.get(path, headers=BOB)).status_code == 404
    assert (await api.get(path, headers=CAROL)).json() == opened
    assert (await share(api, ALICE, "t1", [carol])).status_code == 200
    updated = (await api.get(path, headers=CAROL)).json()
    assert updated["chat"]["title"] == "Private" and len(updated["messages"]) == 3

    assert (await api.delete("/chats/t1/share", headers=ALICE)).json() == {"deleted": got["id"]}
    assert (await api.delete("/chats/t1/share", headers=ALICE)).status_code == 404
    assert (await api.get(path, headers=CAROL)).status_code == 404
    assert (await api.get("/chats/t1", headers=ALICE)).status_code == 200


@needs_database
async def test_only_what_was_previewed_is_shared(api):
    [bob] = await join(api, ALICE, BOB)
    await save(api, ALICE, "t1", ask("Rate?"), answer("8%."))
    seen = (await api.get("/chats/t1/share", headers=ALICE)).json()["preview"]["version"]
    await save(api, ALICE, "t1", ask("Rate?"), answer("8%."), ask("My salary?"), run="r2")
    stale = await share(api, ALICE, "t1", [bob], version=seen)
    assert (stale.status_code, stale.json()["changed"]) == (409, True)
    assert await titles(api, BOB) == []
    # A share made, or changed, in another tab isn't replaced by one that didn't see it.
    first = (await share(api, ALICE, "t1", [bob])).json()
    assert (await share(api, ALICE, "t1", [bob], replaces=None)).status_code == 409
    second = (await share(api, ALICE, "t1", [bob], version=None)).json()
    assert (second["id"], second["revision"]) == (first["id"], 2)
    old = replaces(first)
    assert (await share(api, ALICE, "t1", [bob], replaces=old)).status_code == 409
    await api.delete("/chats/t1/share", headers=ALICE)
    assert (await share(api, ALICE, "t1", [bob], replaces=replaces(second))).status_code == 409


@needs_database
async def test_people_picked_for_a_stopped_share_dont_get_the_next_one(api):
    """Its revisions start over, so a tab open since before it names another share."""
    bob, carol = await join(api, ALICE, BOB, CAROL)
    await save(api, ALICE, "t1", ask("Rate?"), answer("8%."))
    before = (await share(api, ALICE, "t1", [bob])).json()
    await api.delete("/chats/t1/share", headers=ALICE)
    await save(api, ALICE, "t1", ask("Rate?"), answer("8%."), ask("My salary?"), run="r2")
    again = (await share(api, ALICE, "t1", [bob])).json()
    assert again["revision"] == before["revision"]
    stale = await share(api, ALICE, "t1", [carol], replaces=replaces(before), version=None)
    assert (stale.status_code, stale.json()["changed"]) == (409, True)
    assert await titles(api, CAROL) == []
    now = (await api.get("/chats/t1/share", headers=ALICE)).json()["share"]
    assert now == again


@needs_database
async def test_two_first_shares_at_once_make_one(api):
    [bob] = await join(api, ALICE, BOB)
    await save(api, ALICE, "t1", ask("Rate?"), answer("8%."))
    version = (await api.get("/chats/t1/share", headers=ALICE)).json()["preview"]["version"]
    answers: list[int] = []

    async def one():
        sent = {"replaces": None, "version": version, "users": [bob], "groups": []}
        answers.append((await api.put("/chats/t1/share", headers=ALICE, json=sent)).status_code)

    async with anyio.create_task_group() as tasks:
        for _ in range(4):
            tasks.start_soon(one)
    assert sorted(answers) == [200, 409, 409, 409]


@needs_database
async def test_groups_share_with_their_sub_groups(api):
    [bob] = await join(api, ALICE, BOB)

    async def group(name: str, parent: str | None) -> str:
        made = await api.post(
            "/access/groups", headers=ALICE, json={"parentId": parent, "name": name}
        )
        return made.json()["id"]

    fab = await group("Fab", None)
    etch = await group("Etch", fab)
    litho = await group("Litho", fab)
    await api.put(f"/access/groups/{etch}/members/{bob}", headers=ALICE)
    await save(api, ALICE, "t1", ask("Rate?"), answer("8%."))
    assert (await share(api, ALICE, "t1", groups=[litho])).status_code == 200
    assert await titles(api, BOB) == []
    made = await share(api, ALICE, "t1", users=[bob], groups=[fab])
    assert made.json()["groups"] == [{"id": fab, "name": "Fab"}]
    # Named twice, listed once.
    assert await titles(api, BOB) == ["Etch rate"]
    assert (await share(api, ALICE, "t1", groups=[fab])).status_code == 200
    assert await titles(api, BOB) == ["Etch rate"]
    await api.delete(f"/access/groups/{etch}/members/{bob}", headers=ALICE)
    assert await titles(api, BOB) == []
    # Deleting a group takes it and its sub-groups off the share, which moves on once.
    listed = (await share(api, ALICE, "t1", groups=[etch, litho])).json()
    await save(api, ALICE, "t2", ask("Rate?"), answer("8%."))
    other = (await share(api, ALICE, "t2", [bob])).json()
    assert (await api.delete(f"/access/groups/{fab}", headers=ALICE)).status_code == 200
    now = (await api.get("/chats/t1/share", headers=ALICE)).json()["share"]
    assert (now["groups"], now["revision"]) == ([], listed["revision"] + 1)
    stale = await share(api, ALICE, "t1", [bob], replaces=replaces(listed), version=None)
    assert (stale.status_code, stale.json()["changed"]) == (409, True)
    # Still naming a deleted group is refused for that first.
    gone = await share(api, ALICE, "t1", [bob], [etch], replaces=replaces(listed), version=None)
    assert (gone.status_code, gone.json()) == (400, {"error": "Group not found"})
    assert (await api.get("/chats/t1/share", headers=ALICE)).json()["share"] == now
    assert await titles(api, BOB) == ["Etch rate"]
    # A share that didn't name them stays as it was.
    assert (await api.get("/chats/t2/share", headers=ALICE)).json()["share"] == other


async def blocked(watch: psycopg.AsyncConnection) -> None:
    """Waits until a query in this database waits for a lock."""
    query = """
        SELECT 1 FROM pg_stat_activity
        WHERE datname = current_database() AND wait_event_type = 'Lock'"""
    with anyio.fail_after(10):
        while not await (await watch.execute(query)).fetchone():
            await anyio.sleep(0.02)


@needs_database
@pytest.mark.parametrize("row_security", [True, False])
async def test_deleting_a_parent_group_waits_for_a_share_with_its_sub_groups(
    database, row_security, monkeypatch
):
    """Sharing holds the sub-groups by id; the deletion's cascade meets them as they were made."""
    async with (
        Client(database, SECRET) as (api, app),
        await psycopg.AsyncConnection.connect(database, autocommit=True) as watch,
    ):
        assert await app.state.storage_ready()
        app.state.storage.row_security = row_security
        await save(api, ALICE, "t1", ask("Rate?"), answer("8%."))
        fab, low, high = (f"{n}0000000-0000-4000-8000-000000000000" for n in (1, 2, 3))
        for gid, parent, name in ((fab, None, "Fab"), (high, fab, "Etch"), (low, fab, "Litho")):
            await watch.execute(
                "INSERT INTO groups (id, workspace_id, parent_id, name) VALUES (%s, %s, %s, %s)",
                (gid, DEFAULT_WS, parent, name),
            )
        hold, first_held, go_on = chat_shares._hold_audience, anyio.Event(), anyio.Event()

        async def pausing(conn, workspace_id, users, groups):
            await hold(conn, workspace_id, users, [low])
            first_held.set()
            await go_on.wait()
            await hold(conn, workspace_id, users, groups)

        monkeypatch.setattr(chat_shares, "_hold_audience", pausing)
        answers: dict[str, httpx.Response] = {}

        async def sharing():
            answers["share"] = await share(api, ALICE, "t1", groups=[low, high])

        async def deleting():
            answers["delete"] = await api.delete(f"/access/groups/{fab}", headers=ALICE)

        async with anyio.create_task_group() as tasks:
            tasks.start_soon(sharing)
            await first_held.wait()
            tasks.start_soon(deleting)
            await blocked(watch)
            go_on.set()
        assert [answers[k].status_code for k in ("share", "delete")] == [200, 200], answers
        now = (await api.get("/chats/t1/share", headers=ALICE)).json()["share"]
        assert (now["groups"], now["revision"]) == ([], 2)


@needs_database
async def test_deleting_a_group_waits_for_a_rename_without_a_deadlock(api, database):
    """A rename holds the group, then refers to the workspace in its audit entry."""
    made = await api.post("/access/groups", headers=ALICE, json={"parentId": None, "name": "Fab"})
    path = f"/access/groups/{made.json()['id']}"
    async with (
        await psycopg.AsyncConnection.connect(database) as other,
        await psycopg.AsyncConnection.connect(database, autocommit=True) as watch,
    ):
        await other.execute("UPDATE groups SET name = 'Etch'")
        answers: list[httpx.Response] = []

        async def deleting():
            answers.append(await api.delete(path, headers=ALICE))

        async with anyio.create_task_group() as tasks:
            tasks.start_soon(deleting)
            await blocked(watch)
            await other.execute(
                """
                INSERT INTO audit_log (workspace_id, actor_type, action)
                VALUES (%s, 'user', 'group.rename')""",
                (DEFAULT_WS,),
            )
            await other.commit()
        assert answers[0].status_code == 200, answers[0].text


@needs_database
async def test_leaving_the_workspace_closes_shares(api):
    bob, carol = await join(api, ALICE, BOB, CAROL)
    member = f"/workspaces/{DEFAULT_WS}/members"
    await save(api, BOB, "t1", ask("Rate?"), answer("8%."), name="From Bob")
    await save(api, ALICE, "t2", ask("Rate?"), answer("8%."), name="From Alice")
    path = f"/shared-chats/{(await share(api, BOB, 't1', [carol])).json()['id']}"
    given = (await share(api, ALICE, "t2", [bob, carol])).json()

    assert (await api.delete(f"{member}/{bob}", headers=ALICE)).status_code == 200
    assert (await api.get(path, headers=CAROL)).status_code == 404
    assert await titles(api, CAROL) == ["From Alice"]
    assert (await api.get("/shared-chats", headers=BOB)).status_code in (403, 404)
    left = (await api.get("/chats/t2/share", headers=ALICE)).json()["share"]
    assert [u["id"] for u in left["users"]] == [carol]
    # Back again: what they shared is theirs, what they were given is gone.
    back = {"userId": bob, "role": "member", "access": "none"}
    assert (await api.post(member, headers=ALICE, json=back)).status_code == 201
    assert sorted(await titles(api, CAROL)) == ["From Alice", "From Bob"]
    assert await titles(api, BOB) == []
    # Nor does a dialog open since before he left give it back.
    stale = await share(api, ALICE, "t2", [bob, carol], replaces=replaces(given), version=None)
    assert (stale.status_code, stale.json()["changed"]) == (409, True)
    assert await titles(api, BOB) == []


@needs_database
@pytest.mark.parametrize("row_security", [True, False])
@pytest.mark.parametrize(
    "meanwhile",
    ["DELETE FROM chat_shares", "UPDATE chat_shares SET revision = revision + 1"],
)
async def test_a_change_that_wins_the_race_is_not_overwritten(database, row_security, meanwhile):
    """The share is read before it is locked, so it can change or go in between."""
    async with (
        Client(database, SECRET) as (api, app),
        await psycopg.AsyncConnection.connect(database) as other,
        await psycopg.AsyncConnection.connect(database, autocommit=True) as watch,
    ):
        bob, carol = await join(api, ALICE, BOB, CAROL)
        assert await app.state.storage_ready()
        app.state.storage.row_security = row_security
        await save(api, ALICE, "t1", ask("Rate?"), answer("8%."))
        assert (await share(api, ALICE, "t1", [bob])).status_code == 200
        await other.execute(meanwhile)
        answers: list[httpx.Response] = []

        async def lose():
            answers.append(await share(api, ALICE, "t1", [carol]))

        async with anyio.create_task_group() as tasks:
            tasks.start_soon(lose)
            await blocked(watch)
            await other.commit()
        assert (answers[0].status_code, answers[0].json()["changed"]) == (409, True)
        now = (await api.get("/chats/t1/share", headers=ALICE)).json()["share"]
        if meanwhile.startswith("DELETE"):
            assert now is None
        else:
            assert (now["revision"], [u["id"] for u in now["users"]]) == (2, [bob])
        assert await titles(api, CAROL) == []


@needs_database
async def test_sharing_stopping_and_removals_at_once_dont_deadlock(api):
    bob, carol = await join(api, ALICE, BOB, CAROL)
    member = f"/workspaces/{DEFAULT_WS}/members"
    group = await api.post("/access/groups", headers=ALICE, json={"parentId": None, "name": "Fab"})
    back = {"userId": bob, "role": "member", "access": "none"}
    for n in range(8):
        chat = f"t{n}"
        await save(api, ALICE, chat, ask("Rate?"), answer("8%."))
        assert (await share(api, ALICE, chat, [bob, carol])).status_code == 200
        answers: list[httpx.Response] = []

        async def send(method: str, path: str, answers=answers):
            answers.append(await api.request(method, path, headers=ALICE))

        async def regroup(chat=chat, answers=answers):
            answers.append(await share(api, ALICE, chat, groups=[group.json()["id"]]))

        async with anyio.create_task_group() as tasks:
            tasks.start_soon(regroup)
            tasks.start_soon(send, "DELETE", f"{member}/{bob}")
            tasks.start_soon(send, "DELETE", f"/chats/{chat}/share" if n % 2 else f"/chats/{chat}")
        assert all(a.status_code in (200, 404, 409) for a in answers), [a.text for a in answers]
        assert (await api.post(member, headers=ALICE, json=back)).status_code == 201


@needs_database
async def test_a_share_stays_in_its_workspace(api):
    [bob] = await join(api, ALICE, BOB)
    lab = (await api.post("/workspaces", headers=ALICE, json={"name": "Lab"})).json()["id"]
    await join(api, ALICE, BOB, ws=lab)
    alice_lab, bob_lab = ({**who, WS_HEADER: lab} for who in (ALICE, BOB))
    group = {"parentId": None, "name": "Fab"}
    fab = (await api.post("/access/groups", headers=ALICE, json=group)).json()["id"]
    await save(api, alice_lab, "t1", ask("Rate?"), answer("8%."))
    # A group of another workspace isn't one to share with here.
    assert (await share(api, alice_lab, "t1", groups=[fab])).status_code == 400
    made = await share(api, alice_lab, "t1", [bob])
    assert made.status_code == 200, made.text
    path = f"/shared-chats/{made.json()['id']}"
    assert (await api.get(path, headers=bob_lab)).status_code == 200
    assert await titles(api, bob_lab) == ["Etch rate"]
    for who in (ALICE, BOB):
        assert (await api.get(path, headers=who)).status_code == 404
    assert await titles(api, BOB) == []
    assert (await api.get("/chats/t1/share", headers=ALICE)).status_code == 404
    assert (await api.delete("/chats/t1/share", headers=ALICE)).status_code == 404


@needs_database
async def test_refusals(api):
    [bob] = await join(api, ALICE, BOB)
    outsider = user("kc|dave", "Dave")
    await api.get("/workspaces", headers=outsider)
    await save(api, ALICE, "t1", ask("Rate?"), answer("8%."))
    await save(api, ALICE, "empty")
    nobody = "00000000-0000-4000-8000-00000000dead"
    for body, words in (
        ({}, "at least one"),
        ({"groups": [nobody]}, "Group not found"),
        ({"users": [nobody]}, "aren't a member"),
        ({"users": ["bob"]}, "Expected user and group ids"),
        ({"users": [bob], "version": None}, "version you previewed"),
        ({"users": [1]}, "Expected {replaces"),
        ({"users": [bob], "replaces": 1}, "Expected {replaces"),
        ({"users": [bob], "replaces": {"id": "x"}}, "Expected {replaces"),
        ({"users": [bob], "replaces": {"id": "x", "revision": True}}, "Expected {replaces"),
        ({"users": [bob], "version": 1}, "Expected {replaces"),
    ):
        refused = await share(api, ALICE, "t1", **body)
        assert refused.status_code == 400 and words in refused.json()["error"], (body, refused.text)
    assert "nothing to share" in (await share(api, ALICE, "empty", [bob])).json()["error"]
    # Sharing with yourself is sharing with nobody.
    ids = {
        u["name"]: u["id"] for u in (await api.get("/access/users", headers=ALICE)).json()["users"]
    }
    assert (await share(api, ALICE, "t1", [ids["Alice"]])).status_code == 400
    assert (await api.get("/chats/t1/share", headers=ALICE)).json()["share"] is None
    for method, path in (
        ("GET", "/chats/none/share"),
        ("DELETE", "/chats/none/share"),
        ("GET", "/shared-chats/none"),
    ):
        assert (await api.request(method, path, headers=ALICE)).status_code == 404, path
    sent = {"replaces": None, "version": "x", "users": [bob], "groups": []}
    assert (await api.put("/chats/none/share", headers=ALICE, json=sent)).status_code == 404
    assert (await api.put("/chats/t1/share", headers=BOB, json=sent)).status_code in (400, 404)
    for path in ("/chats/t1/share", "/shared-chats", "/shared-chats/x"):
        assert (await api.post(path, headers=ALICE, json={})).status_code == 405, path
        # Claude neither shares a chat nor reads a shared one.
        assert (await api.get(path, headers=storage_token("kc|alice"))).status_code == 403, path
    for cursor in ("nope", "2026-11-12 01:02:03+00|abc"):
        answered = await api.get("/shared-chats", headers=ALICE, params={"cursor": cursor})
        assert answered.status_code == 400, cursor


@needs_database
async def test_pages_of_shared_chats(api):
    [bob] = await join(api, ALICE, BOB)
    for n in range(5):
        await save(api, ALICE, f"t{n}", ask("Rate?"), answer("8%."), name=f"Chat {n}")
        assert (await share(api, ALICE, f"t{n}", [bob])).status_code == 200
    seen, cursor = [], None
    for _ in range(3):
        params = {"limit": 2, **({"cursor": cursor} if cursor else {})}
        page = (await api.get("/shared-chats", headers=BOB, params=params)).json()
        seen += [c["title"] for c in page["chats"]]
        cursor = page["nextCursor"]
    assert seen == [f"Chat {n}" for n in (4, 3, 2, 1, 0)] and cursor is None


@needs_database
async def test_the_audit_log_names_ids_only(api):
    [bob] = await join(api, ALICE, BOB)
    await save(api, BOB, "t1", ask("Rate?"), answer("8%."), name="Etch secret")
    await save(api, BOB, "t2", ask("Rate?"), answer("8%."), name="Etch secret")
    carol = (await join(api, ALICE, CAROL))[0]
    for chat in ("t1", "t2"):
        assert (await share(api, BOB, chat, [carol])).status_code == 200
    await api.delete("/chats/t1/share", headers=BOB)
    # Deleting the chat stops sharing it, and says so.
    await api.delete("/chats/t2", headers=BOB)
    assert await titles(api, CAROL) == []
    log = await api.get("/access/audit", headers=ALICE)
    entries = [e for e in log.json()["entries"] if e["action"].startswith("chat.")]
    assert [e["action"] for e in entries] == ["chat.unshare", "chat.unshare", "chat.share", "chat.share"]  # fmt: skip
    assert all(e["actorId"] == bob for e in entries)
    assert entries[-1]["target"].keys() == {"share", "users", "groups", "copied"}
    assert "Etch" not in str(entries) and "Rate" not in str(entries) and "t1" not in str(entries)


@needs_database
async def test_postgres_keeps_shares_to_their_people(api, database):
    """What a query that forgot its conditions would still not show or change."""
    bob, carol = await join(api, ALICE, BOB, CAROL)
    await save(api, ALICE, "t1", ask("Rate?"), answer("8%."))
    await save(api, CAROL, "t2", ask("Mine?"), answer("Yes."))
    made = (await share(api, ALICE, "t1", [bob])).json()["id"]

    async def as_(user_id: str, query: str, params=()) -> list | int:
        async with (
            await psycopg.AsyncConnection.connect(database) as conn,
            conn.transaction(force_rollback=True),
        ):
            await conn.execute(f"SET LOCAL ROLE {db.APP_ROLE}")
            await conn.execute("SELECT set_config('app.user_id', %s, true)", (user_id,))
            cur = await conn.execute(query, params)
            return await cur.fetchall() if cur.description else cur.rowcount

    assert len(await as_(bob, "SELECT id FROM chat_shares")) == 1
    assert await as_(carol, "SELECT id FROM chat_shares") == []
    for reader in (bob, carol):
        assert await as_(reader, "SELECT * FROM chat_share_access") == []
        assert await as_(reader, "SELECT * FROM chats WHERE id = 't1'") == []
        assert await as_(reader, "UPDATE chat_shares SET title = 'x'") == 0
        assert await as_(reader, "DELETE FROM chat_shares") == 0
    insert = """INSERT INTO chat_shares (chat_id, workspace_id, owner_id, messages, version)
                VALUES (%s, %s, %s, %s, 'v')"""
    # Someone else's chat, or a chat of your own under another's name.
    for chat, owner in (("t1", carol), ("t2", bob)):
        with pytest.raises(psycopg.errors.InsufficientPrivilege):
            await as_(carol, insert, (chat, DEFAULT_WS, owner, Jsonb([])))
    with pytest.raises(psycopg.errors.InsufficientPrivilege):
        await as_(
            carol,
            "INSERT INTO chat_share_access (share_id, user_id) VALUES (%s, %s)",
            (made, carol),
        )
