"""Stop in the chat: the run's engine is ended, and only then is the chat free.

Stop closes the request to this server, and so does a dropped connection. The
server (Starlette under uvicorn) then cancels the request's task. The engine's
shutdown used to be awaited in that task, where it was cut short at once: the
Claude Code process lived on, went on asking the model (its retries, a stalled
answer, the rest of a tool loop), could write a late answer into the chat's
session, and the next message ran a second engine on that session beside it.

The engine here is a stand-in with a process of its own, like the real one: a
turn goes on whether or not anyone reads it, and the process is only gone once
a disconnect ran to its end (a disconnect that is cancelled leaves it running,
which is what the real SDK's was seen to do). Requests are made the way uvicorn
hands them to the app, so a test can hang up on one.
"""

from __future__ import annotations

import asyncio
import json
from collections.abc import AsyncIterator, Callable
from typing import Any, ClassVar

import claude_agent_sdk
import httpx
import pytest
from ag_ui.core import RunAgentInput
from claude_agent_sdk import AssistantMessage, ResultMessage, SystemMessage, TextBlock
from conftest import SESSION, result, streamed
from test_app import LOCAL, OPEN_FILE, no_skills, run_input

from agent import engine as engine_module
from agent.adapter import ChatroomAdapter
from agent.app import create_app, make_adapter

BROWSER_TOOLS = [{"name": "writeWorkspaceFile", "description": "Writes a file", "parameters": {}}]


class Engine:
    """
    Stands in for claude_agent_sdk.ClaudeSDKClient and the Claude Code process
    behind it. `Engine.script(...)` names the turns of the queries to come:

    - "answer": answers at once;
    - "stalled": some text, then nothing until it is interrupted or released;
    - "late": nothing for LATE_SECONDS (the model refuses, the engine waits and
      asks again), then the answer, unless it is interrupted first;
    - "deaf": like "stalled", and it never answers an interrupt.
    """

    reply = "Hello from the engine"
    LATE_SECONDS = 0.3
    # How long the SDK's disconnect takes: it closes the input and waits for the process.
    CLOSE_SECONDS = 0.05

    made: ClassVar[list[Engine]] = []
    turns: ClassVar[list[str]] = []
    # How long an engine takes to start.
    start_seconds: ClassVar[float] = 0.0
    # What happened, in order: "started 1", "asked 1", "interrupted 1", "gone 1", ...
    log: ClassVar[list[str]] = []
    # What the engines wrote to their sessions: the prompts they took and the answers they gave.
    session: ClassVar[list[str]] = []
    most_alive: ClassVar[int] = 0

    def __init__(self, options: Any = None) -> None:
        self.options = options
        self.number = len(Engine.made) + 1
        self.prompts: list[str] = []
        self.interrupts = 0
        self.alive = False
        self._out: asyncio.Queue[Any] = asyncio.Queue()
        self._turn: asyncio.Task[None] | None = None
        self._deaf = False
        self._released = asyncio.Event()
        Engine.made.append(self)

    @classmethod
    def reset(cls) -> None:
        cls.made, cls.turns, cls.log, cls.session = [], [], [], []
        cls.start_seconds, cls.most_alive = 0.0, 0

    @classmethod
    def script(cls, *turns: str) -> None:
        cls.turns = list(turns)

    @classmethod
    def release(cls) -> None:
        """Lets every stalled turn go on to its answer."""
        for made in cls.made:
            made._released.set()

    def _note(self, what: str) -> None:
        Engine.log.append(f"{what} {self.number}")

    # ---- The SDK client -----------------------------------------------------

    async def connect(self) -> None:
        self.alive = True
        self._note("started")
        Engine.most_alive = max(Engine.most_alive, sum(e.alive for e in Engine.made))
        await asyncio.sleep(Engine.start_seconds)

    async def disconnect(self) -> None:
        # Cancelled in here, the process is never told to go.
        await asyncio.sleep(Engine.CLOSE_SECONDS)
        if self._turn is not None:
            self._turn.cancel()
        self.alive = False
        self._note("gone")

    async def interrupt(self) -> None:
        self.interrupts += 1
        if self._deaf:
            await asyncio.Event().wait()
        if self._turn is not None and not self._turn.done():
            self._note("interrupted")
            self._turn.cancel()

    async def query(self, prompt: Any, session_id: str = "default") -> None:
        assert isinstance(prompt, str)
        self.prompts.append(prompt)
        self._note("asked")
        Engine.session.append(f"asked: {words(prompt)}")
        kind = Engine.turns.pop(0) if Engine.turns else "answer"
        self._deaf = kind == "deaf"
        self._turn = asyncio.create_task(self._work(kind, prompt))

    async def _work(self, kind: str, prompt: str) -> None:
        """The process at its turn: it goes on to the end unless it is interrupted or killed."""
        self._out.put_nowait(SystemMessage(subtype="init", data={"session_id": SESSION}))
        try:
            if kind in ("stalled", "deaf"):
                for event in streamed("Hello from"):
                    self._out.put_nowait(event)
                await self._released.wait()
            if kind == "late":
                await asyncio.sleep(Engine.LATE_SECONDS)
        except asyncio.CancelledError:
            if self.alive:
                # Interrupted: the turn ends without an answer.
                self._out.put_nowait(result(""))
            return
        Engine.session.append(f"answered: {words(prompt)}")
        self._out.put_nowait(AssistantMessage(content=[TextBlock(text=self.reply)], model="fake"))
        self._out.put_nowait(result(self.reply))

    async def receive_response(self) -> AsyncIterator[Any]:
        while True:
            message = await self._out.get()
            yield message
            if isinstance(message, ResultMessage):
                return


