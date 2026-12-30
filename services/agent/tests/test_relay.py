"""The relay for MCP servers with tokenExchange (relay.py), against real HTTP servers.

The engine tests run the real Claude Code engine (the SDK's bundled CLI) with a scripted
model, and an MCP server from the MCP SDK behind `Upstream`, which notes each request.
"""

from __future__ import annotations

import asyncio
import json
import tempfile
import time
from collections.abc import AsyncIterator, Callable
from contextlib import asynccontextmanager
from typing import Any, cast

import httpx
import pytest
from claude_agent_sdk import ClaudeAgentOptions, ResultMessage, UserMessage, query
from mcp.server.mcpserver import Context, MCPServer
from starlette.requests import Request
from starlette.responses import Response, StreamingResponse
from test_revocation import ScriptedModel, engine

from agent.adapter import ChatroomAdapter
from agent.loopback import Loopback, _Server
from agent.relay import REASONS, Grant, Outcome, Relay, Route, grant_from, reach_loopback

CALL = {"jsonrpc": "2.0", "id": 7, "method": "tools/call", "params": {"name": "stock"}}
# The stream for a server's news from MCP 2026-07-28 on; a GET before.
LISTEN = "subscriptions/listen"
Answer = Callable[[Request], Any]


class Upstream:
    """An MCP server's side: every request that reaches it, and what `answer` or the MCP app says."""

    def __init__(self, app: Any = None) -> None:
        self.app = app
        self.seen: list[dict[str, Any]] = []
        self.answer: Answer | None = None

    async def __call__(self, scope: Any, receive: Any, send: Any) -> None:
        if scope["type"] != "http":
            if self.app:
                await self.app(scope, receive, send)
            return
        body = b""
        request = Request(scope, receive)
        async for chunk in request.stream():
            body += chunk
        rpc = json.loads(body).get("method") if body else None
        self.seen.append(
            {
                "http": request.method,
                "path": request.url.path,
                "rpc": rpc,
                "headers": dict(request.headers),
                "body": body,
            }
        )
        said = self.answer(request) if self.answer else None
        if asyncio.iscoroutine(said):
            said = await said
        if said is not None or not self.app:
            await (said or Response(b'{"ok":true}', media_type="application/json"))(
                scope, receive, send
            )
            return
        given = False

        async def again() -> Any:
            nonlocal given
            if given:
                return await receive()
            given = True
            return {"type": "http.request", "body": body, "more_body": False}

        await self.app(scope, again, send)

    def bearers(self, rpc: str | None = "tools/call") -> list[str]:
        return [r["headers"]["authorization"] for r in self.seen if r["rpc"] == rpc]


class Run:
    """One run's route to an upstream, with tokens A, B, C, ... as it renews."""

    def __init__(self, relay: Relay, url: str, life: float = 300, until: float = 3600) -> None:
        self.life = life
        self.renewals = 0
        self.outcome: Outcome | None = None
        self.told: list[Outcome] = []
        # Awaited in each renewal.
        self.slow: Callable[[], Any] | None = None
        self.route = Route(
            "inventory",
            url,
            {"x-gateway-key": "gateway"},
            self.grant(),
            self.renew,
            until=time.time() + until,
            refused=self.told.append,
        )
        self.config = relay.add(self.route)

    def grant(self) -> Grant:
        token = f"token-{'ABCDEFGH'[self.renewals]}"
        return Grant(token, time.time() + self.life, {"X-Knowledge-Storage": f"storage {token}"})

    async def renew(self) -> Grant | Outcome:
        self.renewals += 1
        if self.slow:
            await self.slow()
        return self.outcome or self.grant()

    def expire(self) -> None:
        """The token's time to renew has come."""
        self.route._fresh_until = 0

    async def send(
        self, method: str = "POST", body: Any = CALL, url: str | None = None, **headers: str
    ) -> httpx.Response:
        sent = httpx.Headers(self.config["headers"])
        sent.update({k.replace("_", "-"): v for k, v in headers.items()})
        async with httpx.AsyncClient(timeout=10, trust_env=False) as http:
            return await http.request(
                method,
                url or self.config["url"],
                headers=sent,
                json=body if method == "POST" else None,
            )


