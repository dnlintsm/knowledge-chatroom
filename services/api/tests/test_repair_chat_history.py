"""Legacy transcript repair keeps the user's words and updates every copy of them."""

from __future__ import annotations

import asyncio
import sys

import psycopg
import pytest
from psycopg.types.json import Jsonb
from support import ALICE, BOB, URL, join

from api.chats import chat_lines_of, search_chats
from api.repair_chat_history import _Transcript, main, repair


def user(id_: str, content) -> dict:
    return {"id": id_, "role": "user", "content": content}


def part(text: str) -> dict:
    return {"type": "text", "text": text}


def start(chat_id: str, run_id: str, messages: list, value: str, **changes) -> dict:
    return {
        "type": "RUN_STARTED",
        "protocolVersion": "1.0",
        "threadId": chat_id,
        "runId": run_id,
        "input": {
            "threadId": chat_id,
            "runId": run_id,
            "tools": [],
            "state": {},
            "forwardedProps": {},
            "context": [{"description": "Open file", "value": value}],
            "messages": messages,
            **changes,
        },
    }


def test_identifies_exact_workspace_note_and_preserves_attachments_and_user_text():
    # The note's state is serialized in the original order. The jsonb event
    # payload may return those keys in another order.
    note = (
        '<workspace>\nOpen file\n{"text": "合成 標記"}\n\n'
        'Shared state (current):\n{"longer": 1, "a": 2}\n</workspace>'
    )
    attachment = {"type": "image", "source": {"type": "url", "value": "https://example.com/a.png"}}
    original = user("q", [part(note), attachment, part("Keep my own words exactly.")])
    echoed = {**original, "content": [part(note), *original["content"]]}
    assistant = {"id": "a", "role": "assistant", "content": note}
    snapshot = {"type": "MESSAGES_SNAPSHOT", "messages": [echoed, assistant]}
    event = start("t", "r", [echoed], '{ "text" : "合成 標記" }', state={"a": 2, "longer": 1})
    transcript = _Transcript()
    restored = transcript.run("t", "r", [event, snapshot])
    assert restored[0]["input"]["messages"] == [original]
    assert "context" not in restored[0]["input"]
    assert restored[0]["input"]["state"] == {"a": 2, "longer": 1}
    assert restored[1]["messages"] == [original, assistant]
    assert transcript.messages([echoed, assistant]) == [original, assistant]
    assert event["input"]["messages"] == [echoed]
    assert _Transcript().run("t", "r", restored) == restored


def test_requires_source_envelope_exact_note_and_known_position():
    note = "<workspace>\nOpen file\nsynthetic\n</workspace>"
    edited = user("q1", "start\n\n" + note + "\n\nend")
    pasted = user("q2", note + "\n\nI typed the block myself.")
    transcript = _Transcript()
    fallback = start("t", "r1", [pasted], "synthetic", forwardedProps={"knowledge_chatroom": {}})
    assert transcript.run("t", "r1", [fallback]) == [fallback]
    assert transcript.run("t", "r2", [start("t", "r2", [edited], "synthetic")])[0]["input"][
        "messages"
    ] == [edited]
    assert transcript.run("t", "r3", [start("t", "r3", [pasted], "different")])[0]["input"][
        "messages"
    ] == [pasted]
    question = user("q3", note + "\n\nQuestion")
    recovered = transcript.run("t", "r4", [start("t", "r4", [question], "synthetic")])
    assert recovered[0]["input"]["messages"] == [user("q3", "Question")]
    # If the note stayed the same, the new message might have been typed verbatim.
    ambiguous = transcript.run("t", "r5", [start("t", "r5", [pasted], "synthetic")])
    assert ambiguous[0]["input"]["messages"] == [pasted]
    assert "context" not in ambiguous[0]["input"]
    second_pass = _Transcript()
    assert second_pass.run("t", "r4", recovered) == recovered
    assert second_pass.run("t", "r5", ambiguous) == ambiguous
    # Content for the same message ID can legitimately have been edited.
    assert transcript.messages([user("q3", "Edited original")]) == [user("q3", "Edited original")]
    # A retry can add a new note to a message that already carries an old one.
    next_note = "<workspace>\nOpen file\nnew selection\n</workspace>"
    retried = user("q3", next_note + "\n\n" + question["content"])
    resumed = transcript.run("t", "r6", [start("t", "r6", [retried], "new selection")])
    assert resumed[0]["input"]["messages"] == [user("q3", "Question")]


