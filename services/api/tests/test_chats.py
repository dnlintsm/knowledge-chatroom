"""/chats served by api-py (chats.py), against a real, migrated Postgres (TEST_DATABASE_URL)."""

from __future__ import annotations

import json
import random
import string

import psycopg
import pytest
from psycopg.types.json import Jsonb
from support import ALICE, BOB, URL, Client, join, storage_token

from api.chats import (
    ChatError,
    _read_cursor,
    clean_name,
    read_outside_content,
    valid_chat_id,
)

pytestmark = [pytest.mark.anyio]
needs_database = pytest.mark.skipif(not URL, reason="TEST_DATABASE_URL is not set")


def run(run_id: str, **extra) -> dict:
    return {"agentId": "default", "runId": run_id, "events": [], "messages": [], **extra}


def test_names_ids_and_cursors():
    assert clean_name("  What is \n the   etch rate? ") == "What is the etch rate?"
    assert clean_name("   ") is None and clean_name(None) is None
    # 200 characters as JavaScript counts them; a pair cut in two becomes U+FFFD.
    assert clean_name("a" * 199 + "😀") == "a" * 199 + "�"
    assert valid_chat_id("x" * 200) and not valid_chat_id("x" * 201) and not valid_chat_id("")
    assert not valid_chat_id("😀" * 101)
    assert _read_cursor("2026-11-12 01:02:03.123456+00|abc|d") == (
        "2026-11-12 01:02:03.123456+00",
        "abc|d",
    )
    for bad in ("nope", "|abc", "yesterday|abc"):
        with pytest.raises(ChatError, match="Invalid cursor"):
            _read_cursor(bad)


def test_which_chats_read_outside_content():
    """What a chat's saved messages say about where Claude's words may come from."""

    def used(name: str, arguments: str = "{}") -> dict:
        call = {"id": "c", "type": "function", "function": {"name": name, "arguments": arguments}}
        return {"id": "a", "role": "assistant", "content": "", "toolCalls": [call]}

    said = [
        {"id": "u", "role": "user", "content": "hi"},
        {"id": "a", "role": "assistant", "content": "hello"},
    ]
    assert not read_outside_content(said)
    assert not read_outside_content([]) and not read_outside_content(None)
    # Claude's own memory tools, however the engine prefixes them, and finding tools.
    own = ("memory_save", "mcp__memory__memory_edit", "mcp__memory__memory_delete", "ToolSearch")
    for name in own:
        assert not read_outside_content([*said, used(name)]), name
    assert not read_outside_content([used("memory_view", '{"name":"reply-style"}')])
    # The question card's answers are the user's own words; an outside tool of that name isn't.
    for name in ("askUser", "mcp__ag_ui__askUser"):
        assert not read_outside_content([*said, used(name)]), name
    assert read_outside_content([*said, used("mcp__papers__askUser")])
    assert read_outside_content([*said, used("askUser"), used("readWorkspaceFile")])
    # A shared note is someone else's words; so is anything a file or outside tool returns.
    assert read_outside_content([used("mcp__memory__memory_view", '{"name":"shared:1234"}')])
    for name in (
        "Read",
        "readWorkspaceFile",
        "mcp__papers__search_papers",
        "memory_search",
        "chats_read",
        "mcp__workspace__list_comments",
    ):
        assert read_outside_content([*said, used(name)]), name
    # A call it can't read counts: unknown is not known to be harmless.
    assert read_outside_content([{"role": "assistant", "toolCalls": [{"id": "c"}]}])
    for name in (None, [], {}):
        assert read_outside_content(
            [{"role": "assistant", "toolCalls": [{"function": {"name": name}}]}]
        ), name