@asynccontextmanager
async def serving(app: Any = None) -> AsyncIterator[tuple[Upstream, str, Relay]]:
    upstream = Upstream(app)
    server, relay = Loopback(upstream, "upstream"), Relay()
    url = f"{await server.start()}/mcp"
    await relay.start()
    try:
        yield upstream, url, relay
    finally:
        await relay.close()
        await server.close()


def error(response: httpx.Response) -> str:
    """The message of the JSON-RPC error a call was answered with."""
    body = response.json()
    assert (response.status_code, body["id"], body["error"]["code"]) == (200, 7, -32010)
    return body["error"]["message"]


# --- What a request carries


def test_a_request_goes_out_with_the_real_token_and_never_the_local_credential():
    async def check() -> None:
        async with serving() as (upstream, url, relay):
            run = Run(relay, url)
            local = run.config["headers"]["Authorization"]
            assert "token-" not in json.dumps(run.config) and "gateway" not in json.dumps(
                run.config
            )
            answer = await run.send(
                accept="application/json, text/event-stream",
                mcp_protocol_version="2025-11-25",
                x_gateway_key="from the client",
                x_knowledge_storage="from the client",
                x_other="from the client",
                cookie="a=b",
            )
            assert answer.json() == {"ok": True}
            (seen,) = upstream.seen
            sent = seen["headers"]
            assert sent["authorization"] == "Bearer token-A" and local not in str(sent)
            assert sent["x-gateway-key"] == "gateway"
            assert sent["x-knowledge-storage"] == "storage token-A"
            assert sent["mcp-protocol-version"] == "2025-11-25"
            assert not {"x-other", "cookie"} & set(sent) and "from the client" not in str(sent)
            assert (seen["path"], json.loads(seen["body"])) == ("/mcp", CALL)

    asyncio.run(check())


def test_a_local_credential_is_good_for_one_server_in_one_run_until_it_ends():
    async def check() -> None:
        async with serving() as (upstream, url, relay):
            mine, other = Run(relay, url), Run(relay, url)
            assert (await mine.send()).status_code == 200
            upstream.seen.clear()
            its = other.config["headers"]["Authorization"]
            for refused in (
                await mine.send(authorization=its),
                await mine.send(authorization="Bearer x"),
                await mine.send(authorization="Bearer token-A"),
                await mine.send(url=other.config["url"]),
                # The destination is the operator's, whatever the path says.
                await mine.send(url=mine.config["url"] + "/admin"),
                await mine.send(url=mine.config["url"].removesuffix("mcp") + "admin"),
                await mine.send("GET", url=mine.config["url"].split("/mcp")[0]),
            ):
                assert (refused.status_code, refused.json()) == (404, {"error": "Not found"})
            assert (await mine.send("PUT")).status_code == 405
            relay.remove(mine.route)
            assert (await mine.send()).status_code == 404
            assert upstream.seen == []
            assert (await other.send()).status_code == 200

    asyncio.run(check())


def test_nothing_the_server_sets_comes_back_or_stays():
    """No cookie is kept for another user's request, and no challenge starts a sign-in in Claude Code."""

    async def check() -> None:
        async with serving() as (upstream, url, relay):
            alice, bob = Run(relay, url), Run(relay, url)
            upstream.answer = lambda _r: Response(
                "{}",
                403,
                {
                    "set-cookie": "who=alice",
                    "www-authenticate": 'Bearer error="insufficient_scope"',
                    "mcp-session-id": "s1",
                    "retry-after": "5",
                },
                "application/json",
            )
            answer = await alice.send()
            assert answer.status_code == 403 and answer.headers["retry-after"] == "5"
            assert not {"set-cookie", "www-authenticate"} & set(answer.headers)
            await bob.send()
            assert all("cookie" not in r["headers"] for r in upstream.seen)

    asyncio.run(check())