def words(prompt: str) -> str:
    """The user's own words in a prompt, without the workspace note in front."""
    return prompt.rsplit("\n\n", 1)[-1]


@pytest.fixture
def engines(claude, monkeypatch: pytest.MonkeyPatch) -> type[Engine]:
    Engine.reset()
    monkeypatch.setattr(claude_agent_sdk, "ClaudeSDKClient", Engine)
    return Engine


class Call:
    """
    One POST /agent/report, handed to the app the way uvicorn does (an ASGI
    HTTP scope of spec 2.3, for which Starlette watches for the caller leaving
    and cancels the response's task). `hang_up()` is the caller leaving.
    """

    def __init__(self, app: Any, body: dict[str, Any]) -> None:
        self.events: list[dict[str, Any]] = []
        self._hung_up = asyncio.Event()
        raw = json.dumps(body).encode()
        asked = False
        scope = {
            "type": "http",
            "asgi": {"version": "3.0", "spec_version": "2.3"},
            "http_version": "1.1",
            "method": "POST",
            "scheme": "http",
            "path": "/agent/report",
            "raw_path": b"/agent/report",
            "query_string": b"",
            "root_path": "",
            "headers": [
                (b"content-type", b"application/json"),
                (b"accept", b"text/event-stream"),
                (b"content-length", str(len(raw)).encode()),
            ],
            "client": ("127.0.0.1", 50000),
            "server": ("127.0.0.1", 9300),
        }

        async def receive() -> dict[str, Any]:
            nonlocal asked
            if not asked:
                asked = True
                return {"type": "http.request", "body": raw, "more_body": False}
            await self._hung_up.wait()
            return {"type": "http.disconnect"}

        async def send(message: dict[str, Any]) -> None:
            if message["type"] != "http.response.body":
                return
            for line in message.get("body", b"").decode().splitlines():
                if line.startswith("data: "):
                    self.events.append(json.loads(line[6:]))

        self.task = asyncio.create_task(app(scope, receive, send))

    def types(self) -> list[str]:
        return [event["type"] for event in self.events]

    def text(self) -> str:
        return "".join(
            e.get("delta", "") for e in self.events if e["type"] == "TEXT_MESSAGE_CONTENT"
        )

    def hang_up(self) -> None:
        self._hung_up.set()

    async def over(self) -> None:
        """Waits until the server is done with the request."""
        await asyncio.wait_for(asyncio.shield(self.task), 5)


async def until(what: Callable[[], Any], seconds: float = 5.0) -> None:
    async with asyncio.timeout(seconds):
        while not what():
            await asyncio.sleep(0.005)


def body_for(text: str, thread: str = "t1", tools: bool = True, **kwargs: Any) -> dict[str, Any]:
    body = run_input(text, thread=thread, user=LOCAL, **kwargs)
    # The real app's runs always bring the browser's tools.
    body["tools"] = BROWSER_TOOLS if tools else []
    return body


def free(adapter: ChatroomAdapter) -> bool:
    """Whether nothing is held for any run: no thread, no run folder, no worker."""
    locks = [
        *adapter._admissions.values(),
        *adapter._folders.values(),
        *adapter._run_locks.values(),
    ]
    return not (any(lock.locked() for lock in locks) or adapter._in_use or adapter._workers)


def stopped_run(test: Callable[[Any, ChatroomAdapter], Any], tmp_path: Any) -> None:
    """Runs `test(app, adapter)` against a server with run folders, as deployed."""
    env = {"AUTH_MODE": "local", "AGENT_PY_WORKDIR": str(tmp_path)}
    adapter = make_adapter(env, transport=httpx.MockTransport(no_skills))
    app = create_app(env=env, adapter=adapter)

    async def scenario() -> None:
        async with app.router.lifespan_context(app):
            await test(app, adapter)

    asyncio.run(scenario())


