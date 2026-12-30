"""The login provider's tokens for MCP servers with tokenExchange (token_exchange.py, refresh_tokens.py).

The routes and the store run on a real Postgres; `Provider` below plays the
login provider, with the answers Keycloak 26.7 gives.
"""

from __future__ import annotations

import asyncio
import json
import time
from contextlib import asynccontextmanager
from datetime import datetime
from typing import Any
from urllib.parse import parse_qs

import httpx
import psycopg
import pytest
from support import DEFAULT_WS, SECRET, URL, Client

from api import login_sessions, token_exchange, tokens
from api.config import ConfigError, settings_from_env
from api.refresh_tokens import Cipher
from api.token_exchange import ExchangeSettings
from api.token_exchange import Provider as RealProvider
from api.tools import ExternalServer, TokenExchange, ToolAnswer, ToolsSettings, ToolUi

needs_database = pytest.mark.skipif(not URL, reason="needs TEST_DATABASE_URL")
KEY, NEWER = "k" * 32, "n" * 32
ISSUER = "https://login.example.com/realms/chat"
SETTINGS = ExchangeSettings(ISSUER, "chatroom", "client-secret", (KEY,))
SERVERS = {
    "erp": ExternalServer(
        type="http",
        url="https://erp.example.com/mcp",
        headers={"x-gateway-key": "gateway-key"},
        storage_access=True,
        exchange=TokenExchange("erp-mcp", ("erp.read",)),
        ui=ToolUi("ERP", "ERP", None, None, "auto", ("read",)),
    ),
    "hr": ExternalServer(
        type="http", url="https://hr.example.com/mcp", exchange=TokenExchange("hr-mcp")
    ),
    "lab": ExternalServer(
        type="http",
        url="https://lab.example.com/mcp",
        forward_identity=True,
        ui=ToolUi("Lab", "Lab", None, None, "auto", ("read",)),
    ),
}


class Provider:
    """The login provider: each refresh token works once, as with Keycloak's "revoke refresh token"."""

    def __init__(self) -> None:
        self.good = {"refresh-0"}
        self.refreshes = 0
        self.exchanges: list[dict[str, str]] = []
        self.refused: dict[str, tuple[int, dict[str, Any]]] = {}
        # Run while the provider works on a refresh or an exchange, before it answers.
        self.during: dict[str, Any] = {}
        # Raised, or answered, once the provider has acted on a refresh.
        self.instead: Exception | httpx.Response | None = None
        self.sent: list[str] = []
        self.answer: dict[str, Any] = {}
        self.busy = self.most_busy = 0

    async def __call__(self, request: httpx.Request) -> httpx.Response:
        if request.method == "GET":
            assert str(request.url) == f"{ISSUER}/.well-known/openid-configuration"
            endpoint = "https://login.example.com/token"
            return httpx.Response(200, json={"issuer": ISSUER, "token_endpoint": endpoint})
        form = {k: v[0] for k, v in parse_qs(request.content.decode()).items()}
        assert (form["client_id"], form["client_secret"]) == ("chatroom", "client-secret")
        if form["grant_type"] == "refresh_token":
            return await self._refresh(form["refresh_token"])
        if act := self.during.get("exchange"):
            await act()
        self.exchanges.append(form)
        if refused := self.refused.get(form["audience"]):
            return httpx.Response(refused[0], json=refused[1])
        answer = {
            "access_token": f"token for {form['audience']}",
            "token_type": "Bearer",
            "issued_token_type": "urn:ietf:params:oauth:token-type:access_token",
            "expires_in": 300,
            "scope": f"openid {form.get('scope', '')}",
        }
        given = {k: v for k, v in {**answer, **self.answer}.items() if v is not None}
        return httpx.Response(200, json=given)

    async def _refresh(self, token: str) -> httpx.Response:
        self.sent.append(token)
        self.busy += 1
        self.most_busy = max(self.most_busy, self.busy)
        await asyncio.sleep(0.02)
        self.busy -= 1
        if token not in self.good:
            said = {"error": "invalid_grant", "error_description": "Session not active"}
            return httpx.Response(400, json=said)
        self.refreshes += 1
        self.good = {f"refresh-{self.refreshes}"}
        if act := self.during.get("refresh"):
            await act()
        if isinstance(self.instead, Exception):
            raise self.instead
        if self.instead:
            return self.instead
        body = {"access_token": "for the app", "refresh_token": f"refresh-{self.refreshes}"}
        return httpx.Response(200, json={**body, "token_type": "Bearer", "expires_in": 300})


