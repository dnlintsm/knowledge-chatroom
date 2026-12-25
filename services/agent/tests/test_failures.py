"""Runs that go wrong: what the chat is sent, and what the next message carries.

A run's <workspace> note (place.py) goes with the user's message when it
changed. It used to be noted as given before the run began, so after a run that
failed or was stopped the next message went without it, and Claude answered
with an older picture of the workspace, or none.

In most of these the chat already has a session that was given a note; then
the user opens another file, and the run with that message goes wrong.
"""

from __future__ import annotations

import asyncio
import contextlib
import json
from typing import Any

import httpx
import pytest
from ag_ui.core import RunAgentInput
from fastapi.testclient import TestClient
from test_app import LOCAL, OPEN_FILE, events, no_skills, run_input, types

from agent.adapter import ChatroomAdapter
from agent.app import create_app, make_adapter

MOVED = [{"description": "openFile", "value": '{"path": "notes/b.md", "content": "1\\tbye"}'}]


@pytest.fixture
def adapter(claude) -> ChatroomAdapter:
    return make_adapter({}, transport=httpx.MockTransport(no_skills))


@pytest.fixture
def client(adapter):
    with TestClient(create_app(env={"AUTH_MODE": "local"}, adapter=adapter)) as c:
        yield c


def ask(client: TestClient, text: str, context: list[dict[str, str]]) -> list[dict[str, Any]]:
    return events(client.post("/agent/report", json=run_input(text, user=LOCAL, context=context)))


def prompts(claude) -> list[Any]:
    """Every prompt the engine was given, in order, whatever became of its turn."""
    return [prompt for c in claude.created for prompt in c.prompts]


def text(evts: list[dict[str, Any]]) -> str:
    return "".join(e.get("delta", "") for e in evts if e["type"] == "TEXT_MESSAGE_CONTENT")


def has_note(prompt: Any, path: str, words: str) -> bool:
    return (
        prompt.startswith("<workspace>\nopenFile\n") and path in prompt and prompt.endswith(words)
    )


def run_error(evts: list[dict[str, Any]]) -> dict[str, Any]:
    """The run's RUN_ERROR, which must be its last event, without the ids."""
    assert types(evts).count("RUN_ERROR") == 1 and "RUN_FINISHED" not in types(evts)
    return {k: v for k, v in evts[-1].items() if k not in ("thread_id", "run_id", "timestamp")}


# Each way a turn can fail (the fake's turn, conftest.py), the RUN_ERROR the chat
# is sent for it, and the text streamed before it. An error's text is the
# engine's own, as before: nothing is added to it here.
FAILURES = {
    "the engine fails before any output": (
        lambda claude: claude.start_failure("The engine could not start"),
        {"type": "RUN_ERROR", "message": "The engine could not start"},
        "",
    ),
    "the API fails before any output": (
        lambda claude: claude.api_error(529),
        {"type": "RUN_ERROR", "message": "API Error: 529 Overloaded", "code": "529"},
        "",
    ),
    "the engine dies after some output": (
        lambda claude: claude.interrupted("Hello from", "The engine stopped answering"),
        {"type": "RUN_ERROR", "message": "The engine stopped answering"},
        "Hello from",
    ),
    "the API fails after some output": (
        lambda claude: claude.api_error(529, partial="Hello from"),
        {"type": "RUN_ERROR", "message": "API Error: 529 Overloaded", "code": "529"},
        "Hello from",
    ),
}


@pytest.mark.parametrize("case", FAILURES)
def test_after_a_failed_run_the_next_message_brings_the_note_again(client, claude, case):
    turn, error, streamed = FAILURES[case]
    ask(client, "one", OPEN_FILE)
    claude.script(turn(claude))
    failed = ask(client, "two", MOVED)
    assert types(failed)[0] == "RUN_STARTED"
    assert run_error(failed) == error
    assert text(failed) == streamed
    # The note is for the model only, and what went wrong is told in the engine's words alone.
    sent = json.dumps(failed)
    assert "notes/b.md" not in sent and "<workspace>" not in sent and "Traceback" not in sent

    again = ask(client, "three", MOVED)
    assert types(again)[-1] == "RUN_FINISHED"
    ask(client, "four", MOVED)
    first, second, third, fourth = prompts(claude)
    assert has_note(first, "notes/a.md", "\n\none")
    assert has_note(second, "notes/b.md", "\n\ntwo")
    # The failed run may not have got its note to the session: it comes again.
    assert has_note(third, "notes/b.md", "\n\nthree")
    # Once a turn with it is done, it is not repeated.
    assert fourth == "four"


@pytest.mark.parametrize("kind", ["answer", "empty"])
def test_a_run_that_ends_normally_is_given_its_note_once(client, claude, kind):
    ask(client, "one", OPEN_FILE)
    claude.script(getattr(claude, kind)())
    done = ask(client, "two", MOVED)
    assert (types(done)[0], types(done)[-1]) == ("RUN_STARTED", "RUN_FINISHED")
    assert "RUN_ERROR" not in types(done)
    # An empty answer is a finished turn with no text at all, and no error.
    assert text(done) == ("" if kind == "empty" else claude.reply)
    assert ("TEXT_MESSAGE_START" in types(done)) is (kind != "empty")
    ask(client, "three", MOVED)
    first, second, third = prompts(claude)
    assert has_note(first, "notes/a.md", "\n\none")
    assert has_note(second, "notes/b.md", "\n\ntwo")
    # The model was asked with the note and its turn ended: the session has it.
    assert third == "three"