@pytest.mark.parametrize("tools", [True, False], ids=["with the browser's tools", "without tools"])
@pytest.mark.parametrize("turn", ["stalled", "late"])
def test_stop_ends_the_engine_and_frees_the_chat(engines, tmp_path, turn, tools):
    async def test(app: Any, adapter: ChatroomAdapter) -> None:
        engines.script(turn)
        call = Call(app, body_for("one", tools=tools))
        await until(lambda: engines.made and engines.made[0].prompts)
        if turn == "stalled":
            await until(lambda: call.text() == "Hello from")
        call.hang_up()
        await call.over()
        engine = engines.made[0]
        await until(lambda: not engine.alive and free(adapter))
        # It was asked to stop, which is what ends the request it has at the model.
        assert engine.interrupts >= 1
        assert engines.log == ["started 1", "asked 1", "interrupted 1", "gone 1"]
        # The caller left before any end of the run could be sent to it.
        assert call.types()[0] == "RUN_STARTED"
        assert "RUN_FINISHED" not in call.types() and "RUN_ERROR" not in call.types()
        assert call.text() == ("Hello from" if turn == "stalled" else "")

    stopped_run(test, tmp_path)


def test_a_stopped_run_writes_nothing_afterwards(engines, tmp_path):
    """The turn was on its way to an answer: after Stop none reaches the session, and no note is on record."""

    async def test(app: Any, adapter: ChatroomAdapter) -> None:
        engines.script("late")
        call = Call(app, body_for("one", context=OPEN_FILE))
        await until(lambda: engines.made and engines.made[0].prompts)
        call.hang_up()
        await call.over()
        sent = len(call.events)
        await asyncio.sleep(engines.LATE_SECONDS * 2)
        assert engines.session == ["asked: one"]
        assert len(call.events) == sent
        assert not engines.made[0].alive
        # The run did not end its turn, so the next message brings the workspace note again.
        assert "t1" not in adapter._notes

    stopped_run(test, tmp_path)


def test_the_next_message_runs_once_the_stopped_engine_is_gone(engines, tmp_path):
    async def test(app: Any, adapter: ChatroomAdapter) -> None:
        engines.script("late", "answer")
        first = Call(app, body_for("one"))
        await until(lambda: engines.made and engines.made[0].prompts)
        first.hang_up()
        # At once, as when the user sends again right after Stop.
        second = Call(app, body_for("two"))
        await second.over()
        assert (second.types()[0], second.types()[-1]) == ("RUN_STARTED", "RUN_FINISHED")
        assert second.text() == engines.reply
        # One engine at a time on the chat's session, and no late answer to "one" in it.
        assert engines.most_alive == 1
        assert engines.log.index("gone 1") < engines.log.index("started 2")
        assert engines.session == ["asked: one", "asked: two", "answered: two"]
        await until(lambda: free(adapter))

    stopped_run(test, tmp_path)


def test_stop_leaves_other_chats_and_other_users_running(engines, tmp_path):
    async def test(app: Any, adapter: ChatroomAdapter) -> None:
        async def others(thread: str, user: str) -> list[Any]:
            body = run_input("hello", thread=thread, user={"id": user, "signed_in": True})
            return [e async for e in adapter.run(RunAgentInput.model_validate(body), user=user)]

        engines.script("stalled", "stalled", "answer")
        stopped = Call(app, body_for("one", thread="mine"))
        await until(lambda: stopped.text() == "Hello from")
        # Another user's chat, at its turn; and this user's other chat, which waits for the run folder.
        theirs = asyncio.create_task(others("theirs", "bob"))
        await until(lambda: len(engines.made) == 2 and engines.made[1].prompts)
        waiting = Call(app, body_for("three", thread="mine-too"))
        await asyncio.sleep(0.05)
        assert len(engines.made) == 2

        stopped.hang_up()
        await waiting.over()
        mine, bobs, mine_too = engines.made
        # Only the stopped run's engine was touched.
        assert (mine.interrupts, bobs.interrupts, mine_too.interrupts) == (1, 0, 0)
        assert bobs.alive and not theirs.done()
        # The waiting chat ran once the stopped engine was gone, to its end.
        assert engines.log.index("gone 1") < engines.log.index("started 3")
        assert waiting.types()[-1] == "RUN_FINISHED" and waiting.text() == engines.reply
        # The other user's run goes on to its own end.
        engines.release()
        answered = await asyncio.wait_for(theirs, 5)
        assert str(answered[-1].type.value) == "RUN_FINISHED"
        assert engines.session.count("answered: hello") == 1
        assert bobs.interrupts == 0
        await until(lambda: free(adapter))

    stopped_run(test, tmp_path)


