"""Sends one request to the chat agent and stops at the first skill or tool it picks.

The run is a chat run like any other: `make_adapter` with the agent's own prompt, options and
hooks, a real Claude Code engine, and the model of ANTHROPIC_BASE_URL. Only what is around it
is a stand-in (workspace.py). A PreToolUse hook ahead of the agent's own sees every tool call:
looking around (listing and reading files) goes on, and anything else is the pick. That call is
refused and ends the run, so no skill is followed, nothing is written and no server is asked.
"""

from __future__ import annotations

import asyncio
import re
import tempfile
import time
import uuid
from collections.abc import AsyncGenerator, Callable, Mapping, Sequence
from contextlib import aclosing, asynccontextmanager
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, cast

import httpx
from ag_ui.core import (
    CustomEvent,
    RunAgentInput,
    RunErrorEvent,
    ToolCallStartEvent,
)
from claude_agent_sdk import HookContext, HookInput, HookJSONOutput, HookMatcher

from agent.adapter import ChatroomAdapter
from agent.app import make_adapter
from agent.memory import ASK_USER_TOOL
from agent.workspace import SERVER_NAME

from .cases import ASK, NONE, Case, tools_of
from .workspace import BROWSER, TestApi, app_context

PICKED = "The routing test has what it needs. Stop here."
# Tools that only look around: the pick is still to come.
_LOOKS = re.compile(
    rf"^(Read|Glob|Grep|ToolSearch|mcp__{SERVER_NAME}__(list|read|search)_\w+"
    r"|mcp__ag_ui__ag_ui_update_state)$"
)
_SERVER_TOOL = re.compile(r"^mcp__(.+?)__")


def pick_of(tool: str, tool_input: Any, servers: Sequence[str]) -> str | None:
    """What a tool call says about the run's pick; None while it only looks around."""
    if _LOOKS.match(tool):
        return None
    if tool == "Skill":
        name = tool_input.get("skill") if isinstance(tool_input, dict) else None
        return name if isinstance(name, str) and name else NONE
    if tool.rsplit("__", 1)[-1] == ASK_USER_TOOL:
        return ASK
    server = _SERVER_TOOL.match(tool)
    if server and server[1] in servers:
        return tools_of(server[1])
    # It started on the work itself (a file, an experiment) without a skill.
    return NONE


@dataclass
class Result:
    """What one run of a request led to."""

    case: str
    # None: the run failed.
    pick: str | None
    error: str | None = None
    # The tools it looked around with first.
    looked: list[str] = field(default_factory=list)
    seconds: float = 0.0


class _Watch:
    """The first pick of a run."""

    def __init__(self, servers: Sequence[str]) -> None:
        self.servers = servers
        self.pick: str | None = None
        self.looked: list[str] = []

    def see(self, tool: str, tool_input: Any) -> bool:
        """Whether the run is over for the test."""
        if self.pick is None:
            self.pick = pick_of(tool, tool_input, self.servers)
            if self.pick is None:
                self.looked.append(tool)
        return self.pick is not None

    async def hook(
        self, input_data: HookInput, _tool_use_id: str | None, _context: HookContext
    ) -> HookJSONOutput:
        call = cast(Mapping[str, Any], input_data)
        if not self.see(str(call.get("tool_name")), call.get("tool_input")):
            return {}
        return {
            "continue_": False,
            "stopReason": PICKED,
            "hookSpecificOutput": {
                "hookEventName": "PreToolUse",
                "permissionDecision": "deny",
                "permissionDecisionReason": PICKED,
            },
        }