@pytest.mark.parametrize("kind", ["start_failure", "api_error"])
def test_a_chat_whose_first_run_fails_gets_its_note_with_the_next_message(client, claude, kind):
    claude.script(getattr(claude, kind)())
    assert types(ask(client, "one", OPEN_FILE))[-1] == "RUN_ERROR"
    assert types(ask(client, "two", OPEN_FILE))[-1] == "RUN_FINISHED"
    ask(client, "three", OPEN_FILE)
    first, second, third = prompts(claude)
    assert has_note(first, "notes/a.md", "\n\none")
    assert has_note(second, "notes/a.md", "\n\ntwo")
    assert third == "three"


def test_each_failed_run_in_a_row_leaves_the_note_to_the_next(client, claude):
    ask(client, "one", OPEN_FILE)
    claude.script(claude.start_failure(), claude.api_error(500))
    for words in ("two", "three"):
        assert types(ask(client, words, MOVED))[-1] == "RUN_ERROR"
    assert types(ask(client, "four", MOVED))[-1] == "RUN_FINISHED"
    assert [has_note(p, "notes/b.md", "") for p in prompts(claude)[1:]] == [True, True, True]


def test_a_failed_run_without_a_note_leaves_the_sessions_note_as_it_was(client, claude):
    """The workspace didn't change, so the failed run carried no note: nothing to bring again."""
    ask(client, "one", OPEN_FILE)
    claude.script(claude.api_error(529))
    assert types(ask(client, "two", OPEN_FILE))[-1] == "RUN_ERROR"
    ask(client, "three", OPEN_FILE)
    assert prompts(claude)[1:] == ["two", "three"]


@pytest.mark.parametrize("how", ["the response is closed", "the request is cancelled"])
def test_after_a_stopped_run_the_next_message_brings_the_note_again(adapter, claude, how):
    """Stop in the chat ends the request while the model answers; no event says how the run ended."""

    def run(words: str, context: list[dict[str, str]]):
        body = run_input(words, user=LOCAL, context=context)
        return adapter.run(RunAgentInput.model_validate(body))

    async def stopped() -> None:
        assert [e.type async for e in run("one", OPEN_FILE)][-1] == "RUN_FINISHED"
        claude.script(claude.stalled("Hello from"))
        seen: list[Any] = []
        stream = run("two", MOVED)

        async def read() -> None:
            async for event in stream:
                seen.append(event)
                if how == "the response is closed" and getattr(event, "delta", "") == "from":
                    break

        reader = asyncio.create_task(read())
        await claude.until_stalled()
        if how == "the request is cancelled":
            # Once the run has sent on all the engine gave it, and waits for more.
            while getattr(seen[-1], "delta", "") != "from":
                await asyncio.sleep(0.01)
            reader.cancel()
            stopping = reader
        else:
            await reader
            stopping = asyncio.create_task(stream.aclose())
        # The run is being stopped: only now does the engine's own turn go on to
        # its end, with nobody reading it. (Its worker is waited for meanwhile.)
        await asyncio.sleep(0.05)
        claude.release()
        with contextlib.suppress(asyncio.CancelledError):
            await stopping
        kinds = [str(e.type.value) for e in seen]
        assert kinds[0] == "RUN_STARTED" and kinds[-2:] == ["TEXT_MESSAGE_CONTENT"] * 2
        assert "RUN_FINISHED" not in kinds and "RUN_ERROR" not in kinds

        assert [e.type async for e in run("three", MOVED)][-1] == "RUN_FINISHED"
        assert [e.type async for e in run("four", MOVED)][-1] == "RUN_FINISHED"
        await adapter.shutdown()

    asyncio.run(stopped())
    first, second, third, fourth = prompts(claude)
    assert has_note(first, "notes/a.md", "\n\none")
    assert has_note(second, "notes/b.md", "\n\ntwo")
    assert has_note(third, "notes/b.md", "\n\nthree")
    assert fourth == "four"


def test_after_a_run_that_could_not_be_got_ready_the_next_message_brings_the_note(
    client, claude, monkeypatch
):
    load_plugins = ChatroomAdapter._plugins_for
    failing = False

    async def fails_when_told(self, thread_id):
        if failing:
            raise RuntimeError("the disk under /var/lib/agent-py is full")
        return await load_plugins(self, thread_id)

    monkeypatch.setattr(ChatroomAdapter, "_plugins_for", fails_when_told)
    ask(client, "one", OPEN_FILE)
    failing = True
    failed = ask(client, "two", MOVED)
    assert [run_error(failed)] == [
        {"type": "RUN_ERROR", "message": "Couldn't start the run. Please try again."}
    ]
    failing = False
    ask(client, "three", MOVED)
    # The run that failed never asked the engine anything.
    first, third = prompts(claude)
    assert has_note(first, "notes/a.md", "\n\none")
    assert has_note(third, "notes/b.md", "\n\nthree")


def test_a_run_that_ends_without_asking_the_model_has_not_given_its_note(client, adapter, claude):
    """
    While a browser tool's call still waits for its result, a run with a new
    message ends at once (RUN_FINISHED, naming the call) and the model is not
    asked. Its note has reached nobody.
    """
    ask(client, "one", OPEN_FILE)
    store = adapter._sessions
    assert store is not None
    binding = asyncio.run(store.load("t1"))
    assert binding is not None
    call = {"id": "toolu_1", "name": "mcp__ag_ui__openRun", "input": {"id": "r1"}}
    binding.pending = call
    asyncio.run(store.save("t1", binding))

    waiting = ask(client, "two", MOVED)
    assert types(waiting) == ["RUN_STARTED", "RUN_FINISHED"]
    assert waiting[-1]["outcome"] == {"type": "success", "pendingToolCallIds": ["toolu_1"]}
    assert len(prompts(claude)) == 1

    binding.pending = None
    asyncio.run(store.save("t1", binding))
    ask(client, "three", MOVED)
    assert has_note(prompts(claude)[-1], "notes/b.md", "\n\nthree")
