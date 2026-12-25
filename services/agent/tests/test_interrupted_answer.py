"""An answer the API interrupts keeps what was streamed, and the error is not an answer.

When its call to the API fails for good, Claude Code writes the error itself as
an assistant message ("API Error: 529 ...", model "<synthetic>", marked with
`error`), then ends the turn with a result that carries the same text. The
adapter files a message that was not streamed under the id of the last one that
was. So when part of an answer had been streamed and the engine sent only its
error after it, MESSAGES_SNAPSHOT held the error under the streamed answer's id:
the chat showed the error where the half answer had been, and saved it so.

The runs here replay what a real engine (Claude Code 2.1.348) sent the SDK,
recorded from the app's own chat against scripted models
(interrupted_answer.json; of each recording only the session id was changed, to
the fake's, and the init message cut down to its type, session and model):

- refused: part of an answer, the stream breaks, and the engine's one more ask
  without streaming is refused (HTTP 400). The engine sends its error and
  nothing of the answer: the order that lost the half answer;
- retries_ran_out: part of an answer, the stream breaks, the asks after it get
  529 until the engine gives up. It sends the half answer as a message of its
  own, then its error;
- cut_each_time: the connection drops after part of an answer, on every try;
- no_output: 529 from the first ask on, so no output at all;
- answered: an answer that goes well.
"""

from __future__ import annotations

import json
from collections.abc import AsyncIterator
from pathlib import Path
from typing import Any, ClassVar

import claude_agent_sdk
import httpx
import pytest
from claude_agent_sdk import AssistantMessage, TextBlock
from claude_agent_sdk._internal.message_parser import parse_message
from conftest import FakeClaude
from fastapi.testclient import TestClient
from test_app import LOCAL, events, no_skills, types

from agent.app import create_app, make_adapter

RECORDED: dict[str, list[dict[str, Any]]] = json.loads(
    (Path(__file__).parent / "interrupted_answer.json").read_text(encoding="utf-8")
)
# What each recording streamed before it went wrong.
PARTIAL = {
    "refused": "This answer stops before it is",
    "retries_ran_out": "S529-PARTIAL half an answer ",
    "cut_each_time": "SCLOSE-PARTIAL half an answer ",
}
# Each recording's error, as the engine worded it; RUN_ERROR's code is the API's status.
ERROR = {
    "refused": ("API Error: 400 Mock failure: the stream was interrupted.", "400"),
    "retries_ran_out": ("API Error: 529 mock overloaded_error.", "529"),
    "cut_each_time": ("API Error: Connection dropped (ECONNRESET).", None),
    "no_output": ("API Error: 529 mock overloaded_error.", "529"),
}
ANSWER = "Hello from the Python agent. I can see your workspace."


class RecordedClaude(FakeClaude):
    """The fake engine, which can also send what a real one was recorded sending."""

    # The recordings of the queries to come, in order; later ones are answered as usual.
    recordings: ClassVar[list[str]] = []

    async def query(self, prompt: Any, session_id: str = "default") -> None:
        self._recording = RecordedClaude.recordings.pop(0) if RecordedClaude.recordings else None
        await super().query(prompt, session_id)

    async def receive_response(self) -> AsyncIterator[Any]:
        if self._recording is None:
            async for message in super().receive_response():
                yield message
            return
        for data in RECORDED[self._recording]:
            # The SDK's own reading of the engine's output, as in a real run.
            message = parse_message(data)
            if message is not None:
                yield message


@pytest.fixture
def engine(claude, monkeypatch: pytest.MonkeyPatch) -> type[RecordedClaude]:
    RecordedClaude.recordings = []
    monkeypatch.setattr(claude_agent_sdk, "ClaudeSDKClient", RecordedClaude)
    return RecordedClaude


@pytest.fixture
def client(engine):
    adapter = make_adapter({}, transport=httpx.MockTransport(no_skills))
    with TestClient(create_app(env={"AUTH_MODE": "local"}, adapter=adapter)) as c:
        yield c