def signed(sid: str | None, who: str = "alice", **claims: Any) -> dict[str, str]:
    """A chat run's storage token."""
    base = {"sub": f"kc|{who}", "aud": "storage", "via": "remote", "ws": DEFAULT_WS}
    named = {} if sid is None else {"sid": sid}
    all_claims = {**base, **named, "exp": int(time.time()) + 3600, **claims}
    return {tokens.STORAGE_HEADER: tokens.sign(all_claims, SECRET)}


def app(who: str = "alice", sid: str | None = None) -> dict[str, str]:
    claims = {"sub": f"kc|{who}", "exp": int(time.time()) + 300, **({"sid": sid} if sid else {})}
    return {tokens.IDENTITY_HEADER: tokens.sign(claims, SECRET)}


class Chatroom:
    def __init__(self, api: httpx.AsyncClient, state: Any, provider: Provider, url: str) -> None:
        self.api, self.state, self.provider, self.url = api, state, provider, url

    async def sign_in(self, token: str | None = "refresh-0", who: str = "alice") -> str:
        body = {} if token is None else {"refreshToken": token}
        made = await self.api.post("/identity/sessions", headers=app(who), json=body)
        assert made.status_code == 201, made.text
        assert "refresh" not in made.text
        return made.json()["id"]

    async def ask(self, headers: dict[str, str], **servers: list[str]) -> httpx.Response:
        wanted = servers or {"erp": ["exchange"]}
        return await self.api.post(
            "/identity/mcp-tokens", headers=headers, json={"servers": wanted}
        )

    async def outcome(self, headers: dict[str, str], name: str = "erp") -> str:
        """What came of asking for one server; checks that nothing but ISSUED carries a token."""
        answer = await self.ask(headers, **{name: ["exchange", "storage"]})
        one = answer.json()["exchanged"][name]
        if one["outcome"] != "ISSUED":
            assert set(one) == {"outcome"}
            assert answer.json().get("tokens", {name: {}}) == {name: {}}
        return one["outcome"]

    async def sql(self, query: str, *params: Any) -> list[tuple]:
        async with await psycopg.AsyncConnection.connect(self.url, autocommit=True) as conn:
            cur = await conn.execute(query, params)  # type: ignore[arg-type]
            return await cur.fetchall() if cur.description else []

    async def stored(self) -> str | None:
        """The refresh token in the only row there is, decrypted."""
        rows = await self.sql("SELECT session_id, key_id, token FROM login_refresh_tokens")
        assert len(rows) <= 1
        return Cipher([KEY, NEWER]).decrypt(str(rows[0][0]), *rows[0][1:]) if rows else None


@asynccontextmanager
async def running(url: str, settings: ExchangeSettings = SETTINGS, provider=None):
    provider = provider or Provider()
    tools = ToolsSettings(servers=SERVERS)
    async with Client(url, SECRET, tools=tools, exchange=settings) as (api, server):
        state = server.state
        await state.token_exchange.provider.close()
        state.token_exchange.provider = RealProvider(settings, httpx.MockTransport(provider))
        yield Chatroom(api, state, provider, url)


@pytest.fixture
async def chat(database):
    async with running(database) as chatroom:
        yield chatroom


# --- What is issued


@needs_database
@pytest.mark.anyio
async def test_a_run_gets_a_token_made_for_each_server(chat):
    run = signed(await chat.sign_in())
    answer = await chat.ask(run, erp=["exchange", "storage"], hr=["exchange"], lab=["identity"])
    assert (answer.status_code, answer.headers["cache-control"]) == (200, "no-store")
    body = answer.json()
    assert body["exchanged"]["erp"]["accessToken"] == "token for erp-mcp"
    assert body["exchanged"]["hr"]["accessToken"] == "token for hr-mcp"
    assert set(body["tokens"]["erp"]) == {"storage"} and body["tokens"]["hr"] == {}
    assert set(body["tokens"]["lab"]) == {"identity"}
    ends = datetime.fromisoformat(body["exchanged"]["erp"]["expiresAt"]).timestamp()
    assert abs(ends - (time.time() + 300)) < 5
    # One refresh for both, with the audience and scopes the operator set.
    assert chat.provider.refreshes == 1
    asked = {e["audience"]: e for e in chat.provider.exchanges}
    assert asked["erp-mcp"]["scope"] == "erp.read" and "scope" not in asked["hr-mcp"]
    assert {e["subject_token"] for e in asked.values()} == {"for the app"}
    # Each refresh is written down for the next.
    assert await chat.stored() == "refresh-1"
    assert await chat.outcome(run) == "ISSUED"
    assert await chat.stored() == "refresh-2"


