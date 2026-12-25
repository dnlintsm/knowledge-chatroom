"""A fake Claude: the adapter's session worker talks to it instead of Claude Code.

Every query is answered with `FakeClaude.reply` unless a test scripts something
else. `claude.script(...)` takes one turn per query to come, in order, across
the engine processes the adapter starts (one per run); queries past the end of
the script are answered as usual. So a test can fail a chat's first run and let
its second one through:

    claude.script(claude.start_failure(), claude.answer())

The turns that go wrong (an API error, a dead engine and an empty answer are
shaped like what Claude Code 2.1 was seen to send the adapter for them):

- `start_failure()`: the engine raises before any output (it could not start,
  or died as it was asked);
- `api_error()`: the engine reports the turn as failed at the API (a 529, say),
  before any output or, with `partial`, after some;
- `interrupted()`: some output, then the engine raises (its process died);
- `stalled()`: some output, then nothing: the turn waits until the test calls
  `claude.release()`, so the test can stop the run meanwhile (Stop in the chat);
- `empty()`: the turn ends normally without any text.
"""

from __future__ import annotations

import asyncio
import re
from collections.abc import AsyncIterator
from dataclasses import dataclass
from typing import Any, ClassVar
from uuid import uuid4

import claude_agent_sdk
import pytest
from claude_agent_sdk import AssistantMessage, ResultMessage, SystemMessage, TextBlock
from claude_agent_sdk.types import StreamEvent

SESSION = "11111111-2222-3333-4444-555555555555"


@dataclass(frozen=True)
class Turn:
    """What the fake engine does with one query."""

    kind: str = "answer"
    # Streamed word by word before the turn goes wrong.
    partial: str = ""
    # The text of the exception the engine raises, or of the API error it reports.
    error: str = ""
    # The API's HTTP status, for an API error.
    status: int | None = None


class FakeClaude:
    """Stands in for claude_agent_sdk.ClaudeSDKClient; answers every query with `reply`, or as scripted."""

    reply = "Hello from the fake model"
    created: ClassVar[list[FakeClaude]] = []
    # The turns of the queries to come (script); empty: every query is answered.
    turns: ClassVar[list[Turn]] = []

    def __init__(self, options: Any = None) -> None:
        self.options = options
        self.prompts: list[Any] = []
        self.model_changes: list[str] = []
        self._turn: Turn | None = None
        # Set while a stalled turn waits, by the turn itself.
        self._released: asyncio.Event | None = None
        FakeClaude.created.append(self)

    # ---- What a test scripts ------------------------------------------------

    @classmethod
    def script(cls, *turns: Turn) -> None:
        """The turns of the next queries, in order; later queries are answered with `reply`."""
        cls.turns = list(turns)

    @staticmethod
    def answer() -> Turn:
        return Turn()

    @staticmethod
    def start_failure(error: str = "The engine could not start") -> Turn:
        return Turn("start_failure", error=error)

    @staticmethod
    def api_error(status: int = 529, partial: str = "") -> Turn:
        return Turn(
            "api_error", partial=partial, error=f"API Error: {status} Overloaded", status=status
        )

    @staticmethod
    def interrupted(
        partial: str = "Hello from", error: str = "The engine stopped answering"
    ) -> Turn:
        return Turn("interrupted", partial=partial, error=error)

    @staticmethod
    def stalled(partial: str = "Hello from") -> Turn:
        return Turn("stalled", partial=partial)

    @staticmethod
    def empty() -> Turn:
        return Turn("empty")

    @classmethod
    async def until_stalled(cls) -> None:
        """Waits until a stalled turn has streamed its part and is waiting."""
        while not any(c._released is not None and not c._released.is_set() for c in cls.created):
            await asyncio.sleep(0.01)

    @classmethod
    def release(cls) -> None:
        """Lets every stalled turn end, as the engine's own turn does when nobody reads it any more."""
        for client in cls.created:
            if client._released is not None:
                client._released.set()

    # ---- The SDK client -----------------------------------------------------

    async def connect(self) -> None:
        pass

    async def disconnect(self) -> None:
        pass

    async def interrupt(self) -> None:
        self.release()

    async def set_model(self, model: str) -> None:
        self.model_changes.append(model)

    async def query(self, prompt: Any, session_id: str = "default") -> None:
        if not isinstance(prompt, str):
            prompt = [message async for message in prompt]
        self.prompts.append(prompt)
        self._turn = FakeClaude.turns.pop(0) if FakeClaude.turns else Turn()
        if self._turn.kind == "start_failure":
            raise RuntimeError(self._turn.error)

    async def receive_response(self) -> AsyncIterator[Any]:
        turn, self._turn = self._turn or Turn(), None
        yield SystemMessage(subtype="init", data={"session_id": SESSION})
        for event in streamed(turn.partial):
            yield event
        if turn.kind == "interrupted":
            raise RuntimeError(turn.error)
        if turn.kind == "stalled":
            self._released = asyncio.Event()
            await self._released.wait()
        if turn.kind == "api_error":
            # Claude Code puts the error in an answer of its own, then in the result.
            yield AssistantMessage(
                content=[TextBlock(text=turn.error)], model="<synthetic>", error="server_error"
            )
            yield result(turn.error, is_error=True, api_error_status=turn.status)
            return
        if turn.kind in ("empty", "stalled"):
            yield result("")
            return
        yield AssistantMessage(content=[TextBlock(text=self.reply)], model="fake")
        yield result(self.reply)


def streamed(text: str) -> list[StreamEvent]:
    """The start of an answer as the API streams it, a word at a time; nothing for no text."""
    if not text:
        return []
    events: list[dict[str, Any]] = [
        {"type": "message_start", "message": {"id": f"msg_{uuid4().hex}"}},
        {"type": "content_block_start", "index": 0, "content_block": {"type": "text", "text": ""}},
    ]
    events += [
        {"type": "content_block_delta", "index": 0, "delta": {"type": "text_delta", "text": word}}
        for word in re.split(r"(?<= )", text)
    ]
    return [StreamEvent(uuid=str(uuid4()), session_id=SESSION, event=event) for event in events]


def result(text: str, is_error: bool = False, api_error_status: int | None = None) -> ResultMessage:
    return ResultMessage(
        subtype="success",
        duration_ms=1,
        duration_api_ms=1,
        is_error=is_error,
        num_turns=1,
        session_id=SESSION,
        result=text,
        api_error_status=api_error_status,
    )


@pytest.fixture
def claude(monkeypatch: pytest.MonkeyPatch) -> type[FakeClaude]:
    FakeClaude.created = []
    FakeClaude.turns = []
    monkeypatch.setattr(claude_agent_sdk, "ClaudeSDKClient", FakeClaude)
    # The fake writes no transcripts: its sessions are there for the asking, so a
    # chat's next run resumes the session its first one started (sessions.py).
    monkeypatch.setattr(claude_agent_sdk, "get_session_info", lambda sid, directory=None: {})
    return FakeClaude
