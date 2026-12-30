"""ClaudeAgentAdapter with the chatroom's per-run handling.

The adapter keeps one Claude session per thread and builds its options once, on
the thread's first run. Three things change that for this app:

- The system prompt stays the same for the whole chat. The adapter would append
  the first run's `context` and `state` to it, and they go out of date as the
  user moves around; each run brings them in a <workspace> note instead
  (place.py), in front of the user's message, whenever the note changed. A run
  that continues after a browser tool (openRun, openWorkspaceFile, ...) has no
  user message, so its note goes after that tool's result. The session counts
  as having a note once the engine ends the turn that brought it; a run that
  fails or is stopped leaves it to the next message (_run_in_folder).
- `forwardedProps` come from the browser. The adapter turns whitelisted keys
  (`model`, `resume`, `max_budget_usd`, ...) into SDK options, so a browser
  could pass arbitrary SDK settings. They are dropped. The app reads the
  namespaced model choice separately and checks it against the deployment's models.
- No built-in Claude Code tools (Bash, Read, Write, ...): the model works on
  the workspace through the browser's tools and this agent's workspace tools
  (workspace.py), which call the storage API with the run's storage token.
- Skills (skills.py): each run asks `api` for the user's skills in
  this chat, starts in the user's own folder holding them, and only /name for
  one of them stays a command. Each skill used goes to the chat as a
  `skill_used` event after RUN_STARTED.
  With SKILL_SCRIPTS=on, a run with a skill that ships scripts also gets Bash,
  sandboxed, with a stand-in API key (scripts.py, keyproxy.py).
- Working folder (workdir.py): the user's folder holds a read-only copy of the
  workspace files they can read, synced at the start of each run, which Claude
  searches with Read, Glob and Grep (confined to the folder); save_file stores
  a file from the folder in the workspace. AGENT_WORKDIR=off turns it off.
- Memory (memory.py): with the run's memory token, the system prompt gets the
  memory section and Claude the memory_* and chats_* tools, run by the agent
  server's /memory/agent. Each note they read or change goes to the chat as a
  `memory` event.
- Outside MCP servers (mcp.py): the servers `api` gives the run (GET
  /plugins/run, with its skills), each with the user's tokens for it, and the
  chat's tool chips in the prompt.
- Revocation (revocation.py): a run whose user is removed from its workspace,
  or sees it archived, stops at the next tool boundary.
- Stop: a run goes on in a task of its own, so a caller that leaves (Stop in
  the chat closes the request) ends its engine too, and the chat and the run
  folder are taken until that engine is gone (run, engine.py).
"""

from __future__ import annotations

import asyncio
import base64
import contextlib
import json
import logging
import math
import os
import time
from collections import Counter, OrderedDict
from collections.abc import AsyncGenerator, AsyncIterator, Mapping, Sequence
from contextlib import aclosing, asynccontextmanager
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, cast
from weakref import WeakValueDictionary

import httpx
from ag_ui.core import (
    AssistantMessage,
    BaseEvent,
    CustomEvent,
    EventType,
    RunAgentInput,
    RunErrorEvent,
    RunFinishedEvent,
    TextInputContent,
    ToolCallStartEvent,
    ToolMessage,
    UserMessage,
)
from ag_ui_claude_sdk import ClaudeAgentAdapter

from .engine import CLOSE_SECONDS, closing, end_engine
from .keyproxy import KeyProxy, KeyRoute
from .mcp import (
    McpServer,
    RunServers,
    chips_from,
    exchange_tokens,
    run_servers,
    servers_from_run,
    servers_in_run,
    trade_tokens,
)
from .memory import ASK_USER_TOOL, RunMemory, fetch_memory, memory_tools, taint_hook
from .place import carries_content, chatroom_props, workspace_note
from .prompt import DEFAULT_ASSISTANT_NAME
from .relay import Grant, Outcome, Relay, Route, reach_loopback
from .revocation import membership_hooks
from .scripts import Scripts, needs_scripts, script_options
from .sessions import SessionStore, no_profile
from .skills import (
    RunSkill,
    Trigger,
    fetch_run,
    materialize,
    run_folder,
    run_skills,
    skill_options,
    slash_command,
)
from .transcript import TranscriptEvents, without_error_notes
from .workdir import (
    CONFINED_TOOLS,
    Limits,
    Summary,
    clear_workdir,
    confine_hook,
    mark_used,
    remove_idle,
    sync_workdir,
    workdir_prompt,
)
from .workspace import (
    STORAGE_TIMEOUT,
    Storage,
    WorkspaceError,
    file_tools,
    server,
    tool_names,
)

logger = logging.getLogger("agent")