@needs_database
@pytest.mark.anyio
async def test_a_token_is_good_no_longer_than_the_run_and_the_sign_in(chat):
    sid = await chat.sign_in()
    soon = int(time.time()) + 100
    one = (await chat.ask(signed(sid, exp=soon))).json()["exchanged"]["erp"]
    assert datetime.fromisoformat(one["expiresAt"]).timestamp() == soon
    await chat.sql("UPDATE login_sessions SET expires_at = now() + interval '50 seconds'")
    one = (await chat.ask(signed(sid))).json()["exchanged"]["erp"]
    assert datetime.fromisoformat(one["expiresAt"]).timestamp() < time.time() + 51


# --- Who and what is refused


@needs_database
@pytest.mark.anyio
async def test_only_servers_with_token_exchange(chat):
    run = signed(await chat.sign_in())
    for name in ("lab", "unknown", "a-hub-plugins"):
        assert await chat.outcome(run, name) == "NOT_CONFIGURED"
    assert chat.provider.refreshes == 0
    # The caller names a server, never what the token is for.
    for body in ({"erp": {"audience": "hr-mcp"}}, {"erp": ["exchange", "hr-mcp"]}):
        assert (await chat.ask(run, **body)).status_code == 400
    # Refusing one leaves the others alone.
    answer = await chat.ask(run, unknown=["exchange"], hr=["exchange"], lab=["identity"])
    assert answer.json()["exchanged"]["unknown"] == {"outcome": "NOT_CONFIGURED"}
    assert answer.json()["exchanged"]["hr"]["outcome"] == "ISSUED"
    assert set(answer.json()["tokens"]["lab"]) == {"identity"}


@needs_database
@pytest.mark.anyio
async def test_exchange_needs_a_live_sign_in_of_the_same_user(chat):
    alices = await chat.sign_in()
    # A token without a sign-in still gets the other kinds, as before.
    for none in (None, ""):
        run = signed(none)
        if none is None:
            answer = await chat.ask(run, erp=["exchange"], lab=["identity"])
            assert set(answer.json()["tokens"]["lab"]) == {"identity"}
        assert await chat.outcome(run) == "REAUTH_REQUIRED"
    assert await chat.outcome(signed(alices, "bob")) == "REAUTH_REQUIRED"
    assert await chat.outcome(signed(7)) == "REAUTH_REQUIRED"  # type: ignore[arg-type]
    # Only a chat run's token gets here, not one an MCP server was given, nor the app's.
    for headers in (signed(alices, via="mcp:erp"), app(sid=alices), {}):
        answer = await chat.ask(headers)
        assert answer.status_code == 401 and "exchanged" not in answer.json()
    assert chat.provider.refreshes == 0

    await chat.api.delete("/identity/session", headers=app(sid=alices))
    assert await chat.outcome(signed(alices)) == "REAUTH_REQUIRED"
    assert chat.provider.refreshes == 0


@needs_database
@pytest.mark.anyio
async def test_a_sign_in_that_cant_be_checked_gets_nothing(chat, monkeypatch):
    run = signed(await chat.sign_in())

    async def not_ready() -> bool:
        return False

    ready, chat.state.storage_ready = chat.state.storage_ready, not_ready
    assert await chat.outcome(run) == "TOKEN_SERVICE_UNAVAILABLE"
    chat.state.storage_ready = ready


@needs_database
@pytest.mark.anyio
@pytest.mark.parametrize("failing", [1, 2])
async def test_nothing_is_given_out_when_the_sign_in_cant_be_checked(chat, monkeypatch, failing):
    sid = await chat.sign_in()
    access = chat.state.storage.access
    real, calls = access.session_expiry, 0

    async def fails(*args: Any) -> Any:
        nonlocal calls
        calls += 1
        if calls == failing:
            raise psycopg.OperationalError("the database went away")
        return await real(*args)

    async def sign_out() -> None:
        await chat.sql("DELETE FROM login_sessions")

    if failing == 2:
        chat.provider.during["exchange"] = sign_out
    monkeypatch.setattr(access, "session_expiry", fails)
    # One server with tokenExchange and one without, whose tokens don't come from the provider.
    batch = {"erp": ["exchange", "storage"], "lab": ["identity", "storage"]}
    answer = await chat.ask(signed(sid), **batch)
    assert answer.status_code == 503
    assert set(answer.json()) == {"error", "exchanged"}
    assert answer.json()["exchanged"] == {"erp": {"outcome": "TOKEN_SERVICE_UNAVAILABLE"}}
    assert len(chat.provider.exchanges) == failing - 1


