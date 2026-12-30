"""Sign-ins kept by the server, and what ending one stops (login_sessions.py), on a real Postgres."""

from __future__ import annotations

import time
from dataclasses import replace
from typing import Any

import psycopg
import pytest
from support import DEFAULT_WS, SECRET, URL, Client, join

from api import tokens
from api.access import Principal
from api.session import Session
from api.tools import ExternalServer, ToolAnswer, ToolsSettings, ToolUi

pytestmark = [
    pytest.mark.skipif(not URL, reason="needs TEST_DATABASE_URL"),
    pytest.mark.anyio,
]


def signed(who: str, sid: str | None = None, **claims: Any) -> str:
    name = who.capitalize()
    named = {"sub": f"kc|{who}", "email": f"{who}@example.com", "name": name}
    session = {} if sid is None else {"sid": sid}
    return tokens.sign({**named, **session, "exp": int(time.time()) + 3600, **claims}, SECRET)


def app(who: str, sid: str | None = None) -> dict[str, str]:
    """What the app sends for someone, signed in as `sid`."""
    return {tokens.IDENTITY_HEADER: signed(who, sid)}


def storage(who: str, sid: str | None, via: str = "remote") -> dict[str, str]:
    return {tokens.STORAGE_HEADER: signed(who, sid, aud="storage", via=via, ws=DEFAULT_WS)}


async def sign_in(api, who: str) -> str:
    made = await api.post("/identity/sessions", headers=app(who))
    assert made.status_code == 201, made.text
    return made.json()["id"]


async def status(api, headers: dict[str, str], path: str = "/nodes") -> int:
    return (await api.get(path, headers=headers)).status_code


async def test_a_sign_in_lasts_until_it_is_ended(api):
    here, there = await sign_in(api, "alice"), await sign_in(api, "alice")
    seen = await api.get("/identity/session", headers=app("alice", here))
    assert (seen.status_code, seen.json()["id"]) == (200, here)
    assert seen.json()["expiresAt"].endswith("Z")
    assert await status(api, app("alice", here)) == 200

    out = await api.delete("/identity/session", headers=app("alice", here))
    assert (out.status_code, out.json()) == (200, {"ended": 1})
    # The copied cookie is no good any more; the other browser's still is.
    assert await status(api, app("alice", here)) == 401
    assert await status(api, app("alice", here), "/identity/session") == 401
    assert await status(api, app("alice", there)) == 200


async def test_signing_out_everywhere(api):
    first, second = await sign_in(api, "alice"), await sign_in(api, "alice")
    other = await sign_in(api, "bob")
    out = await api.delete("/identity/session?all=true", headers=app("alice", first))
    assert out.json() == {"ended": 2}
    assert [await status(api, app("alice", sid)) for sid in (first, second)] == [401, 401]
    assert await status(api, app("bob", other), "/workspaces") == 200


async def test_only_a_sign_in_of_ones_own_counts(api):
    alices = await sign_in(api, "alice")
    for sid in (alices, "", "nonsense", "00000000-0000-4000-8000-000000000000"):
        assert await status(api, app("bob", sid), "/workspaces") == 401, sid
    # A claim that isn't text is no sign-in either.
    claims = {"sub": "kc|alice", "sid": None, "exp": int(time.time()) + 3600}
    odd = {tokens.IDENTITY_HEADER: tokens.sign(claims, SECRET)}
    assert await status(api, odd) == 401


async def test_an_expired_sign_in_is_over_and_swept(api, database):
    old = await sign_in(api, "alice")
    async with await psycopg.AsyncConnection.connect(database, autocommit=True) as conn:
        await conn.execute("UPDATE login_sessions SET expires_at = now() - interval '1 second'")
        assert await status(api, app("alice", old)) == 401
        await sign_in(api, "bob")
        cur = await conn.execute("SELECT count(*) FROM login_sessions")
        assert (await cur.fetchone())[0] == 1  # type: ignore[index]


async def test_the_tokens_of_a_sign_in_end_with_it(database):
    async with Client(database, SECRET, memory=True) as (api, _):
        sid = await sign_in(api, "alice")
        run = storage("alice", sid)
        traded = await api.post(
            "/identity/mcp-tokens", headers=run, json={"servers": {"lab": ["storage", "identity"]}}
        )
        lab = traded.json()["tokens"]["lab"]
        assert tokens.verify(lab["storage"], SECRET, "storage")["sid"] == sid  # type: ignore[index]
        lab_storage = {tokens.STORAGE_HEADER: lab["storage"]}
        memory = {
            tokens.MEMORY_HEADER: signed(
                "alice", sid, aud="memory", via="remote", thread="t1", node=None, ws=DEFAULT_WS
            )
        }
        assert await status(api, run) == await status(api, lab_storage) == 200
        assert await status(api, memory, "/memory/agent") == 200

        await api.delete("/identity/session", headers=app("alice", sid))
        assert [await status(api, run), await status(api, lab_storage)] == [401, 401]
        assert await status(api, memory, "/memory/agent") == 401
        again = await api.post("/identity/mcp-tokens", headers=run, json={"servers": {"lab": []}})
        assert again.status_code == 401
        asked = await api.post("/suggest", headers=app("alice", sid), json={})
        assert asked.status_code == 401
        # The app saves a run that outlasts the sign-in without naming it.
        assert await status(api, app("alice")) == 200