# --- Renewing


def test_a_token_is_renewed_before_it_expires():
    async def check() -> None:
        async with serving() as (upstream, url, relay):
            run = Run(relay, url)
            await run.send()
            await run.send()
            assert run.renewals == 0
            run.expire()
            await run.send()
            await run.send()
            assert run.renewals == 1
            assert upstream.bearers() == ["Bearer token-A"] * 2 + ["Bearer token-B"] * 2
            # The other tokens change with it.
            assert upstream.seen[-1]["headers"]["x-knowledge-storage"] == "storage token-B"

    asyncio.run(check())


def test_a_token_isnt_used_in_its_last_seconds():
    async def check() -> None:
        relay = Relay()
        now = time.time()
        assert abs(Run(relay, "u", life=300).route._fresh_until - (now + 270)) < 1
        # One that lives less than a minute is used for half its life.
        assert abs(Run(relay, "u", life=20).route._fresh_until - (now + 10)) < 1
        # One that ends with the run's storage token is used to the end: a new one would end then too.
        until = now + 100
        grant = Grant("a", until)
        both = Route("x", "u", {}, grant, Run(relay, "u").renew, until=until, refused=print)
        assert both._fresh_until == until
        await relay.close()

    asyncio.run(check())


@pytest.mark.parametrize("outcome", [None, Outcome.REAUTH_REQUIRED])
def test_a_token_that_ends_just_before_the_run_isnt_used_after_it(monkeypatch, outcome):
    """Its own end counts, also when the run's storage token lasts only a moment longer."""

    async def check() -> None:
        async with serving() as (upstream, url, relay):
            now = time.time()
            monkeypatch.setattr("agent.relay.time.time", lambda: now)
            run = Run(relay, url, life=100, until=100.75)
            run.outcome = outcome
            now += 100.2
            answer = await run.send()
            if outcome:
                assert REASONS[outcome] in error(answer) and upstream.seen == []
            else:
                assert answer.json() == {"ok": True}
                assert upstream.bearers() == ["Bearer token-B"]
            assert run.renewals == 1
            now += 1
            assert REASONS[outcome or Outcome.RUN_EXPIRED] in error(await run.send())
            assert "Bearer token-A" not in upstream.bearers()

    asyncio.run(check())


def test_calls_at_once_share_one_renewal():
    async def check() -> None:
        async with serving() as (upstream, url, relay):
            run = Run(relay, url)
            run.slow = lambda: asyncio.sleep(0.2)
            run.expire()
            cancelled = asyncio.create_task(run.send())
            await asyncio.sleep(0.05)
            calls = [asyncio.create_task(run.send()) for _ in range(4)]
            await asyncio.sleep(0.05)
            # The one that began it is cancelled: the others still get the token.
            cancelled.cancel()
            assert [a.status_code for a in await asyncio.gather(*calls)] == [200] * 4
            assert run.renewals == 1 and upstream.bearers() == ["Bearer token-B"] * 4

            # The same when it fails: they share the answer, and nothing goes out.
            upstream.seen.clear()
            run.outcome = Outcome.TOKEN_SERVICE_UNAVAILABLE
            run.expire()
            answers = await asyncio.gather(*(run.send() for _ in range(4)))
            assert {error(a) for a in answers} == {
                f"inventory wasn't called: {REASONS[Outcome.TOKEN_SERVICE_UNAVAILABLE]}"
            }
            assert run.renewals == 2 and upstream.seen == []

    asyncio.run(check())