@needs_database
@pytest.mark.anyio
async def test_a_failure_of_the_store_gives_out_nothing(chat, monkeypatch):
    run = signed(await chat.sign_in())

    async def broken(*_: Any) -> None:
        raise psycopg.OperationalError("the database went away")

    monkeypatch.setattr(chat.state.token_exchange.refresh, "lease", broken)
    answer = await chat.ask(run, erp=["exchange"], lab=["identity"])
    assert answer.status_code == 503 and "tokens" not in answer.json()
    # Without tokenExchange in it, a request doesn't depend on that store.
    assert (await chat.ask(run, lab=["identity"])).status_code == 200


@needs_database
@pytest.mark.anyio
async def test_a_protected_server_gets_only_what_its_entry_allows(chat):
    run = signed(await chat.sign_in())
    # Without asking for the token it requires, nothing.
    for kinds in (["storage"], ["identity", "storage"], []):
        answer = await chat.ask(run, erp=kinds, lab=["identity"])
        assert answer.status_code == 200 and "exchanged" not in answer.json()
        assert answer.json()["tokens"]["erp"] == {}
        assert set(answer.json()["tokens"]["lab"]) == {"identity"}
    assert chat.provider.refreshes == 0
    # With it, the kinds its entry turns on, and no other.
    answer = await chat.ask(
        run, erp=["exchange", "identity", "storage"], hr=["exchange", "storage"]
    )
    assert {n: one["outcome"] for n, one in answer.json()["exchanged"].items()} == {
        "erp": "ISSUED",
        "hr": "ISSUED",
    }
    assert set(answer.json()["tokens"]["erp"]) == {"storage"}
    assert answer.json()["tokens"]["hr"] == {}
    # An ordinary server still gets what is asked for.
    answer = await chat.ask(run, lab=["identity", "storage"])
    assert set(answer.json()["tokens"]["lab"]) == {"identity", "storage"}


@needs_database
@pytest.mark.anyio
@pytest.mark.parametrize("step", ["refresh", "exchange"])
async def test_signing_out_during_an_exchange_gives_out_no_token(chat, step):
    sid = await chat.sign_in()

    async def sign_out() -> None:
        await chat.api.delete("/identity/session", headers=app(sid=sid))

    chat.provider.during[step] = sign_out
    answer = await chat.ask(signed(sid), erp=["exchange"], lab=["identity"])
    assert answer.status_code == 401
    assert answer.json()["exchanged"] == {"erp": {"outcome": "REAUTH_REQUIRED"}}
    assert "tokens" not in answer.json()
    assert await chat.sql("SELECT 1 FROM login_refresh_tokens") == []


@needs_database
@pytest.mark.anyio
async def test_a_run_that_ends_during_an_exchange_gets_no_token(chat, monkeypatch):
    sid = await chat.sign_in()
    run = signed(sid, exp=int(time.time()) + 60)
    real = time.time

    async def an_hour_passes() -> None:
        monkeypatch.setattr(token_exchange.time, "time", lambda: real() + 3600)

    chat.provider.during["exchange"] = an_hour_passes
    answer = await chat.ask(run)
    monkeypatch.undo()
    assert answer.status_code == 401
    assert answer.json()["exchanged"] == {"erp": {"outcome": "RUN_EXPIRED"}}
    # And one that had already ended when it asked.
    before = chat.provider.refreshes
    assert await chat.outcome(signed(sid, exp=int(time.time()) - 1)) == "RUN_EXPIRED"
    old_server = signed(sid, via="mcp:erp", exp=int(time.time()) - 1)
    assert "exchanged" not in (await chat.ask(old_server)).json()
    assert chat.provider.refreshes == before


# --- The "+" menu's buttons


class Buttons:
    """Presses a server's button; `calls` are the headers of what reached an MCP server."""

    def __init__(self, chat: Chatroom) -> None:
        self.chat = chat
        self.calls: list[tuple[str, dict[str, str]]] = []
        chat.state.call_tool = self._call

    async def _call(self, name, _server, _tool, _args, headers, _timeout, expires) -> ToolAnswer:
        # Its caller says when the token ends: within the provider's minutes.
        assert (expires is not None) == (name == "erp")
        self.calls.append((name, headers))
        return ToolAnswer({"ok": True}, "", False)

    async def press(self, headers: dict[str, str], server: str = "erp") -> tuple[int, Any]:
        answer = await self.chat.api.post(f"/tools/{server}/read", headers=headers, json={})
        assert "token for" not in answer.text
        return answer.status_code, answer.json().get("outcome")