class Router:
    """The chat agent on one model, for as many requests as are asked."""

    def __init__(self, adapter: ChatroomAdapter, api: TestApi, model: str) -> None:
        self.adapter = adapter
        self.api = api
        self.model = model
        self._files = api.files()
        self._watches: dict[str, _Watch] = {}
        build = adapter.build_options

        def watched(input_data: Any = None, thread_id: str | None = None, *args: Any, **kw: Any):
            options = build(input_data, thread_id, *args, **kw)
            watch = self._watches.get(thread_id or "")
            if watch:
                hooks: dict[str, list[Any]] = dict(cast(Any, options.hooks) or {})
                hooks["PreToolUse"] = [
                    HookMatcher(hooks=[watch.hook]),
                    *hooks.get("PreToolUse", []),
                ]
                options.hooks = cast(Any, hooks)
            return options

        adapter.build_options = watched  # type: ignore[method-assign]

    async def ask(self, case: Case, user: str) -> Result:
        """One run of a request in a new chat. `user`: runs of one user wait for each other."""
        thread = f"routing-{uuid.uuid4().hex}"
        watch = self._watches[thread] = _Watch(list(self.api.servers))
        result = Result(case.id, None)
        started = time.monotonic()
        try:
            stream = cast(Any, self.adapter.run(self._input(case, thread), user=user))
            async with aclosing(stream):
                async for event in stream:
                    if isinstance(event, RunErrorEvent):
                        result.error = event.message
                    elif isinstance(event, ToolCallStartEvent):
                        # The question card's call ends the run before a hook hears of it.
                        if event.tool_call_name.rsplit("__", 1)[-1] == ASK_USER_TOOL:
                            watch.see(event.tool_call_name, None)
                    elif isinstance(event, CustomEvent) and event.name == "server_unavailable":
                        result.error = f"an MCP server is missing: {event.value}"
        except Exception as err:
            result.error = str(err) or type(err).__name__
        finally:
            del self._watches[thread]
        result.seconds = round(time.monotonic() - started, 1)
        result.looked = watch.looked
        # A pick stands, however the stopped run ended. Without one, a run that failed picked
        # nothing we know of, and one that ended answered without a skill.
        if watch.pick is not None:
            result.pick, result.error = watch.pick, None
        elif result.error is None:
            result.pick = NONE
        return result

    def _input(self, case: Case, thread: str) -> RunAgentInput:
        return RunAgentInput.model_validate(
            {
                "threadId": thread,
                "runId": f"{thread}-run",
                "state": {},
                "messages": [{"id": "m1", "role": "user", "content": case.text}],
                "tools": [BROWSER["askUser"]],
                "context": app_context(self._files, case.open),
                "forwardedProps": {
                    "knowledge_chatroom": {
                        "version": 2,
                        "user": {"id": "local", "signed_in": False},
                        "storage": "server",
                    }
                },
            }
        )


@asynccontextmanager
async def router(
    model: str, api: TestApi, env: Mapping[str, str], timeout: float
) -> AsyncGenerator[Router]:
    """The chat agent on `model`, set up as the server does from `env`, in a temporary folder."""
    with tempfile.TemporaryDirectory(prefix="routing-", ignore_cleanup_errors=True) as folder:
        adapter = make_adapter(
            {
                **env,
                "CLAUDE_MODEL": model,
                "CHAT_MODELS": "",
                # Scripts would only matter once a skill is followed.
                "SKILL_SCRIPTS": "",
                "AGENT_PY_WORKDIR": str(Path(folder)),
                "AGENT_RUN_TIMEOUT_SECONDS": str(timeout),
                "LOCAL_AGENT_URL": "http://routing-test.invalid",
            },
            transport=httpx.MockTransport(api.handle),
        )
        try:
            yield Router(adapter, api, model)
        finally:
            await adapter.shutdown()


async def run_all(
    router: Router,
    cases: Sequence[Case],
    repeat: int,
    jobs: int,
    done: Callable[[Result], None] = lambda _: None,
) -> list[Result]:
    """Every request `repeat` times, `jobs` at once, in the order of `cases`."""
    todo = [case for case in cases for _ in range(repeat)]
    results: list[Result | None] = [None] * len(todo)
    waiting = iter(enumerate(todo))

    async def work(user: str) -> None:
        for i, case in waiting:
            result = await router.ask(case, user)
            results[i] = result
            done(result)

    await asyncio.gather(*(work(f"routing-{n}") for n in range(jobs)))
    return [r for r in results if r is not None]