async def test_an_owner_signs_a_member_out(api):
    await status(api, app("alice"))
    [bob, carol] = await join(api, app("alice"), app("bob"), app("carol"))
    bobs = [await sign_in(api, "bob"), await sign_in(api, "bob")]
    path = f"/workspaces/{DEFAULT_WS}/members/{bob}/sessions"

    for who in ("bob", "carol"):  # not even oneself this way
        refused = await api.delete(path, headers=app(who))
        assert refused.status_code == 403, refused.text
    assert (await api.delete(path, headers=storage("alice", None))).status_code == 403
    assert [await status(api, app("bob", sid)) for sid in bobs] == [200, 200]

    out = await api.delete(path, headers=app("alice"))
    assert (out.status_code, out.json()) == (200, {"ended": 2})
    assert [await status(api, app("bob", sid)) for sid in bobs] == [401, 401]
    # Signed out, not removed: signing in again works.
    assert await status(api, app("bob", await sign_in(api, "bob"))) == 200
    log = (await api.get("/access/audit?limit=1", headers=app("alice"))).json()["entries"][0]
    assert (log["action"], log["target"]) == ("member.sign_out", {"user": bob, "ended": 2})

    stranger = await api.post("/identity/sessions", headers=app("dave"))
    assert stranger.status_code == 201
    unknown = f"/workspaces/{DEFAULT_WS}/members/00000000-0000-4000-8000-000000000000/sessions"
    assert (await api.delete(unknown, headers=app("alice"))).status_code == 404
    assert carol


async def test_an_admin_does_not_sign_people_out(api):
    await status(api, app("alice"))
    [bob] = await join(api, app("alice"), app("bob"))
    await join(api, app("alice"), app("carol"), role="admin")
    refused = await api.delete(
        f"/workspaces/{DEFAULT_WS}/members/{bob}/sessions", headers=app("carol")
    )
    assert refused.status_code == 403


async def test_only_the_apps_token_reaches_the_routes(api):
    sid = await sign_in(api, "alice")
    assert (await api.post("/identity/sessions")).status_code == 401
    assert (await api.post("/identity/sessions", headers=storage("alice", sid))).status_code == 401
    assert (await api.delete("/identity/session", headers=storage("alice", sid))).status_code == 401
    assert (await api.delete("/identity/session", headers=app("alice"))).status_code == 401
    assert (await api.get("/identity/sessions", headers=app("alice", sid))).status_code == 405


async def test_nothing_is_kept_without_login_or_a_database(database):
    async with Client(database, None) as (api, _):
        assert (await api.post("/identity/sessions")).status_code == 404
    async with Client("", SECRET) as (api, _):
        assert (await api.post("/identity/sessions", headers=app("alice"))).status_code == 404


async def test_a_database_that_is_not_ready_is_not_one_without_sign_ins(monkeypatch):
    # 503, not 404: the app must not sign someone in without keeping it.
    async with Client("", SECRET) as (api, server):
        monkeypatch.setattr(
            server.state, "settings", replace(server.state.settings, database_url="configured")
        )
        assert (await api.post("/identity/sessions", headers=app("alice"))).status_code == 503
        # Nor is a sign-in taken as lasting while it can't be looked up.
        asked = await api.post("/suggest", headers=app("alice", "x"), json={})
        assert asked.status_code == 401


async def test_an_open_stream_ends_with_its_sign_in(database):
    async with Client(database, SECRET) as (api, server):
        sid = await sign_in(api, "alice")
        await status(api, app("alice", sid))
        storage = server.state.storage
        user = await storage.access.user_for_subject("kc|alice")

        def session(name: str | None) -> Session:
            return Session(storage, storage.access, Principal(user_id=user, session=name), "owner")

        # What the stream asks before each change, and while it is quiet.
        assert await session(sid).still_member() and await session(None).still_member()
        await api.delete("/identity/session", headers=app("alice", sid))
        assert not await session(sid).still_member()
        assert await session(None).still_member()


async def test_a_tool_the_app_calls_needs_a_standing_sign_in(database):
    called: list[str] = []

    async def call(name, _server, tool, _args, headers, _timeout, _expires) -> ToolAnswer:
        called.append(tokens.read(headers[tokens.IDENTITY_HEADER], SECRET)["sid"])  # type: ignore[index]
        return ToolAnswer(result={}, text="{}", is_error=False)

    lab = ExternalServer(
        type="http",
        url="http://lab.test/mcp",
        forward_identity=True,
        ui=ToolUi("Lab", "Lab", None, None, "auto", ("save",)),
    )
    tools = ToolsSettings(servers={"lab": lab}, timeout=1, storage_token_seconds=3600)
    async with Client(database, SECRET, tools=tools) as (api, server):
        server.state.call_tool = call
        sid = await sign_in(api, "alice")
        who = app("alice", sid)
        assert (await api.post("/tools/lab/save", headers=who, json={})).status_code == 200
        await api.delete("/identity/session", headers=who)
        assert (await api.post("/tools/lab/save", headers=who, json={})).status_code == 401
        # The server was told which sign-in, and only while it stood.
        assert called == [sid]