@needs_database
@pytest.mark.anyio
async def test_a_button_calls_a_server_with_the_providers_token(chat):
    buttons = Buttons(chat)
    sid = await chat.sign_in()
    menu = (await chat.api.get("/tools", headers=app(sid=sid))).json()["tools"]
    assert [t["server"] for t in menu] == ["erp", "lab"]
    assert await buttons.press(app(sid=sid)) == (200, None)
    ((name, headers),) = buttons.calls
    assert name == "erp" and headers["Authorization"] == "Bearer token for erp-mcp"
    assert headers["x-gateway-key"] == "gateway-key"
    assert tokens.STORAGE_HEADER in headers and tokens.IDENTITY_HEADER not in headers


@needs_database
@pytest.mark.anyio
async def test_a_button_without_a_token_calls_nothing(chat):
    buttons = Buttons(chat)
    sid = await chat.sign_in()
    chat.provider.refused["erp-mcp"] = (400, NO_AUDIENCE)
    assert await buttons.press(app(sid=sid)) == (403, "PERMISSION_DENIED")
    chat.provider.refused["erp-mcp"] = (503, {})
    assert await buttons.press(app(sid=sid)) == (503, "TOKEN_SERVICE_UNAVAILABLE")
    chat.provider.refused.clear()
    # A sign-in without a refresh token, one of somebody else, and none.
    assert await buttons.press(app(sid=await chat.sign_in(None))) == (401, "REAUTH_REQUIRED")
    assert await buttons.press(app()) == (401, "REAUTH_REQUIRED")
    assert await buttons.press(app("bob", sid)) == (401, None)
    # Signing out while the provider works.
    chat.provider.during["exchange"] = lambda: chat.api.delete(
        "/identity/session", headers=app(sid=sid)
    )
    assert await buttons.press(app(sid=sid)) == (401, "REAUTH_REQUIRED")
    assert buttons.calls == []
    # Other servers' buttons still work.
    assert await buttons.press(app(sid=await chat.sign_in(None)), "lab") == (200, None)
    assert [name for name, _ in buttons.calls] == ["lab"]


# --- What the provider says

NO_AUDIENCE = {
    "error": "invalid_request",
    "error_description": "Requested audience not available: erp-mcp",
}


@needs_database
@pytest.mark.anyio
@pytest.mark.parametrize(
    ("status", "said", "outcome"),
    [
        # Keycloak, to a user without a role on the server's client.
        (400, NO_AUDIENCE, "PERMISSION_DENIED"),
        (403, {"error": "access_denied"}, "PERMISSION_DENIED"),
        (400, {"error": "invalid_target"}, "PERMISSION_DENIED"),
        # The same code, but nothing the user can do about it.
        (
            400,
            {
                "error": "invalid_request",
                "error_description": "Standard token exchange is not enabled for the requested client",
            },
            "TOKEN_SERVICE_UNAVAILABLE",
        ),
        (
            400,
            {"error": "invalid_client", "error_description": "Audience not found"},
            "TOKEN_SERVICE_UNAVAILABLE",
        ),
        (400, {"error": "invalid_scope"}, "TOKEN_SERVICE_UNAVAILABLE"),
        (503, {}, "TOKEN_SERVICE_UNAVAILABLE"),
    ],
)
async def test_refused_exchanges(chat, status, said, outcome):
    chat.provider.refused["erp-mcp"] = (status, said)
    run = signed(await chat.sign_in())
    answer = await chat.ask(run, erp=["exchange", "storage"], hr=["exchange"], lab=["identity"])
    body = answer.json()
    assert body["exchanged"]["erp"] == {"outcome": outcome}
    # None of its tokens without the one it needs; the other servers get theirs.
    assert body["tokens"]["erp"] == {}
    assert body["exchanged"]["hr"]["outcome"] == "ISSUED" and body["tokens"]["lab"]


@needs_database
@pytest.mark.anyio
@pytest.mark.parametrize(
    ("answer", "outcome"),
    [
        ({"scope": "openid"}, "PERMISSION_DENIED"),
        ({"scope": None}, "ISSUED"),  # the same as asked for
        ({"expires_in": None}, "TOKEN_SERVICE_UNAVAILABLE"),
        ({"expires_in": 0}, "TOKEN_SERVICE_UNAVAILABLE"),
        ({"token_type": "DPoP"}, "TOKEN_SERVICE_UNAVAILABLE"),
        (
            {"issued_token_type": "urn:ietf:params:oauth:token-type:id_token"},
            "TOKEN_SERVICE_UNAVAILABLE",
        ),
        ({"access_token": ""}, "TOKEN_SERVICE_UNAVAILABLE"),
    ],
)
async def test_an_exchange_must_give_what_was_asked_for(chat, answer, outcome):
    chat.provider.answer = answer
    assert await chat.outcome(signed(await chat.sign_in())) == outcome