@needs_database
async def test_a_chat_from_first_run_to_delete(api, database):
    saved = await api.post(
        "/chats/t1/runs",
        headers=ALICE,
        json=run(
            "r1",
            events=[{"type": "RUN_STARTED", "n": 1.5}],
            messages=[{"id": "m1", "role": "user", "content": "hi"}],
            name="  What is   the etch rate? ",
        ),
    )
    assert saved.status_code == 201, saved.text
    chat = saved.json()
    assert (chat["id"], chat["name"], chat["agentId"], chat["archived"]) == (
        "t1",
        "What is the etch rate?",
        "default",
        False,
    )
    assert chat["lastRunAt"].endswith("Z") and len(chat["createdAt"]) == 24
    metadata = await api.get("/chats/t1/run-metadata", headers=ALICE)
    assert metadata.status_code == 200, metadata.text
    assert metadata.json() == {"lastRunId": "r1", "messageIds": ["m1"]}
    # Existing rows still have their transcript but no separate message IDs.
    async with await psycopg.AsyncConnection.connect(database) as conn:
        await conn.execute("UPDATE chats SET message_ids = NULL WHERE id = 't1'")
    metadata = await api.get("/chats/t1/run-metadata", headers=ALICE)
    assert metadata.json() == {"lastRunId": "r1", "messageIds": ["m1"]}
    # Later runs keep the first name and replace the messages.
    second = run(
        "r2",
        parentRunId="r1",
        messages=[{"id": "m2", "role": "assistant", "content": "8%"}],
        name="Other",
    )
    assert (await api.post("/chats/t1/runs", headers=ALICE, json=second)).json()[
        "name"
    ] == "What is the etch rate?"
    metadata = await api.get("/chats/t1/run-metadata", headers=ALICE)
    assert metadata.json() == {"lastRunId": "r2", "messageIds": ["m2"]}
    assert (await api.get("/chats/t1/run-metadata", headers=BOB)).status_code == 404

    got = (await api.get("/chats/t1", headers=ALICE)).json()
    assert got["chat"]["id"] == "t1" and got["messages"] == [
        {"id": "m2", "role": "assistant", "content": "8%"}
    ]
    runs = (await api.get("/chats/t1/runs", headers=ALICE)).json()["runs"]
    assert [(r["runId"], r["parentRunId"], r["events"]) for r in runs] == [
        ("r1", None, [{"type": "RUN_STARTED", "n": 1.5}]),
        ("r2", "r1", []),
    ]  # fmt: skip

    renamed = await api.patch(
        "/chats/t1", headers=ALICE, json={"name": " Etch  rate ", "archived": True}
    )
    assert (renamed.json()["name"], renamed.json()["archived"]) == ("Etch rate", True)
    assert (await api.get("/chats", headers=ALICE)).json() == {"threads": [], "nextCursor": None}
    assert [
        t["id"] for t in (await api.get("/chats?archived", headers=ALICE)).json()["threads"]
    ] == ["t1"]
    cleared = (await api.patch("/chats/t1", headers=ALICE, json={"name": None})).json()
    assert (cleared["name"], cleared["archived"]) == (None, True)

    assert (await api.delete("/chats/t1", headers=ALICE)).json() == {"deleted": "t1"}
    for answer in (
        await api.get("/chats/t1", headers=ALICE),
        await api.get("/chats/t1/runs", headers=ALICE),
    ):
        assert (answer.status_code, answer.json()) == (404, {"error": "Chat not found"})
    assert (await api.delete("/chats/t1", headers=ALICE)).status_code == 404


@needs_database
async def test_snapshot_storage_keeps_the_events_exact(api, database):
    path = "/chats/snapshots/runs"
    ask = {"id": "u1", "role": "user", "content": [{"type": "text", "text": "question"}]}
    tool = {"id": "t1", "role": "tool", "toolCallId": "call-1", "content": "tool result"}
    first = {"type": "MESSAGES_SNAPSHOT", "messages": [ask, tool], "timestamp": 10}
    assert (await api.post(path, headers=ALICE, json=run("r1", events=[first]))).status_code == 201

    # An old run has the same public format with no separate message references.
    async with await psycopg.AsyncConnection.connect(database) as conn:
        await conn.execute(
            "UPDATE chat_runs SET events = %s, snapshot_refs = NULL WHERE chat_id = %s",
            (Jsonb([first]), "snapshots"),
        )

    edit = {**ask, "content": "edited question"}
    snapshots = [
        {"type": "MESSAGES_SNAPSHOT", "messages": [tool, edit]},
        {"type": "MESSAGES_SNAPSHOT", "messages": [edit, edit]},
        {"type": "MESSAGES_SNAPSHOT", "messages": []},
    ]
    data = run("r2", events=snapshots, messages=[])
    assert (await api.post(path, headers=ALICE, json=data)).status_code == 201
    assert (await api.get(path, headers=BOB)).status_code == 404
    saved = (await api.get(path, headers=ALICE)).json()["runs"]
    assert [item["events"] for item in saved] == [[first], snapshots]

    assert (await api.delete("/chats/snapshots", headers=ALICE)).status_code == 200
    async with await psycopg.AsyncConnection.connect(database) as conn:
        cur = await conn.execute(
            "SELECT count(*) FROM chat_snapshot_messages WHERE chat_id = %s", ("snapshots",)
        )
        assert await cur.fetchone() == (0,)


