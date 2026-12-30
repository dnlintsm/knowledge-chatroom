"""How a run reaches MCP servers that take the login provider's access tokens (`tokenExchange`).

Such a token lasts minutes, a run can last longer, and Claude Code keeps the headers a
server had when the run began. So Claude Code gets the address of this relay on
127.0.0.1 and a credential made up for that one server in that one run. The relay puts
the real token on each request, and gets a new one from `api`
(POST /identity/mcp-tokens) when it is about to expire.

    no token        nothing is sent to the server, not even its static headers
    where to        only the URL in the operator's entry; no redirect is followed
    how often       each request goes out once: nothing is sent again after a 401 or a
                    dropped connection, since a tool may already have run
    until when      a request starts only while its token is good, and until the run's
                    storage token expires or the run ends

A call that gets no token is answered with a JSON-RPC error, which Claude reads as the
call's result. Never with a 401: Claude Code answers one by trying to register with an
OAuth server here, and the reason is lost.
"""

from __future__ import annotations

import asyncio
import contextlib
import hmac
import json
import logging
import secrets
import time
from collections.abc import AsyncIterator, Awaitable, Callable, Mapping
from dataclasses import dataclass, field
from datetime import datetime
from enum import StrEnum
from http.cookiejar import CookieJar, DefaultCookiePolicy
from typing import Any

import httpx
from starlette.requests import Request
from starlette.responses import JSONResponse, Response, StreamingResponse

from .loopback import Loopback

logger = logging.getLogger("agent")

# A token isn't used in its last seconds, so clocks may differ and a request may take a moment.
SKEW_SECONDS = 30
# The largest request taken from Claude Code.
MAX_REQUEST_BYTES = 50 * 1024 * 1024
_SESSION = "mcp-session-id"
# What passes, besides mcp-*; the rest of each side's headers is only about its own connection.
_REQUEST_HEADERS = frozenset({"accept", "content-type", "last-event-id", "user-agent"})
_ANSWER_HEADERS = frozenset({"cache-control", "content-type", "retry-after"})
# In JSON-RPC's range for a server's own errors, and none that MCP clients act on: they take
# -32001 for a timeout or a lost session, and may try again.
_ERROR_CODE = -32010
# What httpx raises before any of a request is sent.
_NOT_SENT = (httpx.ConnectError, httpx.ConnectTimeout, httpx.ProxyError)


class Outcome(StrEnum):
    """Why a server has no token, as POST /identity/mcp-tokens says it."""

    REAUTH_REQUIRED = "REAUTH_REQUIRED"
    PERMISSION_DENIED = "PERMISSION_DENIED"
    RUN_EXPIRED = "RUN_EXPIRED"
    TOKEN_SERVICE_UNAVAILABLE = "TOKEN_SERVICE_UNAVAILABLE"
    NOT_CONFIGURED = "NOT_CONFIGURED"


# What Claude is told, after "<server> wasn't called: ".
REASONS = {
    Outcome.REAUTH_REQUIRED: "the user has to sign in again before it can be used. Tell them, "
    "and don't try it again in this answer.",
    Outcome.PERMISSION_DENIED: "the user has no permission to use it. Don't try it again.",
    Outcome.RUN_EXPIRED: "this answer has gone on longer than its access lasts. The user can "
    "send another message to go on.",
    Outcome.TOKEN_SERVICE_UNAVAILABLE: "no access token can be had for it right now. It may "
    "work later.",
    Outcome.NOT_CONFIGURED: "it isn't set up for access tokens. Its operator has to look into it.",
}


@dataclass(frozen=True)
class Grant:
    """A server's tokens: the provider's access token, and the headers that go only with it."""

    token: str
    # Seconds since the epoch.
    expires: float
    headers: Mapping[str, str] = field(default_factory=dict)


# Asks `api` for one server's tokens.
Renew = Callable[[], Awaitable[Grant | Outcome]]