# --- The refresh token


@needs_database
@pytest.mark.anyio
async def test_requests_of_one_sign_in_refresh_one_at_a_time(chat):
    run = signed(await chat.sign_in())
    assert set(await asyncio.gather(*(chat.outcome(run) for _ in range(6)))) == {"ISSUED"}
    assert (chat.provider.most_busy, chat.provider.refreshes) == (1, 6)
    assert await chat.stored() == "refresh-6"


@needs_database
@pytest.mark.anyio
@pytest.mark.parametrize(
    "instead",
    [
        httpx.ReadError("the connection dropped"),
        httpx.ReadTimeout("no answer in time"),
        httpx.RemoteProtocolError("disconnected without a response"),
        httpx.WriteError("the connection dropped"),
        httpx.Response(502),
        httpx.Response(504),
        httpx.Response(200, text="not JSON"),
    ],
    ids=lambda one: type(one).__name__ + str(getattr(one, "status_code", "")),
)
async def test_a_token_that_may_be_used_up_is_never_sent_again(chat, instead):
    run = signed(await chat.sign_in())
    chat.provider.instead = instead
    assert await chat.outcome(run) == "REAUTH_REQUIRED"
    assert await chat.sql("SELECT 1 FROM login_refresh_tokens") == []
    chat.provider.instead = None
    assert await chat.outcome(run) == "REAUTH_REQUIRED"
    assert chat.provider.sent == ["refresh-0"]
    # The sign-in itself goes on, and signing in again brings a new token.
    assert (await chat.ask(run, lab=["identity"])).status_code == 200
    chat.provider.good = {"refresh-new"}
    assert await chat.outcome(signed(await chat.sign_in("refresh-new"))) == "ISSUED"


@needs_database
@pytest.mark.anyio
@pytest.mark.parametrize(
    ("asked", "instead"),
    [
        ("GET", httpx.Response(503)),
        ("GET", httpx.ReadTimeout("no answer in time")),
        ("POST", httpx.ConnectError("refused")),
        ("POST", httpx.ConnectTimeout("unreachable")),
        ("POST", httpx.PoolTimeout("too many requests")),
        ("POST", httpx.Response(401, json={"error": "unauthorized_client"})),
        ("POST", httpx.Response(429)),
    ],
    ids=lambda one: one if isinstance(one, str) else type(one).__name__,
)
async def test_a_token_the_provider_never_took_is_used_again(chat, asked, instead):
    run = signed(await chat.sign_in())

    async def turned_away(request: httpx.Request) -> httpx.Response:
        if request.method != asked:
            return await chat.provider(request)
        if isinstance(instead, Exception):
            raise instead
        return instead

    exchanger = chat.state.token_exchange
    working, exchanger.provider = (
        exchanger.provider,
        RealProvider(SETTINGS, httpx.MockTransport(turned_away)),
    )
    assert await chat.outcome(run) == "TOKEN_SERVICE_UNAVAILABLE"
    assert chat.provider.sent == []
    exchanger.provider = working
    assert await chat.outcome(run) == "ISSUED"


@needs_database
@pytest.mark.anyio
async def test_a_token_whose_request_died_is_never_sent_again(chat, monkeypatch):
    run = signed(await chat.sign_in())
    store = chat.state.token_exchange.refresh
    [(sid,)] = await chat.sql("SELECT id::text FROM login_sessions")
    dead = await store.lease(sid, "kc|alice")
    monkeypatch.setattr(token_exchange, "WAIT_SECONDS", 0.2)
    assert await chat.outcome(run) == "TOKEN_SERVICE_UNAVAILABLE"
    await chat.sql("UPDATE login_refresh_tokens SET lease_until = now() - interval '1 second'")
    # Nobody can say whether it was sent.
    assert await chat.outcome(run) == "REAUTH_REQUIRED"
    assert chat.provider.sent == []
    # Should that request come back after all, it brings nothing back.
    assert not await store.replace(dead, "refresh-late")
    assert await chat.sql("SELECT 1 FROM login_refresh_tokens") == []