@dataclass
class Run:
    """What a thread's latest run has: its folder, skills and memory, and events not yet sent."""

    cwd: Path | None = None
    model: str | None = None
    skills: Sequence[RunSkill] = ()
    memory: RunMemory | None = None
    servers: RunServers | None = None
    # The relay's routes to its servers with `tokenExchange` (relay.py), closed when it ends.
    routes: list[Route] = field(default_factory=list)
    # How a run with scripts reaches Anthropic (keyproxy.py); None: no scripts.
    keys: KeyRoute | None = None
    # The workspace copy in `cwd` (workdir.py); None: the run has none.
    workdir: Summary | None = None
    # (name, value) of CUSTOM events for the chat: skill_used, memory, server_unavailable.
    pending: list[tuple[str, Any]] = field(default_factory=list)
    # The server_unavailable events so far.
    unavailable: list[dict[str, str]] = field(default_factory=list)
    # Whether the run had read outside content before it began (_needs_review).
    review: bool = False


@dataclass
class LiveRun:
    """A run under way, in a task of its own (ChatroomAdapter.run)."""

    thread_id: str
    # What the run gives, for whoever asked for it; None once it is over. The run
    # does not wait for its reader: what is not read yet waits here.
    events: asyncio.Queue[BaseEvent | None] = field(default_factory=asyncio.Queue)
    task: asyncio.Task[None] | None = None
    # The engine's worker (the library's SessionWorker), once the run started one.
    worker: Any = None
    # Whether the run gave its last event: what is left of it is its own way out.
    over: bool = False


# How often, at most, a starting run looks for idle run folders to remove.
SWEEP_EVERY_SECONDS = 3600.0


class _StillBusy(Exception):
    """The run folder stayed taken for as long as a run could wait for it."""


def token_expiry(token: str | None) -> float | None:
    """
    When one of the app's tokens expires (its `exp`), or None when it doesn't
    say. Read without checking the signature: `api` checks the token on every
    call, and here the time only bounds a wait.
    """
    try:
        payload = (token or "").split(".")[1]
        claims = json.loads(base64.urlsafe_b64decode(payload + "=" * (-len(payload) % 4)))
        exp = claims["exp"]
    except IndexError, ValueError, KeyError, TypeError:
        return None
    return float(exp) if isinstance(exp, int | float) and not isinstance(exp, bool) else None


def patience(*tokens: str | None, now: float | None = None) -> float | None:
    """
    How many seconds a run may wait before it starts: half of what is left of
    its shortest-lived token, so the other half is there for the run. None
    without tokens (no login): it waits as long as it takes.
    """
    expiries = [exp for exp in map(token_expiry, tokens) if exp is not None]
    if not expiries:
        return None
    return max(0.0, (min(expiries) - (time.time() if now is None else now)) / 2)


def _last_result(messages: Sequence[Any]) -> tuple[str, str | None] | None:
    """The id and tool name of the call the last message answers, when it is a tool's result.

    The name is None when the call isn't among the messages.
    """
    if not messages or not isinstance(messages[-1], ToolMessage):
        return None
    call_id = messages[-1].tool_call_id
    for message in reversed(messages):
        for call in getattr(message, "tool_calls", None) or ():
            if call.id == call_id:
                return call_id, call.function.name
    return call_id, None


def after_outside_tool(messages: Sequence[Any]) -> bool:
    """Whether the run continues after a browser tool that may have brought in outside content.

    The last message is that tool's result. Every browser tool counts except
    the question card (askUser), whose result is the user's own answers; a
    result whose call can't be found counts too.
    """
    last = _last_result(messages)
    return last is not None and last[1] != ASK_USER_TOOL


def answered_question(messages: Sequence[Any]) -> str | None:
    """The question card's call id, when the run continues with the user's answers to it."""
    last = _last_result(messages)
    return last[0] if last is not None and last[1] == ASK_USER_TOOL else None


def _folder_name(user: str, workspace: str | None) -> str:
    """What a run folder is named after: one per user and workspace, since skills and the copy differ by workspace."""
    return f"{user}@{workspace}" if workspace else user


def _unavailable(run: Run, name: str, server: McpServer, outcome: Outcome) -> None:
    """Tells the chat, once per reason, that the run can't use a server and why."""
    value = {"server": name, "label": server.ui.label if server.ui else name, "outcome": outcome}
    if value not in run.unavailable:
        run.unavailable.append(value)
        run.pending.append(("server_unavailable", value))