@pytest.mark.parametrize("outcome", list(Outcome))
def test_without_a_token_nothing_reaches_the_server(outcome):
    async def check() -> None:
        async with serving() as (upstream, url, relay):
            run = Run(relay, url)
            run.expire()
            run.outcome = outcome
            assert REASONS[outcome] in error(await run.send())
            # What has no answer to put an error in gets a status, never a 401.
            started = {"jsonrpc": "2.0", "method": "notifications/initialized"}
            assert (await run.send(body=started)).status_code == 503
            assert (await run.send("GET")).status_code == 503
            both = (await run.send(body=[CALL, started, {**CALL, "id": 8}])).json()
            assert [one["id"] for one in both] == [7, 8]
            assert upstream.seen == [] and set(run.told) == {outcome}

            # Only an outage may pass. The rest are over for this run, without asking again.
            asked = run.renewals
            run.outcome = None
            again = await run.send()
            if outcome is Outcome.TOKEN_SERVICE_UNAVAILABLE:
                assert again.json() == {"ok": True} and run.renewals == asked + 1
            else:
                assert REASONS[outcome] in error(again)
                assert run.renewals == asked == 1 and upstream.seen == []

    asyncio.run(check())


def test_no_request_starts_after_the_runs_storage_token_ends():
    async def check() -> None:
        async with serving() as (upstream, url, relay):
            # The access token itself would last longer.
            run = Run(relay, url, life=300, until=0.3)
            assert (await run.send()).status_code == 200
            await asyncio.sleep(0.35)
            assert REASONS[Outcome.RUN_EXPIRED] in error(await run.send())
            assert len(upstream.seen) == 1 and run.renewals == 0
            # Nor when it ends while a new token is on its way.
            slow = Run(relay, url, until=0.3)
            slow.slow = lambda: asyncio.sleep(0.4)
            slow.expire()
            assert REASONS[Outcome.RUN_EXPIRED] in error(await slow.send())
            assert len(upstream.seen) == 1

    asyncio.run(check())


def test_a_run_that_ends_during_a_renewal_sends_nothing():
    async def check() -> None:
        async with serving() as (upstream, url, relay):
            run = Run(relay, url)
            run.slow = lambda: asyncio.sleep(0.2)
            run.expire()
            call = asyncio.create_task(run.send())
            await asyncio.sleep(0.1)
            relay.remove(run.route)
            assert (await call).status_code == 500
            await asyncio.sleep(0.2)
            assert upstream.seen == []

    asyncio.run(check())


# --- What the server does


def test_a_request_goes_out_once_whatever_comes_of_it():
    async def check() -> None:
        async with serving() as (upstream, url, relay):
            run = Run(relay, url)

            # Refused: no second try with a new token. The next call gets one.
            upstream.answer = lambda _r: Response(status_code=401)
            assert "refused the user's access token" in error(await run.send())
            assert (len(upstream.seen), run.renewals) == (1, 0)
            upstream.answer = None
            assert (await run.send()).status_code == 200
            assert upstream.bearers() == ["Bearer token-A", "Bearer token-B"]

            # Elsewhere: the tokens stay here.
            upstream.seen.clear()
            upstream.answer = lambda _r: Response(status_code=307, headers={"location": url + "2"})
            assert "redirect" in error(await run.send())
            assert [r["path"] for r in upstream.seen] == ["/mcp"]

            # Its own errors go through as they are.
            upstream.seen.clear()
            upstream.answer = lambda _r: Response("broken", 500)
            broken = await run.send()
            assert (broken.status_code, broken.text) == (500, "broken")
            assert len(upstream.seen) == 1

    asyncio.run(check())