@needs_database
@pytest.mark.anyio
async def test_a_late_holder_gives_out_no_token(chat):
    run = signed(await chat.sign_in())

    async def someone_else_takes_the_lease() -> None:
        await chat.sql("UPDATE login_refresh_tokens SET lease = gen_random_uuid()")

    chat.provider.during["refresh"] = someone_else_takes_the_lease
    assert await chat.outcome(run) == "TOKEN_SERVICE_UNAVAILABLE"
    assert chat.provider.exchanges == []


@needs_database
@pytest.mark.anyio
async def test_a_refresh_token_is_encrypted_and_goes_with_its_sign_in(chat):
    sid = await chat.sign_in()
    [(row,)] = await chat.sql("SELECT row_to_json(t)::text FROM login_refresh_tokens t")
    assert b"refresh-0".hex() not in row and "refresh-0" not in row
    # The role users' queries run as can't read it.
    async with await psycopg.AsyncConnection.connect(chat.url) as conn:
        await conn.execute("SET ROLE knowledge_user")
        with pytest.raises(psycopg.errors.InsufficientPrivilege):
            await conn.execute("SELECT 1 FROM login_refresh_tokens")
    # Another user gets nothing by naming the sign-in; its own user does.
    kept = chat.state.token_exchange.refresh
    assert await kept.lease(sid, "kc|bob") is None
    held = await kept.lease(sid, "kc|alice")
    assert held is not None and held.token == "refresh-0"
    await chat.api.delete("/identity/session", headers=app(sid=sid))
    assert await chat.sql("SELECT 1 FROM login_refresh_tokens") == []


@needs_database
@pytest.mark.anyio
async def test_expired_sign_ins_go_without_anyone_signing_in(chat, monkeypatch):
    expired, lasting = await chat.sign_in(), await chat.sign_in("refresh-1", "bob")
    await chat.sql("UPDATE login_sessions SET expires_at = now() WHERE id = %s", expired)
    assert len(await chat.sql("SELECT 1 FROM login_refresh_tokens")) == 2
    monkeypatch.setattr(login_sessions, "FORGET_SECONDS", 0.01)
    job = asyncio.create_task(login_sessions.forget_expired(chat.state.pool))
    await asyncio.sleep(0.2)
    job.cancel()
    assert await chat.sql("SELECT id::text FROM login_sessions") == [(lasting,)]
    assert len(await chat.sql("SELECT 1 FROM login_refresh_tokens")) == 1


@needs_database
@pytest.mark.anyio
async def test_keys_are_replaced_without_signing_anyone_out(database):
    provider = Provider()

    def with_keys(*keys: str) -> ExchangeSettings:
        return ExchangeSettings(ISSUER, "chatroom", "client-secret", keys)

    async with running(database, provider=provider) as chat:
        run = signed(await chat.sign_in())
        [(old,)] = await chat.sql("SELECT key_id FROM login_refresh_tokens")
    async with running(database, with_keys(NEWER, KEY), provider) as chat:
        assert await chat.outcome(run) == "ISSUED"
        [(new,)] = await chat.sql("SELECT key_id FROM login_refresh_tokens")
        assert new != old
    async with running(database, with_keys(NEWER), provider) as chat:
        assert await chat.outcome(run) == "ISSUED"
    # A key taken away too early: sign in again, and the row isn't left leased.
    async with running(database, with_keys("z" * 32), provider) as chat:
        assert await chat.outcome(run) == "REAUTH_REQUIRED"
    async with running(database, with_keys(NEWER), provider) as chat:
        assert await chat.outcome(run) == "ISSUED"


@needs_database
@pytest.mark.anyio
async def test_sign_ins_with_and_without_a_refresh_token(chat, caplog):
    assert await chat.outcome(signed(await chat.sign_in(None))) == "REAUTH_REQUIRED"
    assert "no refresh token" in caplog.text
    # An app from before this sends no body at all.
    assert (await chat.api.post("/identity/sessions", headers=app())).status_code == 201
    for bad in ('{"refreshToken": 1}', "[]", "{", "null", '"x"', "x" * 70_000):
        refused = await chat.api.post("/identity/sessions", headers=app(), content=bad)
        assert refused.status_code == 400, bad[:20]
    assert await chat.sql("SELECT 1 FROM login_refresh_tokens") == []


@needs_database
@pytest.mark.anyio
async def test_nothing_is_kept_when_no_server_needs_it(database):
    async with Client(database, SECRET, tools=ToolsSettings({"lab": SERVERS["lab"]})) as (
        api,
        app_,
    ):
        chat = Chatroom(api, app_.state, Provider(), database)
        run = signed(await chat.sign_in("refresh-0"))
        assert await chat.sql("SELECT 1 FROM login_refresh_tokens") == []
        assert await chat.outcome(run, "lab") == "NOT_CONFIGURED"