@needs_database
async def test_long_chat_stores_each_snapshot_message_once(api, database):
    path = "/chats/long/runs"
    history = []
    original_bytes = 0
    randomizer = random.Random(123)
    for turn in range(20):
        content = "".join(randomizer.choices(string.ascii_letters, k=20_000))
        history.append(
            {"id": str(turn), "role": "tool", "toolCallId": str(turn), "content": content}
        )
        events = [{"type": "MESSAGES_SNAPSHOT", "messages": history}]
        original_bytes += len(json.dumps(events))
        answer = await api.post(
            path, headers=ALICE, json=run(f"r{turn}", events=events, messages=history)
        )
        assert answer.status_code == 201, answer.text
    async with await psycopg.AsyncConnection.connect(database) as conn:
        cur = await conn.execute(
            """
            SELECT
              (SELECT count(*) FROM chat_snapshot_messages WHERE chat_id = 'long'),
              (SELECT sum(octet_length(message::text)) FROM chat_snapshot_messages
               WHERE chat_id = 'long') +
              (SELECT sum(octet_length(events::text) + octet_length(snapshot_refs::text))
               FROM chat_runs WHERE chat_id = 'long')
            """
        )
        unique_messages, stored_bytes = await cur.fetchone()
        assert unique_messages == len(history)
        assert stored_bytes < original_bytes / 8
    runs = (await api.get(path, headers=ALICE)).json()["runs"]
    assert [saved["events"][0]["messages"] for saved in runs] == [
        history[:end] for end in range(1, len(history) + 1)
    ]


@needs_database
async def test_run_page_has_a_fixed_end_and_keeps_chat_ownership(api):
    path = "/chats/paged/runs"
    snapshot = {
        "type": "MESSAGES_SNAPSHOT",
        "messages": [{"id": "m1", "role": "user", "content": "question"}],
    }
    for i in range(1, 4):
        saved = await api.post(path, headers=ALICE, json=run(f"r{i}", events=[snapshot]))
        assert saved.status_code == 201

    first = await api.get(f"{path}?limit=2", headers=ALICE)
    assert first.status_code == 200, first.text
    assert [item["runId"] for item in first.json()["runs"]] == ["r1", "r2"]
    cursor = first.json()["nextCursor"]
    assert cursor

    # A run that finishes while the client is replaying has its own live stream.
    assert (await api.post(path, headers=ALICE, json=run("r4"))).status_code == 201
    last = await api.get(f"{path}?limit=2&cursor={cursor}", headers=ALICE)
    assert [item["runId"] for item in last.json()["runs"]] == ["r3"]
    assert last.json()["runs"][0]["events"] == [snapshot]
    assert last.json()["nextCursor"] is None
    assert (await api.get(f"{path}?limit=2&cursor={cursor}", headers=BOB)).status_code == 404

    for query in ("?limit=0", "?limit=21", "?limit=2&cursor=2:1", f"?cursor={cursor}"):
        assert (await api.get(f"{path}{query}", headers=ALICE)).status_code == 400


@needs_database
async def test_chats_are_their_users_alone(api, database):
    await join(api, ALICE, BOB)
    await api.post(
        "/chats/mine/runs",
        headers=ALICE,
        json=run("r1", messages=[{"role": "user", "content": "x"}]),
    )
    # Bob can neither add to Alice's chat nor see, change or delete it; owners don't see others' either.
    taken = await api.post("/chats/mine/runs", headers=BOB, json=run("r2"))
    assert (taken.status_code, taken.json()) == (
        403,
        {"error": "This chat belongs to someone else"},
    )
    assert (await api.get("/chats/mine", headers=BOB)).status_code == 404
    assert (await api.get("/chats/mine/runs", headers=BOB)).status_code == 404
    assert (await api.patch("/chats/mine", headers=BOB, json={"name": "x"})).status_code == 404
    assert (await api.delete("/chats/mine", headers=BOB)).status_code == 404
    assert (await api.get("/chats", headers=BOB)).json()["threads"] == []
    await api.post("/chats/his/runs", headers=BOB, json=run("r1"))
    assert [t["id"] for t in (await api.get("/chats", headers=ALICE)).json()["threads"]] == ["mine"]
    # Bob's refused run left nothing behind.
    async with await psycopg.AsyncConnection.connect(database) as conn:
        cur = await conn.execute("SELECT chat_id, run_id FROM chat_runs ORDER BY chat_id")
        assert await cur.fetchall() == [("his", "r1"), ("mine", "r1")]
    # Claude, through a storage token, can't reach chat history at all.
    for method in ("GET", "POST"):
        refused = await api.request(method, "/chats", headers=storage_token("kc|alice"))
        assert (refused.status_code, refused.json()) == (
            403, {"error": "Chat history stays with its user: storage tokens can't reach it"},
        )  # fmt: skip