def test_a_dropped_connection_isnt_tried_again():
    async def check() -> None:
        async def drops(reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
            nonlocal calls
            await reader.readuntil(b"\r\n\r\n")
            calls += 1
            writer.close()

        calls = 0
        server = await asyncio.start_server(drops, "127.0.0.1", 0)
        port = server.sockets[0].getsockname()[1]
        relay = Relay()
        await relay.start()
        run = Run(relay, f"http://127.0.0.1:{port}/mcp")
        assert "may have gone through" in error(await run.send())
        assert (calls, run.renewals) == (1, 0)
        server.close()
        assert "can't be reached" in error(await run.send())
        assert calls == 1
        await relay.close()

    asyncio.run(check())


def test_a_session_of_another_run_is_refused():
    async def check() -> None:
        async with serving() as (upstream, url, relay):
            alice, bob = Run(relay, url), Run(relay, url)
            upstream.answer = lambda _r: Response("{}", headers={"mcp-session-id": "alices"})
            assert (await alice.send()).headers["mcp-session-id"] == "alices"
            upstream.answer = None
            upstream.seen.clear()
            assert (await alice.send(mcp_session_id="alices")).status_code == 200
            resumed = await alice.send("GET", mcp_session_id="alices", last_event_id="e1")
            assert resumed.status_code == 200
            assert upstream.seen[-1]["headers"]["last-event-id"] == "e1"
            upstream.seen.clear()
            for method in ("POST", "GET", "DELETE"):
                refused = await bob.send(method, mcp_session_id="alices", last_event_id="e1")
                assert refused.status_code == 404
            assert upstream.seen == []

    asyncio.run(check())


def events_every(seconds: float, count: int, ended: list[str]) -> Answer:
    """A stream of `count` events; `ended` says when the relay lets go of it."""

    async def stream() -> AsyncIterator[bytes]:
        try:
            for i in range(count):
                yield f"data: {i}\n\n".encode()
                await asyncio.sleep(seconds)
            ended.append("done")
        except asyncio.CancelledError:
            ended.append("closed")
            raise

    return lambda _r: StreamingResponse(stream(), media_type="text/event-stream")


def test_a_streamed_result_may_outlast_the_token_and_a_waiting_stream_may_not():
    async def check() -> None:
        async with serving() as (upstream, url, relay):
            ended: list[str] = []
            upstream.answer = events_every(0.1, 8, ended)
            run = Run(relay, url, life=0.4)
            result = await run.send()
            assert result.text.count("data:") == 8 and ended == ["done"]

            # It ends without an error, so that Claude Code opens it again; then with a new token.
            for method, body in (("GET", None), ("POST", {**CALL, "method": LISTEN})):
                ended.clear()
                run = Run(relay, url, life=0.6)
                waiting = await run.send(method, body)
                assert waiting.status_code == 200 and 1 <= waiting.text.count("data:") < 8
                await asyncio.sleep(0.2)
                assert ended == ["closed"]
                await run.send(method, body, last_event_id="2")
                bearers = upstream.bearers(LISTEN if body else None)
                assert bearers[-2:] == ["Bearer token-A", "Bearer token-B"]

    asyncio.run(check())


def test_a_waiting_stream_ends_with_the_token_before_the_server_answers():
    async def check() -> None:
        async def silent(reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
            """Takes the request and says nothing until it is let go, or for a call, for a while."""
            head = await reader.readuntil(b"\r\n\r\n")
            length = int(httpx.Headers(_lines(head)).get("content-length", 0))
            body = await reader.readexactly(length)
            began.append(head.split(b" ")[0].decode())
            if b"tools/call" in body:
                await asyncio.sleep(0.8)
                writer.write(b"HTTP/1.1 200 OK\r\ncontent-length: 2\r\nconnection: close\r\n\r\n{}")
            elif not await reader.read():
                closed.append(time.time())
            writer.close()

        began: list[str] = []
        closed: list[float] = []
        server = await asyncio.start_server(silent, "127.0.0.1", 0)
        url = f"http://127.0.0.1:{server.sockets[0].getsockname()[1]}/mcp"
        relay = Relay()
        await relay.start()
        for method, body in (("GET", None), ("POST", {**CALL, "method": LISTEN})):
            run = Run(relay, url, life=0.8)
            fresh_until = run.route._fresh_until
            ended = await run.send(method, body)
            # An empty stream, not an error: Claude Code opens it again.
            assert (ended.status_code, ended.content) == (200, b"")
            assert ended.headers["content-type"].startswith("text/event-stream")
            await asyncio.sleep(0.1)
            assert len(closed) == 1 and 0 <= closed.pop() - fresh_until < 0.3
            assert run.told == []
        # A call that is under way gets its answer, however late.
        run = Run(relay, url, life=0.4)
        assert (await run.send()).json() == {}
        assert time.time() > run.route._grant.expires and run.renewals == 0
        assert began == ["GET", "POST", "POST"]
        await relay.close()
        server.close()

    asyncio.run(check())


def _lines(head: bytes) -> list[tuple[str, str]]:
    """The headers of a request as it came."""
    lines = head.decode().split("\r\n")[1:-2]
    return [(name, value.strip()) for name, _, value in (line.partition(":") for line in lines)]


def test_events_pass_as_they_come():
    async def check() -> None:
        async with serving() as (upstream, url, relay):
            upstream.answer = events_every(0.5, 2, [])
            run = Run(relay, url)
            async with (
                httpx.AsyncClient(trust_env=False) as http,
                http.stream(
                    "POST", run.config["url"], headers=run.config["headers"], json=CALL
                ) as r,
            ):
                began = time.monotonic()
                first = await anext(r.aiter_bytes())
                assert first == b"data: 0\n\n" and time.monotonic() - began < 0.4

    asyncio.run(check())


@pytest.mark.parametrize("ends", ["the call is cancelled", "the run ends"])
@pytest.mark.parametrize("when", ["before the server answers", "during the answer"])
def test_a_call_under_way_ends_with_its_caller(ends, when):
    async def check() -> None:
        async with serving() as (upstream, url, relay):
            ended: list[str] = []

            async def slow(request: Request) -> Any:
                try:
                    while not await request.is_disconnected():
                        await asyncio.sleep(0.02)
                finally:
                    ended.append("closed")

            upstream.answer = slow if when.startswith("before") else events_every(0.05, 100, ended)
            run = Run(relay, url)
            call = asyncio.create_task(run.send())
            await asyncio.sleep(0.3)
            if ends == "the run ends":
                relay.remove(run.route)
            else:
                call.cancel()
            await asyncio.wait({call}, timeout=2)
            for _ in range(50):
                if ended:
                    break
                await asyncio.sleep(0.02)
            assert ended == ["closed"] and len(upstream.seen) == 1
            assert not run.route.requests

    asyncio.run(check())


# --- `api`'s answer, and the way to the relay


def test_only_an_issued_token_with_time_left_is_a_grant():
    ends = "2100-01-01T00:00:00.000Z"
    issued = {"outcome": "ISSUED", "accessToken": "t", "expiresAt": ends}
    assert grant_from(issued, {"a": "b"}) == Grant("t", 4102444800.0, {"a": "b"})
    unavailable = Outcome.TOKEN_SERVICE_UNAVAILABLE
    for bad in (
        None,
        {},
        [],
        {**issued, "accessToken": ""},
        {**issued, "expiresAt": "2020-01-01T00:00:00.000Z"},
        {**issued, "expiresAt": "soon"},
        {"outcome": "ISSUED"},
        {"outcome": "SOMETHING_NEW"},
    ):
        assert grant_from(bad, {}) is unavailable, bad
    assert grant_from({"outcome": "PERMISSION_DENIED"}, {}) is Outcome.PERMISSION_DENIED


def test_a_proxy_isnt_asked_for_the_relay():
    assert reach_loopback({}) == {"NO_PROXY": "127.0.0.1", "no_proxy": "127.0.0.1"}
    both = "internal.example.com,127.0.0.1"
    kept = reach_loopback({"NO_PROXY": "internal.example.com"})
    assert kept == {"NO_PROXY": both, "no_proxy": both}


@pytest.mark.parametrize("again", [False, True], ids=["cancelled", "cancelled again"])
def test_a_run_cancelled_while_the_relay_starts_leaves_nothing_behind(monkeypatch, again):
    """`again`: also while it cleans up."""

    async def check() -> None:
        ports: list[int] = []
        listening = asyncio.Event()
        startup = _Server.startup

        async def noted(self: _Server, sockets: Any = None) -> None:
            await startup(self, sockets)
            ports.append(sockets[0].getsockname()[1])
            listening.set()

        monkeypatch.setattr(_Server, "startup", noted)
        adapter = ChatroomAdapter(name="t")
        run = asyncio.create_task(adapter._relaying())
        await listening.wait()
        run.cancel()
        if again:
            await asyncio.sleep(0)
            await asyncio.sleep(0)
            run.cancel()
        with pytest.raises(asyncio.CancelledError):
            await run
        if again:
            await asyncio.sleep(0.5)
        mine = asyncio.current_task()
        assert [t for t in asyncio.all_tasks() if t is not mine] == []
        with pytest.raises(ConnectionRefusedError):
            await asyncio.open_connection("127.0.0.1", ports[0])

        # The next run gets one that works.
        relay = await adapter._relaying()
        assert relay is not None and relay is await adapter._relaying()
        async with httpx.AsyncClient(trust_env=False) as http:
            assert (await http.get(f"{relay._base}/none/mcp")).status_code == 404
        await adapter.shutdown()

    asyncio.run(check())


def test_a_relay_that_cannot_start_is_off_for_the_run(monkeypatch):
    async def check() -> None:
        async def broken(self: _Server, sockets: Any = None) -> None:
            raise RuntimeError("no")

        adapter = ChatroomAdapter(name="t")
        with monkeypatch.context() as patch:
            patch.setattr(_Server, "startup", broken)
            assert await adapter._relaying() is None
        assert await adapter._relaying() is not None
        await adapter.shutdown()

    asyncio.run(check())


# --- With Claude Code


async def claude(run: Run, tool: str = "stock", rounds: int = 1, calls: int = 1, **env: str) -> str:
    """The results Claude Code hands the model, for `rounds` turns of calls to the server's tool."""
    model = ScriptedModel(calls, f"mcp__inventory__{tool}", rounds)
    messages: list[Any] = []
    with tempfile.TemporaryDirectory(prefix="relay-test-") as cwd:
        options = ClaudeAgentOptions(
            cwd=cwd,
            model="claude-sonnet-4-5",
            tools=[],
            setting_sources=[],
            mcp_servers=cast(Any, {"inventory": run.config}),
            allowed_tools=["mcp__inventory"],
            max_turns=rounds + 2,
            env={
                "ANTHROPIC_BASE_URL": model.url,
                "ANTHROPIC_API_KEY": "test-key",
                "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC": "1",
                **reach_loopback({}),
                **env,
            },
        )

        async def prompt():
            yield {"type": "user", "message": {"role": "user", "content": "How many are left?"}}

        try:
            async with asyncio.timeout(120):
                async for message in query(prompt=prompt(), options=options):
                    messages.append(message)
        finally:
            model.close()
    assert any(isinstance(m, ResultMessage) and not m.is_error for m in messages)
    return json.dumps([m.content for m in messages if isinstance(m, UserMessage)], default=str)


@asynccontextmanager
async def inventory(run_calls: list[str]) -> AsyncIterator[tuple[Upstream, str, Relay]]:
    """An MCP server with sessions; `run_calls` are the tools that ran."""
    server = MCPServer("inventory")

    @server.tool()
    async def stock() -> str:
        run_calls.append("stock")
        return "three left"

    @server.tool()
    async def count(ctx: Context) -> str:
        """Longer than a token lasts, with its progress streamed."""
        for i in range(8):
            await ctx.report_progress(i, 8)
            await asyncio.sleep(0.25)
        run_calls.append("count")
        return "counted all"

    app = server.streamable_http_app()
    async with app.router.lifespan_context(app), serving(app) as made:
        yield made


def before_2026(upstream: Upstream) -> Response | None:
    """What a server from before MCP 2026-07-28 says to the first question of a newer client."""
    if upstream.seen[-1]["rpc"] != "server/discover":
        return None
    unknown = {"jsonrpc": "2.0", "id": 0, "error": {"code": -32601, "message": "Method not found"}}
    return Response(json.dumps(unknown), 400, media_type="application/json")


@engine
@pytest.mark.parametrize("sessions", [True, False], ids=["with sessions", "MCP 2026-07-28"])
def test_claude_code_uses_a_new_token_in_the_same_run(sessions):
    async def check() -> None:
        ran: list[str] = []
        async with inventory(ran) as (upstream, url, relay):
            run = Run(relay, url)

            def renew_between_calls(_request: Request) -> Response | None:
                if upstream.seen[-1]["rpc"] == "tools/call":
                    run.expire()
                return before_2026(upstream) if sessions else None

            upstream.answer = renew_between_calls
            # A proxy for everything else must not be asked for the relay.
            results = await claude(
                run, rounds=3, HTTP_PROXY="http://127.0.0.1:9", HTTPS_PROXY="http://127.0.0.1:9"
            )
            assert results.count("three left") == 3 and ran == ["stock"] * 3
            assert upstream.bearers() == [f"Bearer token-{x}" for x in "ABC"]
            used = {
                r["headers"].get("mcp-session-id")
                for r in upstream.seen
                if r["rpc"] == "tools/call"
            }
            assert len(used) == 1 and (used != {None}) == sessions
            assert ("initialize" in {r["rpc"] for r in upstream.seen}) == sessions
            assert run.told == []

    asyncio.run(check())


@engine
@pytest.mark.parametrize(
    "outcome", [Outcome.REAUTH_REQUIRED, Outcome.TOKEN_SERVICE_UNAVAILABLE], ids=str
)
def test_claude_reads_why_a_call_got_no_token_and_the_server_gets_nothing(outcome):
    async def check() -> None:
        ran: list[str] = []
        async with inventory(ran) as (upstream, url, relay):
            run = Run(relay, url)
            run.outcome = outcome
            before: list[int] = []

            def no_token_after_the_tools_are_listed(_request: Request) -> None:
                if upstream.seen[-1]["rpc"] == "tools/list":
                    run.expire()
                    before.append(len(upstream.seen))

            upstream.answer = no_token_after_the_tools_are_listed
            results = await claude(run, calls=2)
            assert results.count(REASONS[outcome].split(".")[0]) == 2, results
            assert ran == [] and upstream.bearers() == []
            after = [r["rpc"] for r in upstream.seen[before[0] :]]
            assert after in ([], [None]), after  # at most the waiting stream it was opening
            assert set(run.told) == {outcome}

    asyncio.run(check())


@engine
def test_claude_code_gets_a_result_that_took_longer_than_the_token():
    async def check() -> None:
        ran: list[str] = []
        async with inventory(ran) as (upstream, url, relay):
            run = Run(relay, url, life=2)
            assert "counted all" in await claude(run, "count")
            assert ran == ["count"] and len(upstream.bearers()) == 1

    asyncio.run(check())


@engine
def test_claude_code_opens_a_stream_again_that_the_server_never_answered():
    async def check() -> None:
        ran: list[str] = []
        async with inventory(ran) as (upstream, url, relay):
            run = Run(relay, url, life=3)
            over = asyncio.Event()

            async def silence() -> Response:
                await over.wait()
                return Response()

            def never(_request: Request) -> Any:
                return silence() if upstream.seen[-1]["http"] == "GET" else before_2026(upstream)

            upstream.answer = never
            results = await claude(run, "count", rounds=4)
            over.set()
            assert results.count("counted all") == 4 and ran == ["count"] * 4
            opened = [r["headers"]["authorization"] for r in upstream.seen if r["http"] == "GET"]
            assert opened[0] == "Bearer token-A" and len(opened) > 1, opened
            assert len(opened) == len(set(opened)) and run.told == []

    asyncio.run(check())


@engine
def test_claude_code_doesnt_try_to_sign_in_when_the_server_refuses_the_token():
    async def check() -> None:
        ran: list[str] = []
        async with inventory(ran) as (upstream, url, relay):
            run = Run(relay, url)
            upstream.answer = lambda _r: (
                Response(status_code=401, headers={"www-authenticate": "Bearer"})
                if upstream.seen[-1]["rpc"] == "tools/call"
                else None
            )
            assert "refused the user's access token" in await claude(run)
            assert len(upstream.bearers()) == 1 and {r["path"] for r in upstream.seen} == {"/mcp"}

    asyncio.run(check())