def test_recovers_browser_only_slash_and_tool_continuation_notes():
    transcript = _Transcript()
    local = "Files live only in the user's browser: use the browser's workspace file tools."
    note = f"<workspace>\nOpen file\nsynthetic\n\n{local}\n</workspace>"
    slash = user("q1", "/summarize this")
    echoed = {**slash, "content": f"/summarize this\n\n{note}"}
    used = {
        "type": "CUSTOM",
        "name": "skill_used",
        "value": {"trigger": "slash", "skill": "summarize"},
    }
    assert transcript.run("t", "r1", [start("t", "r1", [echoed], "synthetic"), used])[0]["input"][
        "messages"
    ] == [slash]

    original = {
        "id": "tool-result",
        "role": "tool",
        "toolCallId": "call",
        "content": '{"success": true}',
    }
    model_content = original["content"] + "\n\n<workspace>\nOpen file\nchanged\n</workspace>"
    echo = {**original, "content": model_content}
    event = {
        "type": "TOOL_CALL_RESULT",
        "role": "tool",
        "toolCallId": "call",
        "messageId": "tool-result",
        "content": model_content,
        "rawEvent": {
            "content": [part(model_content)],
            "is_error": False,
            "tool_use_result": {"content": [part(model_content)], "summary": model_content},
        },
    }
    restored = transcript.run("t", "r2", [start("t", "r2", [echo], "changed"), event])
    assert restored[0]["input"]["messages"] == [original]
    assert restored[1]["content"] == original["content"]
    assert restored[1]["rawEvent"] == {
        "content": [part(original["content"])],
        "is_error": False,
        "tool_use_result": {"content": [part(original["content"])], "summary": model_content},
    }