class ChatroomAdapter(ClaudeAgentAdapter):
    def __init__(
        self,
        *args: Any,
        system_prompt: str = "",
        assistant_name: str = DEFAULT_ASSISTANT_NAME,
        models: tuple[str, ...] = (),
        storage_url: str | None = None,
        skills_root: Path | None = None,
        transport: httpx.AsyncBaseTransport | None = None,
        env: Mapping[str, str] | None = None,
        scripts: Scripts | None = None,
        workdir: Limits | None = None,
        idle_seconds: float | None = None,
        sessions: SessionStore | None = None,
        **kwargs: Any,
    ) -> None:
        if sessions is not None:
            # Each chat's link to its Claude Code session, kept on disk (sessions.py).
            kwargs = {**kwargs, "session_binding_store": sessions, "resolve_profile": no_profile}
        super().__init__(*args, **kwargs)
        self._sessions = sessions
        self._system_prompt = system_prompt
        self._assistant_name = assistant_name
        self._models = models
        # Serialize preparation with the SDK query so a model change can't race a run on this thread.
        self._admissions: WeakValueDictionary[str, asyncio.Lock] = WeakValueDictionary()
        # Where the run's MCP servers' ${VAR} come from (mcp.py).
        self._env = dict(env or {})
        self._storage_url = storage_url
        self._transport = transport  # for tests
        self._http: httpx.AsyncClient | None = None
        # Each user's run folder (with their skills) is a folder in here.
        self._skills_root = skills_root
        # SKILL_SCRIPTS=on (scripts.py), and the key proxy its runs share, once started.
        self._scripts = scripts
        self._key_proxy: KeyProxy | None = None
        self._key_lock = asyncio.Lock()
        # What runs reach MCP servers with `tokenExchange` through, once one needs it.
        self._relay: Relay | None = None
        self._relay_lock = asyncio.Lock()
        # The working folder's size limits; None: AGENT_WORKDIR=off (workdir.py).
        self._workdir = workdir
        # Run folders unused this long are removed (None: never), looked for at
        # most once every SWEEP_EVERY_SECONDS, never one a run is in.
        self._idle_seconds = idle_seconds
        self._in_use: Counter[Path] = Counter()
        self._swept_at: float | None = None
        # One run at a time in a run folder: a run rewrites its skills, its
        # workspace copy and run-inputs/, which another chat's run of the same
        # user and workspace would be reading.
        self._folders: WeakValueDictionary[Path, asyncio.Lock] = WeakValueDictionary()
        # thread_id -> its latest run.
        self._runs: OrderedDict[str, Run] = OrderedDict()
        # Usage records on their way to `api`.
        self._recording: set[asyncio.Task[Any]] = set()
        # thread_id -> the last <workspace> note the thread's session is known to
        # have: the one of the last turn the engine ended (_run_in_folder).
        self._notes: OrderedDict[str, str] = OrderedDict()
        # thread_id -> the storage token of the thread's latest run.
        self._tokens: OrderedDict[str, str | None] = OrderedDict()
        # Each thread's workspace, as the app named it with the latest run.
        self._workspaces: OrderedDict[str, str | None] = OrderedDict()
        # The tasks of the runs under way (run), and of the runs whose caller
        # left, until their engines are gone (_end). Kept here so they are not
        # dropped half-way, and for shutdown to wait for.
        self._going: set[asyncio.Task[None]] = set()
        self._ending: set[asyncio.Task[None]] = set()

    def build_options(
        self,
        input_data: RunAgentInput | None = None,
        thread_id: str | None = None,
        *args: Any,
        **kwargs: Any,
    ):
        options = super().build_options(input_data, thread_id, *args, **kwargs)
        run = self._runs.get(thread_id or "")
        if run and run.model:
            options.model = run.model
        memory = run.memory if run else None
        servers = run.servers if run else None
        scripts = (
            script_options(self._scripts, run.cwd, run.skills, run.keys, self._skills_root)
            if run and self._skills_root is not None
            else None
        )
        workdir = run.cwd if run and run.cwd and run.workdir else None
        folder = workdir_prompt(run.workdir, bool(scripts)) if run and run.workdir else None
        options.system_prompt = "\n".join(
            part
            for part in (
                self._system_prompt,
                folder,
                memory.prompt if memory else None,
                servers.prompt if servers else None,
            )
            if part
        )
        if run and run.routes:
            options.env = {**(options.env or {}), **reach_loopback(os.environ)}
        if servers and servers.configs:
            existing_mcp = options.mcp_servers if isinstance(options.mcp_servers, dict) else {}
            options.mcp_servers = cast(Any, {**existing_mcp, **servers.configs})
            options.allowed_tools = [
                *(options.allowed_tools or []),
                *(f"mcp__{name}" for name in servers.configs),
            ]
        if self._storage_url and thread_id:
            tools = file_tools(
                lambda: self._storage(thread_id or ""),
                {"chat": thread_id, "model": options.model},
                workdir,
                assistant_name=self._assistant_name,
            )
            if memory:
                tools += memory_tools(
                    memory,
                    lambda: self._memory(thread_id or ""),
                    lambda: self._storage(thread_id or ""),
                    lambda event: self._event(thread_id or "", "memory", event),
                )
            existing_mcp = options.mcp_servers if isinstance(options.mcp_servers, dict) else {}
            options.mcp_servers = {**existing_mcp, "copilotkit": server(tools)}
            options.allowed_tools = [*(options.allowed_tools or []), *tool_names(tools)]
            # Removed from the workspace, or it was archived, mid-run: no further
            # tool call of any kind, and no further turn, also after a call that
            # was already running. Ahead of every other hook.
            revoked = membership_hooks(lambda: self._storage(thread_id or ""))
            ordered: dict[str, list[Any]] = dict(cast(Any, options.hooks) or {})
            for event, matcher in revoked.items():
                ordered[event] = [matcher, *ordered.get(event, [])]
            options.hooks = cast(Any, ordered)
        if memory:
            hooks = dict(options.hooks or {})
            hooks["PreToolUse"] = [
                *hooks.get("PreToolUse", []),
                taint_hook(lambda: self._memory(thread_id or "")),
            ]
            options.hooks = hooks
        if run and run.cwd:
            options.cwd = str(run.cwd)
        if run and run.skills:
            extra = skill_options(
                run.skills, lambda name, trigger: self._used(thread_id or "", name, trigger)
            )
            hook = extra.pop("pre_tool_use")
            for key, value in extra.items():
                setattr(options, key, value)
            options.tools = [*(options.tools or []), "Skill"]
            hooks = dict(options.hooks or {})
            hooks["PreToolUse"] = [*hooks.get("PreToolUse", []), hook]
            options.hooks = hooks
        if workdir:
            # Read, Glob and Grep run outside the sandbox: confined to the run folder.
            options.tools = [*(options.tools or []), *CONFINED_TOOLS]
            options.allowed_tools = [*(options.allowed_tools or []), *CONFINED_TOOLS]
            hooks = dict(options.hooks or {})
            hooks["PreToolUse"] = [*hooks.get("PreToolUse", []), confine_hook(workdir)]
            options.hooks = hooks
        if scripts:
            options.tools = [*(options.tools or []), "Bash"]
            options.allowed_tools = [*(options.allowed_tools or []), "Bash"]
            options.env = {**(options.env or {}), **scripts["env"]}
            options.sandbox = scripts["sandbox"]
        return options

    async def run(
        self,
        input_data: RunAgentInput,
        storage_token: str | None = None,
        user: str = "local",
        memory_token: str | None = None,
        workspace: str | None = None,
        *,
        trusted_guidance: bool = False,
    ) -> AsyncIterator[BaseEvent]:
        """Runs `input_data` for `user` (their id).

        `storage_token` is its X-Knowledge-Storage header (with login), `memory_token` its
        X-Knowledge-Memory, `workspace` its X-Knowledge-Workspace (None: none, which the API
        server refuses). `trusted_guidance` is the library's, and unused: it counts only with
        its `run_guidance` option, which this agent leaves off.
        """
        requested = chatroom_props(input_data).get("model")
        if (
            self._models
            and requested is not None
            and (not isinstance(requested, str) or requested not in self._models)
        ):
            yield RunErrorEvent(
                type=EventType.RUN_ERROR,
                thread_id=input_data.thread_id,
                run_id=input_data.run_id,
                message="The selected chat model isn't available in this deployment.",
            )
            return
        model = (requested or self._models[0]) if self._models else None
        lock = self._admissions.setdefault(input_data.thread_id, asyncio.Lock())
        # The run goes on in a task of its own, and this hands on what it gives.
        # A caller that leaves is cancelled (Stop closes the request, and so does
        # a dropped connection), and a cancelled task can wait for nothing: the
        # engine's shutdown, awaited there, was cut short at once and left the
        # engine running, still asking the model, with the chat and the run
        # folder free for a next run beside it. The run's own task is not the
        # caller's to cancel: it ends the engine, and holds both until it is gone.
        live = LiveRun(input_data.thread_id)
        stream = self._run(input_data, storage_token, user, memory_token, workspace, model)
        live.task = task = asyncio.create_task(self._drive(live, lock, stream))
        self._going.add(task)
        task.add_done_callback(self._going.discard)
        try:
            while (event := await live.events.get()) is not None:
                yield event
            # What the run raised is the caller's to see, as it was.
            await task
        finally:
            if not task.done():
                # Closing the stream waits until the engine is gone. A cancelled
                # request cannot: it leaves here, and the ending goes on.
                await asyncio.shield(self._leave(live))

    async def _drive(
        self, live: LiveRun, lock: asyncio.Lock, stream: AsyncGenerator[BaseEvent]
    ) -> None:
        """The run itself, alone on its thread: gives its events to `live`, then None."""
        try:
            async with lock, aclosing(stream):
                async for event in stream:
                    if event.type == EventType.RUN_STARTED:
                        # The library started this run's engine just before it said so.
                        live.worker = (self._workers.get(live.thread_id) or {}).get("worker")
                    if event.type in (EventType.RUN_FINISHED, EventType.RUN_ERROR):
                        live.over = True
                    live.events.put_nowait(event)
        finally:
            live.events.put_nowait(None)

    def _leave(self, live: LiveRun) -> asyncio.Task[None]:
        """Starts ending a run whose caller left (_end); the task that does it."""
        ending = asyncio.create_task(self._end(live))
        self._ending.add(ending)
        ending.add_done_callback(self._ending.discard)
        return ending

    async def _end(self, live: LiveRun) -> None:
        """
        Ends a run nobody waits for: nothing more of it is handed on or noted, its
        engine is ended (engine.py), and its thread and run folder are free once
        the engine is gone. A run that has no engine yet (it waits for its turn,
        or is getting ready) just ends.
        """
        task = live.task
        assert task is not None
        if live.over:
            # The run ended by itself a moment ago and is closing its engine,
            # as it does when its caller stays. It is left to: cancelled there,
            # the wait for the engine's closing would be cut short, and the
            # closing with it, which leaves the process running.
            await asyncio.wait({task})
            return
        # One cancellation takes the run out of whatever it waits for. With an
        # engine, that is its next message: on its way out the library tells the
        # worker to shut down, and waits for it. A run that is at that wait
        # already (its worker is closing the engine) is not cancelled, for the
        # same reason as above.
        if not closing(live.worker):
            task.cancel()
        if live.worker is not None and not await end_engine(live.worker):
            logger.error("a stopped run's engine was still running %s s later", CLOSE_SECONDS)
        await asyncio.wait({task})
        if not task.cancelled() and task.exception() is not None:
            logger.error("a stopped run ended with an error", exc_info=task.exception())

    async def _run(
        self,
        input_data: RunAgentInput,
        storage_token: str | None,
        user: str,
        memory_token: str | None,
        workspace: str | None,
        model: str | None,
    ) -> AsyncGenerator[BaseEvent]:
        """
        The run, alone in its run folder for as long as it lasts. A user's run in
        another chat of the same workspace waits for it to end (Stop ends the
        wait). The folder is not removed as idle meanwhile, waiting included.

        The run's tokens were signed when it was sent and are not renewed, so
        it waits for at most half of the life they have left: the rest is for
        the run itself. Past that it ends with an error asking to send again,
        which comes with new tokens.
        """
        cwd = (
            run_folder(self._skills_root, _folder_name(user, workspace))
            if self._skills_root is not None
            else None
        )
        if cwd is not None:
            self._in_use[cwd] += 1
            if self._sessions is not None:
                # Whose chat this is and where its session works, for the saved link.
                self._sessions.place(input_data.thread_id, cwd.name, cwd)
        try:
            async with (
                self._alone_in(cwd, patience(storage_token, memory_token)),
                aclosing(
                    self._run_in_folder(
                        input_data, storage_token, user, memory_token, workspace, model
                    )
                ) as stream,
            ):
                async for event in stream:
                    yield event
        except _StillBusy:
            yield RunErrorEvent(
                type=EventType.RUN_ERROR,
                thread_id=input_data.thread_id,
                run_id=input_data.run_id,
                message=(
                    "Your other chat is still working, and this message waited for it as "
                    "long as it could. Send it again when the other chat is done."
                ),
            )
        finally:
            if cwd is not None:
                self._in_use[cwd] -= 1
                if self._in_use[cwd] <= 0:
                    del self._in_use[cwd]
                    # Idle is counted from the end of the last run in the folder, not
                    # from its start: a long run must not leave it due for removal the
                    # moment it finishes, while its Claude Code session is still kept.
                    with contextlib.suppress(OSError):
                        mark_used(cwd)

    @asynccontextmanager
    async def _alone_in(self, cwd: Path | None, wait: float | None = None) -> AsyncGenerator[None]:
        """
        Holds the run folder's lock (none without run folders), then looks for
        idle folders. Waits for the lock at most `wait` seconds (None: as long
        as it takes), then raises _StillBusy.
        """
        if cwd is None:
            yield
            return
        lock = self._folders.setdefault(cwd, asyncio.Lock())
        if lock.locked():
            logger.info("a run waits for the user's run in another chat to finish")
        try:
            async with asyncio.timeout(wait):
                await lock.acquire()
        except TimeoutError:
            raise _StillBusy from None
        try:
            await self._remove_idle_folders()
            yield
        finally:
            lock.release()

    async def _remove_idle_folders(self) -> None:
        if self._skills_root is None or self._idle_seconds is None:
            return
        now = time.monotonic()
        if self._swept_at is not None and now - self._swept_at < SWEEP_EVERY_SECONDS:
            return
        self._swept_at = now
        try:
            removed = await remove_idle(self._skills_root, self._idle_seconds, set(self._in_use))
        except Exception:  # never a reason to fail a run
            logger.exception("[workdir] couldn't look for idle run folders")
            return
        if removed:
            logger.info("[workdir] removed %d idle run folder(s)", removed)

    async def _run_in_folder(
        self,
        input_data: RunAgentInput,
        storage_token: str | None,
        user: str,
        memory_token: str | None,
        workspace: str | None,
        model: str | None,
    ) -> AsyncGenerator[BaseEvent]:
        thread_id = input_data.thread_id
        remember(self._tokens, thread_id, storage_token, self._max_workers)
        remember(self._workspaces, thread_id, workspace, self._max_workers)
        try:
            run = await self._prepare(input_data, user, memory_token, workspace, model)
        except Exception:
            # What each step expects to go wrong it handles itself, and the run goes
            # on without that part. Anything else used to break the stream with no
            # answer at all; the chat gets an error it can show instead.
            logger.exception("couldn't get the run ready")
            yield RunErrorEvent(
                type=EventType.RUN_ERROR,
                thread_id=thread_id,
                run_id=input_data.run_id,
                message="Couldn't start the run. Please try again.",
            )
            return
        # The run's model goes into its options (build_options): every run starts
        # its own engine process, resuming the chat's session (sessions.py).
        remember(self._runs, thread_id, run, self._max_workers)
        started = False
        questions: set[str] = set()
        try:
            prepared, slash, note = self.prepare(input_data, run.skills)
            if note:
                # Whether the session gets this note is not known until the engine ends
                # the turn. A run that fails or is stopped first may or may not have got
                # its message there, so nothing is on record meanwhile, and the next
                # message brings its note again: twice is better than not at all.
                self._notes.pop(thread_id, None)
            transcript = TranscriptEvents(input_data, prepared)
            if slash:
                self._used(thread_id, slash.name, "slash")
            async with aclosing(cast(AsyncGenerator[BaseEvent], super().run(prepared))) as stream:
                async for event in stream:
                    if note and turn_ended(event):
                        # Before the event is sent on: the turn is over whether or
                        # not the chat is still there to hear of it.
                        remember(self._notes, thread_id, note, self._max_workers)
                    yield transcript.project(event)
                    started = started or event.type == EventType.RUN_STARTED
                    if (
                        isinstance(event, ToolCallStartEvent)
                        and event.tool_call_name == ASK_USER_TOOL
                    ):
                        questions.add(event.tool_call_id)
                    while started and run.pending:
                        name, value = run.pending.pop(0)
                        yield CustomEvent(type=EventType.CUSTOM, name=name, value=value)
        finally:
            for route in run.routes:
                if self._relay:
                    self._relay.remove(route)
            # Also when the run ends early: what it read stays in the chat.
            if self._sessions is not None:
                tainted = run.review or (run.memory is not None and run.memory.tainted)
                if tainted:
                    self._sessions.mark_review(thread_id)
                if questions:
                    # The run that resumes with the answers starts as this one ended.
                    self._sessions.mark_questions(thread_id, questions, clean=not tainted)

    async def _prepare(
        self,
        input_data: RunAgentInput,
        user: str,
        memory_token: str | None,
        workspace: str | None,
        model: str | None,
    ) -> Run:
        """What the run needs before the model is asked: its skills, working folder, memory and MCP servers."""
        thread_id = input_data.thread_id
        run = Run(model=model)
        skills, servers = await self._plugins_for(thread_id)
        if self._skills_root is not None:
            folder = _folder_name(user, workspace)
            mark_used(run_folder(self._skills_root, folder))
            run.skills = skills
            try:
                run.cwd = materialize(self._skills_root, folder, run.skills)
            except OSError as err:
                logger.warning("couldn't write the run's skills; running without them: %s", err)
                run.skills = ()
                run.cwd = materialize(self._skills_root, folder, ())
            if self._scripts and needs_scripts(run.skills):
                run.keys = await self._keys()
            if self._workdir and self._storage_url:
                try:
                    run.workdir = await sync_workdir(
                        self._storage(thread_id), run.cwd, self._workdir
                    )
                except (WorkspaceError, OSError, KeyError, ValueError) as err:
                    logger.warning(
                        "[workdir] couldn't copy the workspace; running without it: %s", err
                    )
            # Without a fresh copy, no old one either: scripts can read the run folder.
            if not run.workdir:
                await clear_workdir(run.cwd)
        run.review = self._needs_review(input_data)
        if memory_token and self._storage_url:
            try:
                run.memory = await fetch_memory(
                    self._storage(thread_id), memory_token, input_data.run_id
                )
            except (WorkspaceError, ValueError) as err:
                logger.warning("couldn't load memory; running without it: %s", err)
            # What earlier runs of the chat's tools read is also the API
            # server's to check (/memory/agent).
            if run.memory and run.review:
                run.memory.tainted = True
        if servers:
            chips = chips_from(input_data, servers)
            # No tokens for a server the run doesn't connect to.
            servers = servers_in_run(servers, chips)
            storage = self._storage(thread_id)
            # Memory tokens only for runs with memory.
            memory = memory_token if run.memory else None
            relay = await self._relaying() if any(s.exchange for s in servers.values()) else None
            tokens, grants = await asyncio.gather(
                trade_tokens(storage, memory, servers),
                exchange_tokens(storage, memory, servers if relay else {}),
            )

            def relayed(name: str, grant: Grant) -> dict[str, Any]:
                assert relay is not None
                server = servers[name]

                async def renew() -> Grant | Outcome:
                    return (await exchange_tokens(storage, memory, {name: server}))[name]

                route = Route(
                    name,
                    server.config["url"],
                    server.config.get("headers", {}),
                    grant,
                    renew,
                    until=token_expiry(storage.token) or math.inf,
                    refused=lambda outcome: _unavailable(run, name, server, outcome),
                )
                run.routes.append(route)
                return relay.add(route)

            # Nothing is waited for from here on, so a run stopped while it gets ready leaves
            # no route open.
            run.servers = run_servers(servers, chips, tokens, grants, relayed)
            for name, outcome in run.servers.without.items():
                _unavailable(run, name, servers[name], outcome)
        return run

    async def _relaying(self) -> Relay | None:
        """The MCP relay, started on first use; None if it can't start."""
        async with self._relay_lock:
            if self._relay is None:
                relay = Relay(self._transport)
                try:
                    await relay.start()
                except OSError as err:
                    logger.error("servers with tokenExchange are off for this run: %s", err)
                    await relay.close()
                    return None
                self._relay = relay
            return self._relay

    def _needs_review(self, input_data: RunAgentInput) -> bool:
        """
        Whether the run's memory changes wait for review from its start, noted
        for the chat's later runs (sessions.py) when they do:

        - after a browser tool (its result is the last message) the turn has
          used another tool already;
        - the question card's result is the user's own answers, so after it
          the run starts as the run that asked ended, and answers to a
          question the store doesn't know as clean need review;
        - the run's context holds workspace text (the open file, a selection,
          an experiment's report);
        - an earlier run of the chat read outside content, which stays in the
          conversation;
        - the chat has earlier turns but no record: it is from before the
          record was kept, and what it read is not known.

        A new chat (no earlier turns) without any of these is recorded as clean.
        """
        thread_id = input_data.thread_id
        store = self._sessions
        messages = input_data.messages or []
        question = answered_question(messages)
        known = store.review_state(thread_id) if store is not None else False
        earlier_turns = any(isinstance(m, AssistantMessage) for m in messages)
        needs = (
            after_outside_tool(messages)
            or (question is not None and not (store and store.asked_clean(thread_id, question)))
            or carries_content(input_data)
            or known is True
            or (known is None and earlier_turns)
        )
        if store is not None:
            if needs:
                store.mark_review(thread_id)
            elif known is None:
                store.mark_clean(thread_id)
        return needs

    async def _keys(self) -> KeyRoute | None:
        """The key proxy for runs with scripts, started on first use; None if it can't start."""
        async with self._key_lock:
            if self._key_proxy is None:
                proxy = KeyProxy()
                try:
                    await proxy.start()
                except OSError as err:
                    logger.error("key proxy didn't start; scripts are off for this run: %s", err)
                    await proxy.close()
                    return None
                self._key_proxy = proxy
            return self._key_proxy.route

    async def shutdown(self) -> None:
        # Runs that were stopped a moment ago end their engines first.
        if self._ending:
            await asyncio.wait(self._ending)
        await super().shutdown()
        if self._relay:
            await self._relay.close()
            self._relay = None
        if self._key_proxy:
            await self._key_proxy.close()
            self._key_proxy = None
        if self._http:
            await self._http.aclose()
            self._http = None

    def _client(self) -> httpx.AsyncClient | None:
        """The one HTTP client for the storage API, made on first use and kept until shutdown."""
        if self._http is None and self._storage_url:
            self._http = httpx.AsyncClient(
                base_url=self._storage_url, timeout=STORAGE_TIMEOUT, transport=self._transport
            )
        return self._http

    def _storage(self, thread_id: str) -> Storage:
        """The storage API with the thread's latest token and workspace: tools read them when called, not when the chat began."""
        return Storage(
            self._storage_url or "",
            self._tokens.get(thread_id),
            self._transport,
            self._workspaces.get(thread_id),
            self._client(),
        )

    def _memory(self, thread_id: str) -> RunMemory | None:
        """The memory of the thread's latest run: its tools use that run's token and state."""
        run = self._runs.get(thread_id)
        return run.memory if run else None

    def _event(self, thread_id: str, name: str, value: Any) -> None:
        """Queues a CUSTOM event for the thread's run, sent after the adapter's next event."""
        run = self._runs.get(thread_id)
        if run:
            run.pending.append((name, value))

    async def _plugins_for(self, thread_id: str) -> tuple[list[RunSkill], dict[str, McpServer]]:
        """The run's skills and outside MCP servers, as `api` gives them (GET /plugins/run)."""
        if not self._storage_url:
            return [], {}
        try:
            data = await fetch_run(self._storage(thread_id), thread_id)
            return run_skills(data), servers_from_run(data.get("servers"), self._env)
        except (WorkspaceError, KeyError, TypeError, ValueError) as err:
            logger.warning(
                "couldn't load the run's skills and servers; running without them: %s", err
            )
            return [], {}

    def _used(self, thread_id: str, name: str, trigger: Trigger) -> None:
        """Notes that the thread's run used skill `name`: for the chat, and the usage history."""
        run = self._runs.get(thread_id)
        skill = next((s for s in run.skills if s.name == name), None) if run else None
        if not run or not skill:
            return
        run.pending.append(
            (
                "skill_used",
                {
                    "skill": skill.name,
                    "source": skill.source,
                    "trigger": trigger,
                    **({"plugin": skill.plugin} if skill.plugin else {}),
                },
            )
        )
        if self._storage_url:
            storage = self._storage(thread_id)
            body = {"thread": thread_id, "skill": skill.name, "trigger": trigger}
            task = asyncio.ensure_future(_record(storage, body))
            self._recording.add(task)
            task.add_done_callback(self._recording.discard)

    def _stream_claude_sdk(
        self, message_stream: Any, *args: Any, **kwargs: Any
    ) -> AsyncIterator[BaseEvent]:
        """
        The run's events for the engine's messages, without the note the engine
        writes when its API call failed (transcript.py): that is the run's
        RUN_ERROR, never an answer in the chat or in MESSAGES_SNAPSHOT.
        """
        return super()._stream_claude_sdk(without_error_notes(message_stream), *args, **kwargs)

    def prepare(
        self, input_data: RunAgentInput, skills: Sequence[RunSkill] = ()
    ) -> tuple[RunAgentInput, RunSkill | None, str | None]:
        """
        This run's input as the session should see it, the skill its /name runs,
        if any, and the <workspace> note the input brings, if any. The note is
        not on record as given yet: the run's outcome decides (_run_in_folder).
        """
        messages = list(input_data.messages or [])
        thread_id = input_data.thread_id
        note = workspace_note(input_data)
        last = messages[-1] if messages else None
        slash = None
        if isinstance(last, UserMessage):
            last, slash = guard_slash(last, skills)
            messages[-1] = last
        # A session that's new has seen no note. A chat with a saved session
        # resumes it (sessions.py); without that store, a session lasts as long
        # as its worker.
        fresh = (
            not self._sessions.continues(thread_id)
            if self._sessions is not None
            else thread_id not in self._workers
        )
        # After a browser tool, only the result it answers with: earlier ones
        # are history the adapter checks against the session's transcript.
        carrier = isinstance(last, UserMessage) or (
            isinstance(last, ToolMessage)
            and not (len(messages) > 1 and isinstance(messages[-2], ToolMessage))
        )
        brought = None
        if note and carrier and (fresh or self._notes.get(thread_id) != note):
            # A /name command must stay at the start of the prompt: its note goes after it.
            messages[-1] = with_note(last, note, after=slash is not None)
            brought = note
        prepared = input_data.model_copy(update={"messages": messages, "forwarded_props": {}})
        return prepared, slash, brought