def run(client: TestClient, messages: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """One run of the chat with `messages`, as the browser sends them: the whole chat so far."""
    body = {
        "threadId": "t1",
        "runId": f"r{len(messages)}",
        "state": {},
        "messages": messages,
        "tools": [],
        "context": [],
        "forwardedProps": {
            "knowledge_chatroom": {"version": 2, "user": LOCAL, "storage": "server"}
        },
    }
    return events(client.post("/agent/report", json=body))


def user(id: str, words: str) -> dict[str, Any]:
    return {"id": id, "role": "user", "content": words}


def streamed(evts: list[dict[str, Any]]) -> list[tuple[str, str]]:
    """The id and whole text of each message the run streamed, in order."""
    text: dict[str, str] = {}
    for event in evts:
        if event["type"] == "TEXT_MESSAGE_START":
            text[event["messageId"]] = ""
        elif event["type"] == "TEXT_MESSAGE_CONTENT":
            text[event["messageId"]] += event["delta"]
    return list(text.items())


def snapshot(evts: list[dict[str, Any]]) -> list[tuple[str, str, Any]]:
    """The role, id and content of each message in the run's one MESSAGES_SNAPSHOT."""
    (event,) = [e for e in evts if e["type"] == "MESSAGES_SNAPSHOT"]
    return [(m["role"], m["id"], m.get("content")) for m in event["messages"]]


def run_error(evts: list[dict[str, Any]]) -> dict[str, Any]:
    """The run's RUN_ERROR, its one terminal event and its last."""
    terminal = [e for e in evts if e["type"] in ("RUN_ERROR", "RUN_FINISHED")]
    assert terminal == [evts[-1]] and evts[-1]["type"] == "RUN_ERROR"
    return evts[-1]


def mentions(evts: list[dict[str, Any]], words: str) -> list[str]:
    """The types of the events that hold `words` anywhere."""
    return [e["type"] for e in evts if words in json.dumps(e, ensure_ascii=False)]


@pytest.mark.parametrize("recording", PARTIAL)
def test_what_was_streamed_stays_and_the_error_is_only_the_runs_end(client, engine, recording):
    partial = PARTIAL[recording]
    message, code = ERROR[recording]
    engine.recordings = [recording]
    failed = run(client, [user("u1", "one")])

    # The failure is the run's end, in the engine's words and with the API's status, as before.
    error = run_error(failed)
    assert error["message"].startswith(message) and error.get("code") == code
    # Nothing else holds the error: no streamed text, no assistant content, no saved message.
    assert mentions(failed, "API Error") == ["RUN_ERROR"]

    said = streamed(failed)
    assert said and all(text == partial for _, text in said)
    # The snapshot is what the chat shows from here on and what is saved: the
    # user's message, then what was streamed, under the id it was streamed with.
    asked, *kept = snapshot(failed)
    assert asked == ("user", "u1", "one")
    if recording == "cut_each_time":
        # The engine streamed the same start once per try, and each try is a
        # message of its own in the chat. How many of them should stay is not
        # this test's matter: only that each is one that was streamed.
        assert kept and set(kept) <= {("assistant", id, partial) for id, _ in said}
    else:
        ((id, _),) = said
        assert kept == [("assistant", id, partial)]


def test_the_recorded_order_that_lost_the_half_answer():
    """What the fix is for: after the stream's message_stop, only the error, then the result."""
    kinds = [
        (m["type"], m.get("event", {}).get("type") or m.get("message", {}).get("model"))
        for m in RECORDED["refused"]
    ]
    assert kinds[-4:] == [
        ("stream_event", "content_block_stop"),
        ("stream_event", "message_stop"),
        ("assistant", "<synthetic>"),
        ("result", None),
    ]


def test_a_note_is_told_by_the_engines_mark_not_by_its_words():
    from agent.transcript import is_error_note

    for recording in ERROR:
        *_, note, _result = [parse_message(m) for m in RECORDED[recording]]
        assert isinstance(note, AssistantMessage) and note.model == "<synthetic>"
        assert note.error is not None and is_error_note(note)
        # Everything else the engine sent, the half answer it gave up on included, is none.
        assert not any(is_error_note(parse_message(m)) for m in RECORDED[recording][:-2])
    assert not any(is_error_note(parse_message(m)) for m in RECORDED["answered"])
    # The model saying the engine's words is an answer.
    words = RECORDED["refused"][-2]["message"]["content"][0]["text"]
    assert words.startswith("API Error: 400")
    answer = AssistantMessage(content=[TextBlock(text=words)], model="claude-sonnet-5")
    assert not is_error_note(answer)


def test_a_failure_before_any_output_sends_no_answer_at_all(client, engine):
    engine.recordings = ["no_output"]
    failed = run(client, [user("u1", "one")])
    error = run_error(failed)
    assert error["message"].startswith(ERROR["no_output"][0]) and error["code"] == "529"
    assert mentions(failed, "API Error") == ["RUN_ERROR"]
    # As before: no text, and no snapshot, since the run added no message.
    assert [e["type"] for e in failed if e["type"] != "CUSTOM"] == [
        "RUN_STARTED",
        "STATE_SNAPSHOT",
        "RUN_ERROR",
    ]
    assert [e["name"] for e in failed if e["type"] == "CUSTOM"] == [
        "system:init",
        "system:status",
        "system:api_retry",
        "system:api_retry",
    ]


@pytest.mark.parametrize("how", ["streamed", "in one piece"])
def test_an_answer_that_says_api_error_is_an_answer(client, engine, monkeypatch, how):
    """The model's own words, whatever they are: only the engine's mark makes a note."""
    words = "API Error: 529 Overloaded is what the log said, three times."
    if how == "streamed":
        # The answer that went well, saying these words instead.
        told = json.loads(json.dumps(RECORDED["answered"]).replace(ANSWER, words))
        deltas = [
            m["event"]["delta"]
            for m in told
            if m["type"] == "stream_event" and m["event"]["type"] == "content_block_delta"
        ]
        deltas[0]["text"], rest = words, deltas[1:]
        for delta in rest:
            delta["text"] = ""
        monkeypatch.setitem(RECORDED, "told", told)
        engine.recordings = ["told"]
    else:
        monkeypatch.setattr(engine, "reply", words)
    done = run(client, [user("u1", "What does the log say?")])

    assert types(done)[-1] == "RUN_FINISHED" and "RUN_ERROR" not in types(done)
    assert [text for _, text in streamed(done)] == [words]
    # Delivered and saved untouched.
    asked, *answers = [(role, content) for role, _, content in snapshot(done)]
    assert asked == ("user", "What does the log say?")
    assert answers and all(answer == ("assistant", words) for answer in answers)
    if how == "streamed":
        assert len(answers) == 1
    (content,) = [e["value"] for e in done if e.get("name") == "claude:assistant_content"]
    assert content["content"] == [{"type": "text", "text": words}]


def test_an_answer_that_goes_well_is_sent_as_before(client, engine):
    engine.recordings = ["answered"]
    done = run(client, [user("u1", "one")])
    ((id, text),) = streamed(done)
    assert text == ANSWER
    assert snapshot(done) == [("user", "u1", "one"), ("assistant", id, ANSWER)]
    assert [e["type"] for e in done if e["type"] not in ("CUSTOM", "TEXT_MESSAGE_CONTENT")] == [
        "RUN_STARTED",
        "STATE_SNAPSHOT",
        "TEXT_MESSAGE_START",
        "TEXT_MESSAGE_END",
        "MESSAGES_SNAPSHOT",
        "RUN_FINISHED",
    ]
    assert [e["name"] for e in done if e["type"] == "CUSTOM"] == [
        "system:init",
        "system:status",
        "claude:assistant_content",
    ]
    assert done[-1]["result"]["is_error"] is False


def test_the_message_after_an_interrupted_answer_keeps_it(client, engine):
    engine.recordings = ["refused", "answered"]
    partial = PARTIAL["refused"]
    failed = run(client, [user("u1", "one")])
    ((half, _),) = streamed(failed)

    # The browser sends the chat as the snapshot left it, and the next message.
    chat = [{"id": id, "role": role, "content": content} for role, id, content in snapshot(failed)]
    again = run(client, [*chat, user("u2", "two")])
    assert types(again)[-1] == "RUN_FINISHED"
    ((id, text),) = streamed(again)
    assert text == ANSWER
    # The half answer is still there, where it was, and the error is nowhere.
    assert snapshot(again) == [
        ("user", "u1", "one"),
        ("assistant", half, partial),
        ("user", "u2", "two"),
        ("assistant", id, ANSWER),
    ]
    assert mentions(again, "API Error") == []
    # The engine is asked with the new message alone: its session has the rest.
    assert [prompt for c in engine.created for prompt in c.prompts] == ["one", "two"]