def test_an_engine_that_does_not_answer_is_cut_off(engines, tmp_path, monkeypatch):
    monkeypatch.setattr(engine_module, "INTERRUPT_SECONDS", 0.1)

    async def test(app: Any, adapter: ChatroomAdapter) -> None:
        engines.script("deaf")
        call = Call(app, body_for("one"))
        await until(lambda: call.text() == "Hello from")
        call.hang_up()
        await call.over()
        engine = engines.made[0]
        await until(lambda: not engine.alive and free(adapter))
        assert engine.interrupts == 1
        assert engines.log == ["started 1", "asked 1", "gone 1"]

    stopped_run(test, tmp_path)


def test_stop_while_the_engine_starts_gives_it_no_prompt(engines, tmp_path):
    async def test(app: Any, adapter: ChatroomAdapter) -> None:
        engines.start_seconds = 0.2
        call = Call(app, body_for("one"))
        await until(lambda: "RUN_STARTED" in call.types())
        call.hang_up()
        await call.over()
        engine = engines.made[0]
        await until(lambda: not engine.alive and free(adapter))
        # It finished starting, was told to shut down, and never saw the message.
        assert engines.log == ["started 1", "gone 1"]
        assert engine.prompts == [] and engines.session == []

    stopped_run(test, tmp_path)


def test_closing_a_runs_stream_returns_when_its_engine_is_gone(engines, tmp_path):
    """Not a request this time: whoever reads adapter.run and closes it early."""

    async def test(app: Any, adapter: ChatroomAdapter) -> None:
        engines.script("stalled")
        stream = adapter.run(RunAgentInput.model_validate(body_for("one")))
        async for event in stream:
            if getattr(event, "delta", "") == "from":
                break
        await asyncio.wait_for(stream.aclose(), 5)
        engine = engines.made[0]
        assert engine.interrupts == 1 and not engine.alive
        assert free(adapter)

    stopped_run(test, tmp_path)


def test_shutdown_waits_for_a_stopped_runs_engine(engines, tmp_path):
    async def test(app: Any, adapter: ChatroomAdapter) -> None:
        engines.script("stalled")
        call = Call(app, body_for("one"))
        await until(lambda: call.text() == "Hello from")
        call.hang_up()
        await call.over()
        await adapter.shutdown()
        assert not engines.made[0].alive

    stopped_run(test, tmp_path)


@pytest.mark.parametrize("tools", [True, False], ids=["with the browser's tools", "without tools"])
@pytest.mark.parametrize("after", [0.0, 0.05, 0.1, 0.15, 0.25])
def test_stop_as_a_run_ends_by_itself_lets_its_engine_close(
    engines, tmp_path, monkeypatch, tools, after
):
    """
    The turn is over and the run is closing its engine when the caller leaves:
    the closing goes on to its end. Cut short there, the process would stay.
    """
    monkeypatch.setattr(engines, "CLOSE_SECONDS", 0.2)

    async def test(app: Any, adapter: ChatroomAdapter) -> None:
        call = Call(app, body_for("one", tools=tools))
        # The engine answers at once, so from here on the run is on its way out.
        await until(lambda: engines.made and engines.made[0].prompts)
        await asyncio.sleep(after)
        call.hang_up()
        await call.over()
        engine = engines.made[0]
        await until(lambda: free(adapter))
        assert not engine.alive
        assert engines.log == ["started 1", "asked 1", "gone 1"]
        assert engines.session == ["asked: one", "answered: one"]

    stopped_run(test, tmp_path)


@pytest.mark.parametrize("tools", [True, False], ids=["with the browser's tools", "without tools"])
def test_a_run_that_ends_by_itself_is_not_interrupted(engines, tmp_path, tools):
    """The way a run ends when nobody stops it is as it was."""

    async def test(app: Any, adapter: ChatroomAdapter) -> None:
        call = Call(app, body_for("one", tools=tools))
        await call.over()
        assert (call.types()[0], call.types()[-1]) == ("RUN_STARTED", "RUN_FINISHED")
        assert call.text() == engines.reply
        engine = engines.made[0]
        assert engine.interrupts == 0
        assert engines.session == ["asked: one", "answered: one"]
        # A run in a run folder ends its engine with it.
        await until(lambda: not engine.alive and free(adapter))
        assert engines.log == ["started 1", "asked 1", "gone 1"]

    stopped_run(test, tmp_path)