@needs_database
async def test_pages_agents_and_refusals(api):
    for i in range(5):
        await api.post(
            f"/chats/c{i}/runs",
            headers=ALICE,
            json=run("r", agentId="lab" if i == 2 else "default"),
        )
    first = (await api.get("/chats?limit=2", headers=ALICE)).json()
    assert [t["id"] for t in first["threads"]] == ["c4", "c3"] and first["nextCursor"].endswith(
        "|c3"
    )
    rest = (
        await api.get("/chats", headers=ALICE, params={"limit": "2", "cursor": first["nextCursor"]})
    ).json()
    assert [t["id"] for t in rest["threads"]] == ["c2", "c1"]
    assert [
        t["id"] for t in (await api.get("/chats?agent=lab", headers=ALICE)).json()["threads"]
    ] == ["c2"]
    assert (
        len((await api.get("/chats?limit=0", headers=ALICE)).json()["threads"]) == 5
    )  # 0 means the default
    assert len((await api.get("/chats?limit=-3", headers=ALICE)).json()["threads"]) == 1

    def refusal(status: int, message: str):
        return lambda answer: (answer.status_code, answer.json()) == (status, {"error": message})

    shape = "Expected {agentId, runId: string, parentRunId?: string, events, messages: array, name?: string}"
    cases = [
        (await api.get("/chats?cursor=nope", headers=ALICE), refusal(400, "Invalid cursor")),
        (await api.post("/chats", headers=ALICE, json={}), refusal(405, "Method not allowed")),
        (
            await api.post("/chats/c1/runs", headers=ALICE, json={"agentId": "default"}),
            refusal(400, shape),
        ),
        (await api.post("/chats/c1/runs", headers=ALICE, content=b"[1]"), refusal(400, shape)),
        (
            await api.post("/chats/c1/runs", headers=ALICE, json=run("r", parentRunId=3)),
            refusal(400, shape),
        ),
        (
            await api.post("/chats/c1/runs", headers=ALICE, json=run("")),
            refusal(400, "A run needs agentId and runId"),
        ),
        (
            await api.post(f"/chats/{'x' * 201}/runs", headers=ALICE, json=run("r")),
            refusal(400, "Invalid chat id"),
        ),
        (
            await api.post("/chats/%E0%A4%A/runs", headers=ALICE, json=run("r")),
            refusal(400, "Malformed chat id"),
        ),
        (
            await api.put("/chats/c1/runs", headers=ALICE, json=run("r")),
            refusal(405, "Method not allowed"),
        ),
        (await api.get("/chats/c1/other", headers=ALICE), refusal(404, "Not found")),
        (await api.put("/chats/c1", headers=ALICE, json={}), refusal(405, "Method not allowed")),
        (
            await api.patch("/chats/c1", headers=ALICE, json={"archived": "yes"}),
            refusal(400, "Expected {name?: string, archived?: boolean}"),
        ),
        (await api.get("/chats/c1", headers={}), refusal(401, "Sign in to use the workspace")),
    ]
    for answer, expected in cases:
        assert expected(answer), (
            answer.request.method,
            answer.request.url,
            answer.status_code,
            answer.text,
        )
    # A byte order mark before the JSON is fine, as TextDecoder drops it.
    bom = await api.post(
        "/chats/c9/runs",
        headers=ALICE,
        content=b'\xef\xbb\xbf{"agentId":"a","runId":"r","events":[],"messages":[]}',
    )
    assert bom.status_code == 201
    # An id with a slash, sent encoded, is one chat.
    assert (await api.post("/chats/a%2Fb/runs", headers=ALICE, json=run("r"))).json()["id"] == "a/b"
    assert (await api.get("/chats/a%2Fb", headers=ALICE)).json()["chat"]["id"] == "a/b"


@needs_database
async def test_without_login_chats_are_the_local_users(database):
    async with Client(database, None) as (api, _):
        assert (await api.post("/chats/t/runs", json=run("r"))).status_code == 201
        assert [t["id"] for t in (await api.get("/chats")).json()["threads"]] == ["t"]