@pytest.mark.anyio
@pytest.mark.skipif(not URL, reason="TEST_DATABASE_URL is not set")
async def test_repair_dry_run_batched_apply_and_repeat_across_history_reads(api, database):
    await join(api, ALICE, BOB)
    not_a_query = "syntheticcontextmarker"
    note = f"<workspace>\nOpen file\n{not_a_query}\n</workspace>"
    sent = user("q1", "Question text")
    echoed = {**sent, "content": note + "\n\nQuestion text"}
    later = user("q2", "Next question")
    chat_id = "b-history"
    legacy_runs = []
    for name, header, runs in (
        ("a-other", BOB, [("r1", [], [echoed])]),
        (
            chat_id,
            ALICE,
            [
                ("r1", [start(chat_id, "r1", [echoed], not_a_query)], [echoed]),
                ("r2", [start(chat_id, "r2", [echoed, later], not_a_query)], [echoed, later]),
            ],
        ),
    ):
        for run_id, events, messages in runs:
            saved = await api.post(
                f"/chats/{name}/runs",
                headers=header,
                json={
                    "agentId": "default",
                    "runId": run_id,
                    "events": events,
                    "messages": messages,
                    "name": "Chat title",
                },
            )
            assert saved.status_code == 201, saved.text
            snapshot = {"type": "MESSAGES_SNAPSHOT", "messages": messages}
            legacy_runs.append((Jsonb([*events, snapshot]), name, run_id))

    # Seed the inline snapshots from before the storage format changed.
    async with await psycopg.AsyncConnection.connect(database) as conn, conn.cursor() as cursor:
        await cursor.executemany(
            "UPDATE chat_runs SET events = %s WHERE chat_id = %s AND run_id = %s",
            legacy_runs,
        )

    async def current():
        return (await api.get(f"/chats/{chat_id}", headers=ALICE)).json()

    async def search_and_read():
        async with await psycopg.AsyncConnection.connect(database) as conn:
            query = await conn.execute(
                "SELECT workspace_id, user_id FROM chats WHERE id = %s", (chat_id,)
            )
            workspace_id, user_id = await query.fetchone()
            return (
                await search_chats(conn, workspace_id, user_id, not_a_query),
                await chat_lines_of(conn, workspace_id, user_id, chat_id),
            )

    before = await current()
    found, lines = await search_and_read()
    assert found and not_a_query in lines["lines"][0]["text"]
    dry_run = await repair(database, apply=False)
    assert (dry_run.chats_scanned, dry_run.chats_changed, dry_run.runs_changed) == (2, 1, 2)
    assert (await current()) == before

    runs_before = (await api.get(f"/chats/{chat_id}/runs", headers=ALICE)).json()
    async with await psycopg.AsyncConnection.connect(database, autocommit=True) as conn:
        await conn.execute("""
            CREATE FUNCTION refuse_second_run() RETURNS trigger LANGUAGE plpgsql AS $$
            BEGIN RAISE EXCEPTION 'repair stopped'; END;
            $$;
            CREATE TRIGGER stop_repair BEFORE UPDATE ON chat_runs FOR EACH ROW
                WHEN (NEW.seq = 2) EXECUTE FUNCTION refuse_second_run();
            """)
        with pytest.raises(psycopg.errors.RaiseException, match="repair stopped"):
            await repair(database, apply=True)
        assert (await current()) == before
        assert (await api.get(f"/chats/{chat_id}/runs", headers=ALICE)).json() == runs_before
        await conn.execute("DROP TRIGGER stop_repair ON chat_runs")

    first = await repair(database, apply=True, limit=1)
    assert (first.chats_scanned, first.chats_changed, first.last_id) == (1, 0, "a-other")
    applied = await repair(database, apply=True, after=first.last_id)
    assert (applied.chats_scanned, applied.chats_changed, applied.runs_changed) == (1, 1, 2)
    assert (await current()) == {**before, "messages": [sent, later]}
    timeline = (await api.get(f"/chats/{chat_id}/runs", headers=ALICE)).json()["runs"]
    for turn, messages in zip(timeline, ([sent], [sent, later]), strict=True):
        began, snapshot = turn["events"]
        assert began["input"]["messages"] == messages
        assert "context" not in began["input"]
        assert snapshot["messages"] == messages
    found, lines = await search_and_read()
    assert found == []
    assert lines["lines"] == [{"role": "user", "text": m["content"]} for m in [sent, later]]
    assert (await api.get(f"/chats/{chat_id}", headers=BOB)).status_code == 404
    assert (await api.get("/chats/a-other", headers=BOB)).json()["messages"] == [echoed]

    again = await repair(database, apply=True)
    assert (again.chats_scanned, again.chats_changed, again.runs_changed) == (2, 0, 0)


@pytest.mark.anyio
@pytest.mark.skipif(not URL, reason="TEST_DATABASE_URL is not set")
async def test_repair_cli_warns_only_for_referenced_snapshots_in_its_batch(
    api, database, monkeypatch, capsys
):
    for chat_id in ("a-inline", "b-referenced"):
        saved = await api.post(
            f"/chats/{chat_id}/runs",
            headers=ALICE,
            json={"agentId": "default", "runId": "r1", "events": [], "messages": []},
        )
        assert saved.status_code == 201, saved.text

    async with await psycopg.AsyncConnection.connect(database) as conn:
        await conn.execute("ALTER TABLE chat_runs ADD COLUMN IF NOT EXISTS snapshot_refs jsonb")
        await conn.execute(
            "UPDATE chat_runs SET snapshot_refs = '{}'::jsonb WHERE chat_id = %s",
            ("b-referenced",),
        )

    monkeypatch.setenv("DATABASE_URL", database)
    monkeypatch.setattr(sys, "argv", ["repair_chat_history", "--limit", "1"])
    await asyncio.to_thread(main)
    assert capsys.readouterr().err == ""

    for args in ([], ["--apply"]):
        monkeypatch.setattr(sys, "argv", ["repair_chat_history", "--after", "a-inline", *args])
        await asyncio.to_thread(main)
        assert "Some scanned runs reference separately stored snapshot messages" in (
            capsys.readouterr().err
        )