class Route:
    """One server of one run: its address, the local credential for it, and its current token."""

    def __init__(
        self,
        name: str,
        url: str,
        headers: Mapping[str, str],
        grant: Grant,
        renew: Renew,
        *,
        until: float,
        refused: Callable[[Outcome], None],
    ) -> None:
        self.name = name
        self.url = url
        self.credential = secrets.token_urlsafe(32)
        # The MCP sessions the server began in this run: no other's id is passed on.
        self.sessions: set[str] = set()
        # The requests under way.
        self.requests: set[asyncio.Task[Any]] = set()
        self.closed = False
        self._headers = dict(headers)
        self._grant = grant
        self._renew = renew
        # When the run's storage token expires: no request starts after that.
        self._until = until
        self._refused = refused
        self._over: Outcome | None = None
        self._renewal: asyncio.Task[Grant | Outcome] | None = None
        self._fresh_until = self._usable(grant)

    def _usable(self, grant: Grant) -> float:
        """Until when requests start with `grant`: a little before the token's own end."""
        if grant.expires >= self._until:
            return self._until  # a new token would end then too
        left = grant.expires - time.time()
        return grant.expires - min(SKEW_SECONDS, left / 2)

    async def grant(self) -> tuple[Grant, float] | Outcome:
        """The token for a request that starts now and until when it is good, or why there is none."""
        if self._over is None and time.time() >= self._until:
            self._over = Outcome.RUN_EXPIRED
        if self._over is not None:
            return self._no(self._over)
        if time.time() >= self._fresh_until:
            # One renewal at a time. Whoever needs the token meanwhile gets what comes of it,
            # and a call that is cancelled doesn't take it from the others.
            if self._renewal is None:
                self._renewal = asyncio.create_task(self._renewed())
            found = await asyncio.shield(self._renewal)
            if isinstance(found, Outcome):
                return self._no(found)
            if time.time() >= self._until:
                return self._no(Outcome.RUN_EXPIRED)
        return self._grant, self._fresh_until

    async def _renewed(self) -> Grant | Outcome:
        try:
            found = await self._renew()
            if isinstance(found, Grant):
                self._grant, self._fresh_until = found, self._usable(found)
            elif found is not Outcome.TOKEN_SERVICE_UNAVAILABLE:
                self._over = found  # asking again in this run changes nothing
            return found
        finally:
            self._renewal = None

    def _no(self, outcome: Outcome) -> Outcome:
        self._refused(outcome)
        return outcome

    def forget(self, grant: Grant) -> None:
        """After the server refused `grant`: the next request gets a new token."""
        if self._grant is grant:
            self._fresh_until = 0

    def outgoing(self, request: Request, grant: Grant) -> httpx.Headers:
        """What the server gets: the protocol's headers, then the entry's, then the tokens."""
        headers = httpx.Headers(
            {
                k: v
                for k, v in request.headers.items()
                if k in _REQUEST_HEADERS or k.startswith("mcp-")
            }
        )
        # Streams reach Claude Code as they come, not when a compressed block is full.
        headers["accept-encoding"] = "identity"
        headers.update(self._headers)
        headers.update(grant.headers)
        headers["authorization"] = f"Bearer {grant.token}"
        return headers

    def close(self) -> None:
        self.closed = True
        for task in (*self.requests, self._renewal):
            if task:
                task.cancel()