def turn_ended(event: BaseEvent) -> bool:
    """
    Whether `event` says the engine ended the turn it was asked: RUN_FINISHED
    with the engine's result. The model was asked with the run's prompt, so the
    session the next run resumes has it. A run that ends without asking the
    model (a browser tool's call still waits for its result) finishes without a
    result, and a turn that failed ends in RUN_ERROR.
    """
    return isinstance(event, RunFinishedEvent) and event.result is not None


async def _record(storage: Storage, body: dict[str, str]) -> None:
    """Best effort: a usage record never fails a run."""
    try:
        await storage.call("POST", "/skills/used", json_body=body)
    except WorkspaceError as err:
        logger.warning("couldn't record a skill use: %s", err)


def guard_slash(
    message: UserMessage, skills: Sequence[RunSkill]
) -> tuple[UserMessage, RunSkill | None]:
    """The message with its first text guarded (skills.slash_command), and the skill it runs."""
    content = message.content
    if isinstance(content, str):
        text, skill = slash_command(content, skills)
        return (message if text == content else message.model_copy(update={"content": text})), skill
    for i, part in enumerate(content):
        if isinstance(part, TextInputContent):
            text, skill = slash_command(part.text, skills)
            if text == part.text:
                return message, skill
            parts = [*content[:i], part.model_copy(update={"text": text}), *content[i + 1 :]]
            return message.model_copy(update={"content": parts}), skill
    return message, None


def remember(cache: OrderedDict[str, Any], key: str, value: Any, size: int) -> None:
    """Sets `key`, keeping only the `size` most recent keys."""
    cache[key] = value
    cache.move_to_end(key)
    while len(cache) > size:
        cache.popitem(last=False)


def with_note(
    message: UserMessage | ToolMessage, note: str, after: bool = False
) -> UserMessage | ToolMessage:
    """The user's message with `note` in front of it (or after it), or a tool's result with `note` after it."""
    content = message.content
    after = after or isinstance(message, ToolMessage)
    if isinstance(content, str):
        text = f"{content}\n\n{note}" if after else f"{note}\n\n{content}"
        return message.model_copy(update={"content": text})
    part = TextInputContent(text=note)
    return message.model_copy(update={"content": [*content, part] if after else [part, *content]})