def test_a_token_cant_be_moved_to_another_sign_in():
    cipher = Cipher([KEY])
    key_id, data = cipher.encrypt("one", "refresh")
    assert cipher.decrypt("one", key_id, data) == "refresh"
    assert cipher.decrypt("two", key_id, data) is None
    assert cipher.decrypt("one", key_id, data[:-1] + bytes([data[-1] ^ 1])) is None
    assert Cipher([NEWER]).decrypt("one", key_id, data) is None
    assert cipher.encrypt("one", "refresh")[1] != data


# --- Its settings

ENV = {
    "AUTH_MODE": "oidc",
    "AUTH_SECRET": SECRET,
    "DATABASE_URL": "postgres://db/x",
    "OIDC_ISSUER": ISSUER,
    "OIDC_CLIENT_ID": "chatroom",
    "OIDC_CLIENT_SECRET": "client-secret",
    "REFRESH_TOKEN_KEYS": f"{NEWER}, {KEY}",
    "MCP_SERVERS": json.dumps(
        {"erp": {"url": "https://erp.example.com/mcp", "tokenExchange": {"audience": "erp-mcp"}}}
    ),
}


def test_the_settings_are_needed_only_with_a_server_that_uses_them():
    found = settings_from_env(ENV).exchange
    assert found == ExchangeSettings(ISSUER, "chatroom", "client-secret", (NEWER, KEY))
    plain = {"MCP_SERVERS": '{"lab": {"url": "https://lab.example.com/mcp"}}'}
    assert settings_from_env({**ENV, **plain}).exchange is None
    for name in ENV:
        if name.startswith(("OIDC", "REFRESH", "DATABASE")):
            with pytest.raises(ConfigError, match=name):
                settings_from_env({**ENV, name: " "})


@pytest.mark.parametrize(
    ("changed", "why"),
    [
        ({"AUTH_MODE": "local", "AUTH_SECRET": ""}, "needs login"),
        ({"REFRESH_TOKEN_KEYS": f"{KEY},short"}, "32 characters"),
        ({"REFRESH_TOKEN_KEYS": f"{KEY},{SECRET}"}, "AUTH_SECRET"),
        ({"OIDC_ISSUER": "http://login.example.com"}, "https"),
        ({"OIDC_ISSUER": "login.example.com"}, "https"),
    ],
)
def test_settings_that_stop_startup(changed, why):
    with pytest.raises(ConfigError, match=why):
        settings_from_env({**ENV, **changed})


def test_plain_http_only_on_this_machine_or_when_allowed():
    local = settings_from_env({**ENV, "OIDC_ISSUER": "http://localhost:8080/realms/chat"})
    assert local.exchange and not local.exchange.allow_http
    allowed = {"OIDC_ISSUER": "http://keycloak/realms/chat", "AUTH_ALLOW_HTTP": "true"}
    assert settings_from_env({**ENV, **allowed}).exchange


@pytest.mark.anyio
@pytest.mark.parametrize(
    "found",
    [
        {"issuer": "https://other.example.com", "token_endpoint": "https://login.example.com/t"},
        {"issuer": ISSUER, "token_endpoint": "http://login.example.com/t"},
        {"issuer": ISSUER},
    ],
)
async def test_secrets_go_only_to_the_configured_provider(found):
    asked: list[httpx.Request] = []

    def answer(request: httpx.Request) -> httpx.Response:
        asked.append(request)
        return httpx.Response(200, json=found)

    provider = RealProvider(SETTINGS, httpx.MockTransport(answer))
    with pytest.raises(token_exchange.Failed) as failed:
        await provider.refresh("refresh-0")
    assert failed.value.outcome == "TOKEN_SERVICE_UNAVAILABLE"
    assert [r.method for r in asked] == ["GET"]


@pytest.mark.anyio
async def test_a_redirect_from_the_provider_is_not_followed():
    asked: list[str] = []

    def answer(request: httpx.Request) -> httpx.Response:
        asked.append(str(request.url))
        if request.method == "GET":
            endpoint = "https://login.example.com/token"
            return httpx.Response(200, json={"issuer": ISSUER, "token_endpoint": endpoint})
        return httpx.Response(307, headers={"Location": "https://elsewhere.example.com/"})

    provider = RealProvider(SETTINGS, httpx.MockTransport(answer))
    with pytest.raises(token_exchange.Failed):
        await provider.refresh("refresh-0")
    assert asked[-1] == "https://login.example.com/token"