class Relay:
    """The server on 127.0.0.1 that every run's routes share."""

    def __init__(self, transport: httpx.AsyncBaseTransport | None = None) -> None:
        # No cookies: the client is every user's, and one's would go with another's request.
        cookies = CookieJar(DefaultCookiePolicy(allowed_domains=[]))
        self._http = httpx.AsyncClient(
            transport=transport,
            cookies=cookies,
            follow_redirects=False,
            # How long a tool may take is up to Claude Code, which closes its request then.
            timeout=httpx.Timeout(None, connect=30),
            limits=httpx.Limits(max_connections=None, max_keepalive_connections=20),
        )
        self._server = Loopback(self, "MCP relay")
        self._base = ""
        self._routes: dict[str, Route] = {}

    async def start(self) -> None:
        try:
            self._base = await self._server.start()
        except BaseException:  # also when the run it starts for is cancelled
            await self._http.aclose()
            raise

    def add(self, route: Route) -> dict[str, Any]:
        """Opens `route`; Claude Code's entry for it."""
        key = secrets.token_hex(8)
        self._routes[key] = route
        return {
            "type": "http",
            "url": f"{self._base}/{key}/mcp",
            "headers": {"Authorization": f"Bearer {route.credential}"},
            "alwaysLoad": True,
        }

    def remove(self, route: Route) -> None:
        """Ends `route`: its credential is refused from here on, and its open requests are closed."""
        self._routes = {k: r for k, r in self._routes.items() if r is not route}
        route.close()

    async def close(self) -> None:
        for route in list(self._routes.values()):
            self.remove(route)
        await self._server.close()
        await self._http.aclose()

    async def __call__(self, scope: Any, receive: Any, send: Any) -> None:
        if scope["type"] != "http":
            return
        request = Request(scope, receive)
        route = self._find(request)
        if isinstance(route, Response):
            await route(scope, receive, send)
            return
        body = bytearray()
        async for chunk in request.stream():
            body += chunk
            if len(body) > MAX_REQUEST_BYTES:
                await _plain(413, "The request is too large")(scope, receive, send)
                return
        if route.closed:
            await _plain(404, "Not found")(scope, receive, send)
            return
        # In a task of its own, so that it ends when Claude Code closes the request (a
        # cancelled call), also while the server hasn't answered, and when the run does.
        work = asyncio.create_task(self._pass(route, request, bytes(body), scope, receive, send))
        gone = asyncio.create_task(_disconnected(receive))
        route.requests.add(work)
        try:
            await asyncio.wait({work, gone}, return_when=asyncio.FIRST_COMPLETED)
        finally:
            route.requests.discard(work)
            for task in (work, gone):
                task.cancel()
            await asyncio.wait({work, gone})
        if not work.cancelled() and (err := work.exception()):
            raise err

    def _find(self, request: Request) -> Route | Response:
        """The route a request may use, or its refusal. No address says whether a run exists."""
        parts = request.url.path.split("/")
        route = self._routes.get(parts[1]) if len(parts) == 3 and parts[2] == "mcp" else None
        given = request.headers.get("authorization", "").removeprefix("Bearer ")
        if route is None or not hmac.compare_digest(given.encode(), route.credential.encode()):
            return _plain(404, "Not found")
        if request.method not in ("GET", "POST", "DELETE"):
            return _plain(405, "Method not allowed")
        session = request.headers.get(_SESSION)
        if session is not None and session not in route.sessions:
            return _plain(404, "No such MCP session in this run")
        return route

    async def _pass(
        self, route: Route, request: Request, body: bytes, scope: Any, receive: Any, send: Any
    ) -> None:
        response = await self._answer(route, request, body)
        try:
            await response(scope, receive, send)
        finally:
            if isinstance(response, _Passed):
                await response.answer.aclose()

    async def _answer(self, route: Route, request: Request, body: bytes) -> Response:
        given: Any = None
        with contextlib.suppress(ValueError, RecursionError):
            given = json.loads(body)

        def failed(status: int, reason: str) -> Response:
            return _failure(given, status, reason)

        found = await route.grant()
        if isinstance(found, Outcome):
            return failed(503, f"{route.name} wasn't called: {REASONS[found]}")
        grant, until = found
        # A tool's own answer may take longer than the token lasts. A stream that waits for news
        # ends with it, whether or not the server has begun to answer. Claude Code opens it
        # again, and the token is checked again; only a subscriptions/listen that the server
        # never confirmed it leaves closed, whatever the answer is.
        waits = request.method == "GET" or (
            isinstance(given, dict) and given.get("method") == "subscriptions/listen"
        )
        outgoing = self._http.build_request(
            request.method, route.url, headers=route.outgoing(request, grant), content=body or None
        )
        try:
            answer = await asyncio.wait_for(
                self._http.send(outgoing, stream=True), _left(until) if waits else None
            )
        except TimeoutError:
            return Response(media_type="text/event-stream")  # as a stream that ended by itself
        except httpx.HTTPError as err:
            logger.warning("[mcp relay] %s: %s", route.name, type(err).__name__)
            sent = not isinstance(err, _NOT_SENT)
            return failed(
                502,
                f"{route.name} didn't answer. The call may have gone through, so check before "
                "trying it again."
                if sent
                else f"{route.name} can't be reached right now.",
            )
        status = answer.status_code
        if status == 401 or 300 <= status < 400:
            await answer.aclose()
            logger.warning("[mcp relay] %s answered %s", route.name, status)
            if status == 401:
                route.forget(grant)
                return failed(502, f"{route.name} refused the user's access token.")
            return failed(502, f"{route.name} answered with a redirect, which isn't followed.")
        if status < 400 and (session := answer.headers.get(_SESSION)):
            route.sessions.add(session)
        return _Passed(answer, route.name, until if waits else None)


class _Passed(StreamingResponse):
    """The server's answer, passed on as it comes, until `until` (None: until it ends)."""

    def __init__(self, answer: httpx.Response, name: str, until: float | None) -> None:
        self.answer = answer
        super().__init__(
            _chunks(answer, name, until),
            status_code=answer.status_code,
            headers={
                k: v
                for k, v in answer.headers.items()
                if k in _ANSWER_HEADERS or k.startswith("mcp-")
            },
        )


def _left(until: float) -> float:
    return max(0.0, until - time.time())


async def _chunks(answer: httpx.Response, name: str, until: float | None) -> AsyncIterator[bytes]:
    chunks = answer.aiter_bytes()
    try:
        while True:
            left = None if until is None else _left(until)
            yield await asyncio.wait_for(anext(chunks), left)
    except StopAsyncIteration, TimeoutError:
        pass
    except httpx.HTTPError as err:
        logger.warning("[mcp relay] %s: its answer broke off: %s", name, type(err).__name__)


async def _disconnected(receive: Any) -> None:
    while (await receive())["type"] != "http.disconnect":
        pass


def _plain(status: int, error: str) -> Response:
    return JSONResponse({"error": error}, status)


def _failure(given: Any, status: int, reason: str) -> Response:
    """A JSON-RPC error for each call in `given`; `status` when it holds none, such as a notification."""
    many = isinstance(given, list)
    ids = [
        one["id"]
        for one in (given if many else [given])
        if isinstance(one, dict) and "method" in one and one.get("id") is not None
    ]
    if not ids:
        return _plain(status, reason)
    errors = [
        {"jsonrpc": "2.0", "id": i, "error": {"code": _ERROR_CODE, "message": reason}} for i in ids
    ]
    return JSONResponse(errors if many else errors[0])


def grant_from(entry: Any, headers: Mapping[str, str]) -> Grant | Outcome:
    """One server's part of `exchanged` in POST /identity/mcp-tokens' answer."""
    given = entry if isinstance(entry, dict) else {}
    outcome = given.get("outcome")
    token, ends = given.get("accessToken"), given.get("expiresAt")
    if outcome == "ISSUED" and isinstance(token, str) and token and isinstance(ends, str):
        with contextlib.suppress(ValueError):
            expires = datetime.fromisoformat(ends).timestamp()
            if expires > time.time():
                return Grant(token, expires, headers)
    try:
        return Outcome(str(outcome))
    except ValueError:
        return Outcome.TOKEN_SERVICE_UNAVAILABLE


def reach_loopback(env: Mapping[str, str]) -> dict[str, str]:
    """`env`'s NO_PROXY with 127.0.0.1 in it: with a proxy set, Claude Code would look for the relay there."""
    given = env.get("no_proxy") or env.get("NO_PROXY") or ""
    hosts = ",".join(h for h in (given, "127.0.0.1") if h)
    return {"NO_PROXY": hosts, "no_proxy": hosts}
