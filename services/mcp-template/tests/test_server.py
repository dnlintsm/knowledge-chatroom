"""The template's rules, each as a test a server copied from it keeps (docs/integrate/mcp-servers.md)."""

from __future__ import annotations

import asyncio
import base64
import json
import threading
import time
from types import SimpleNamespace

import jwt
import pytest
from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from cryptography.hazmat.primitives.kdf.hkdf import HKDF
from mcp import Client
from mcp.server.mcpserver.exceptions import ToolError

from knowledge_chatroom import callers, identity, memory, storage
from mcp_template import pages, server

# The chatroom's public key for AUTH_SECRET "0123456789abcdef0123456789abcdef", and a
# token its agent signed with it for the server named "lab" (the same values as
# services/lab-tools/tests and tests/unit/identity-token.spec.ts).
PUBLIC_KEY = identity.public_key("Z1iN8KqPV0u2Dk95GsXXFlHQE05RT15l2-1TzD3XDI8")
FOR_LAB = (
    "v2.eyJzdWIiOiJ0ZXN0fGFsaWNlIiwiZW1haWwiOiJhbGljZUBleGFtcGxlLmNvbSIsIm5hbWUiOiJBbGljZSIsImV4cCI6NDEwMjQ0NDgwMCwiYXVkIjoibWNwOmxhYiJ9"
    ".3PaC2ATVNb3697brWOY91ggVm8HHdIqlYHdGdcVL1N_sUN7V51VIjmgr5HzvZMfJU7jD9Qxn4QBYjl1VuGm0DA"
)
SHA = '"2c26b46b68ffc68ff99b453c1d30413413422d706483bfa0f98a5e886266e7ae"'


def ctx(**headers: str) -> SimpleNamespace:
    return SimpleNamespace(headers=headers)


def chatroom_token(aud: str, sub: str = "test|alice", **claims) -> str:
    """A token signed as the chatroom signs them, with the key PUBLIC_KEY belongs to."""
    seed = HKDF(hashes.SHA256(), 32, b"knowledge-chatroom", b"x-knowledge-user v2").derive(
        b"0123456789abcdef0123456789abcdef"
    )

    def b64(data: bytes) -> str:
        return base64.urlsafe_b64encode(data).decode().rstrip("=")

    claims = {"sub": sub, "aud": aud, "exp": 4102444800, **claims}
    body = "v2." + b64(json.dumps(claims).encode())
    signature = Ed25519PrivateKey.from_private_bytes(seed).sign(body.encode())
    return body + "." + b64(signature)


def run(coro):
    return asyncio.run(coro)


@pytest.fixture
def login(monkeypatch):
    """Login on, with this server named "lab" so FOR_LAB is meant for it."""
    monkeypatch.setattr(server, "LOGIN", identity.Login(required=True, key=PUBLIC_KEY))
    monkeypatch.setattr(server, "SERVER_NAME", "lab")


@pytest.fixture
def workspace(monkeypatch):
    """A storage API stand-in: records what each call sends, answers as the test sets."""
    calls: list[tuple[str, dict]] = []
    state = {"text": "a\nb\nc", "etag": SHA, "error": None}

    def read(base_url, path, token, node=None, experiment=None, timeout=30):
        calls.append(("read", {"path": path, "token": token, "node": node}))
        return storage.TextFile(state["text"], state["etag"])

    def write(base_url, path, data, mime, token, **kwargs):
        calls.append(("write", {"path": path, "token": token, "data": data, **kwargs}))
        if state["error"]:
            raise state["error"]
        return bool(kwargs.get("node")) and not kwargs.get("experiment")

    monkeypatch.setattr(server.storage, "read", read)
    monkeypatch.setattr(server.storage, "write", write)
    return SimpleNamespace(calls=calls, state=state)


@pytest.fixture
def access_tokens(monkeypatch):
    """The server takes the login provider's access tokens only. Returns a maker of them."""
    issuer, key = "test", Ed25519PrivateKey.generate()  # "test|alice" is FOR_LAB's user
    jwk = {**jwt.algorithms.OKPAlgorithm.to_jwk(key.public_key(), as_dict=True), "kid": "k1"}
    keys = callers.SigningKeys(issuer, "keys", fetch=lambda url: {"keys": [jwk]})
    tokens = callers.AccessTokens(issuer, "lab-mcp", keys)
    monkeypatch.setattr(server, "ACCEPTS", callers.Accepts(chatroom=False, oidc=tokens))

    def make(sub: str = "alice", aud: str = "lab-mcp") -> str:
        claims = {"iss": issuer, "aud": aud, "sub": sub, "exp": time.time() + 60}
        claims |= {"typ": "Bearer", "sid": "s1", "preferred_username": sub}
        return "Bearer " + jwt.encode(claims, key, algorithm="EdDSA", headers={"kid": "k1"})

    return make


# --- who is calling ----------------------------------------------------------------


def test_every_call_must_prove_its_user(login):
    assert server.whoami(ctx(**{identity.HEADER: FOR_LAB})).sub == "test|alice"
    with pytest.raises(ToolError, match="Unknown caller"):
        server.whoami(ctx())


def test_a_token_signed_for_another_server_is_refused(login, monkeypatch):
    """A server accepts only tokens meant for it, so one server can't replay a user to another."""
    monkeypatch.setattr(server, "SERVER_NAME", "template")
    with pytest.raises(ToolError, match="Unknown caller"):
        server.whoami(ctx(**{identity.HEADER: FOR_LAB}))


def test_workspace_tools_need_the_storage_token_with_login(login, workspace):
    with pytest.raises(ToolError, match="storageAccess"):
        run(server.read_lines("a.md", ctx(**{identity.HEADER: FOR_LAB})))
    assert workspace.calls == []
    token = chatroom_token("storage")
    signed = ctx(**{identity.HEADER: FOR_LAB, storage.STORAGE_HEADER: token})
    run(server.read_lines("a.md", signed))
    assert workspace.calls[0][1]["token"] == token


def test_a_server_for_access_tokens_takes_only_those_made_for_it(login, access_tokens):
    assert server.whoami(ctx(authorization=access_tokens())).sub == "test|alice"
    for headers in (
        {"authorization": access_tokens(aud="other-mcp")},
        {identity.HEADER: FOR_LAB},  # the chatroom's token alone
        {"authorization": access_tokens("bob"), identity.HEADER: FOR_LAB},
    ):
        with pytest.raises(ToolError, match="Unknown caller"):
            server.whoami(ctx(**headers))


def test_an_access_token_does_not_open_a_workspace(login, access_tokens, workspace):
    """Files still need the run's storage token, and it must be the same user's."""
    with pytest.raises(ToolError, match="storageAccess"):
        run(server.read_lines("a.md", ctx(authorization=access_tokens())))
    assert workspace.calls == []
    token = chatroom_token("storage")
    run(
        server.read_lines(
            "a.md", ctx(authorization=access_tokens(), **{storage.STORAGE_HEADER: token})
        )
    )
    assert workspace.calls[0][1]["token"] == token


@pytest.mark.parametrize("proof", ["access token", "chatroom token"])
def test_a_call_with_anothers_token_never_reaches_storage(
    login, access_tokens, workspace, monkeypatch, proof
):
    """A server that takes either kind holds both to one user per call, before any tool acts."""
    either = callers.Accepts(chatroom=True, oidc=server.ACCEPTS.oidc)
    monkeypatch.setattr(server, "ACCEPTS", either)
    proven = (
        {"authorization": access_tokens()}
        if proof == "access token"
        else {identity.HEADER: FOR_LAB}
    )
    for beside in (
        {storage.STORAGE_HEADER: chatroom_token("storage", "test|bob")},
        {storage.STORAGE_HEADER: chatroom_token("storage", exp=1)},
        {
            storage.STORAGE_HEADER: chatroom_token("storage"),
            memory.MEMORY_HEADER: chatroom_token("memory", "test|bob"),
        },
    ):
        for tool in (
            lambda c: server.read_lines("a.md", c),
            lambda c: server.write_text("a.md", "x", c),
        ):
            with pytest.raises(ToolError, match="same user"):
                run(tool(ctx(**proven, **beside)))
    assert workspace.calls == []
    run(
        server.read_lines(
            "a.md", ctx(**proven, **{storage.STORAGE_HEADER: chatroom_token("storage")})
        )
    )
    assert len(workspace.calls) == 1


def test_callers_are_checked_off_the_event_loop(workspace, monkeypatch):
    """The check may wait for the login provider, which must not stop other calls."""
    seen = []
    monkeypatch.setattr(
        server.callers, "require", lambda *args: seen.append(threading.current_thread())
    )
    run(server.read_lines("a.md", ctx()))
    run(server.write_text("a.md", "x", ctx()))
    assert len(seen) == 2 and threading.main_thread() not in seen


# --- reading -----------------------------------------------------------------------


def test_reads_come_in_pages_with_their_version(workspace):
    workspace.state["text"] = "\n".join(f"line {i}" for i in range(10))
    first = run(server.read_lines("a.md", ctx(), limit=4))
    assert (first.lines, first.next_offset, first.total_lines, first.etag) == (
        ["line 0", "line 1", "line 2", "line 3"],
        4,
        10,
        SHA,
    )
    last = run(server.read_lines("a.md", ctx(), offset=8, limit=4))
    assert (last.lines, last.next_offset) == (["line 8", "line 9"], None)


def test_a_page_stays_under_the_character_cap():
    half = "y" * (pages.MAX_CHARS // 2 + 1)
    lines, next_offset, _ = pages.page(f"{half}\n{half}\n{half}", 0, 10)
    assert len(lines) == 1 and next_offset == 1


def test_a_line_too_long_for_a_page_is_refused_not_cut(workspace):
    """A cut line would look whole, and writing the file back would lose the rest of it."""
    workspace.state["text"] = "short\n" + "x" * (pages.MAX_CHARS + 1)
    first = run(server.read_lines("a.md", ctx()))
    assert (first.lines, first.next_offset) == (["short"], 1)
    with pytest.raises(ToolError, match="Line 1 .* too long"):
        run(server.read_lines("a.md", ctx(), offset=1))


@pytest.mark.parametrize("text", ["", "a", "a\n", "a\r\nb\r\n", "a\n\n\nb", "a\x0cb\u2028c\nd"])
def test_the_pages_joined_are_exactly_the_file(text):
    """write_text replaces the whole file, so a read may not lose a line ending or a character."""
    read: list[str] = []
    offset: int | None = 0
    while offset is not None:
        lines, offset, _ = pages.page(text, offset, 1)
        read += lines
    assert "\n".join(read) == text


def test_storage_refusals_reach_claude_as_tool_errors(workspace, monkeypatch):
    def refuse(*args, **kwargs):
        raise storage.WorkspaceError("Couldn't read a.md (404): Not found")

    monkeypatch.setattr(server.storage, "read", refuse)
    with pytest.raises(ToolError, match=r"\(404\): Not found"):
        run(server.read_lines("a.md", ctx()))


# --- writing -----------------------------------------------------------------------


def test_a_write_names_what_it_replaces(workspace):
    run(server.write_text("a.md", "new", ctx(), etag=SHA))
    run(server.write_text("b.md", "new", ctx()))
    (_, replace), (_, create) = workspace.calls
    assert (replace["if_match"], replace["create_only"]) == (SHA, False)
    assert (create["if_match"], create["create_only"]) == (None, True)


@pytest.mark.parametrize("etag", ["", " ", "*", '""', "abc", f"{SHA}, *"])
def test_only_a_version_read_lines_gave_can_be_replaced(workspace, etag):
    """An empty If-Match is no condition and `*` matches any version: both overwrite blindly."""

    async def call():
        async with Client(server.mcp) as client:
            arguments = {"path": "a.md", "text": "new", "etag": etag}
            return await client.call_tool("write_text", arguments)

    assert run(call()).is_error
    assert workspace.calls == []


def test_a_write_over_a_newer_version_saves_nothing_and_says_so(workspace):
    workspace.state["error"] = storage.Conflict("a.md changed or was removed since it was read")
    with pytest.raises(ToolError, match="changed or was removed"):
        run(server.write_text("a.md", "new", ctx(), etag=SHA))


def test_a_write_in_a_knowledge_node_is_a_proposal(workspace):
    saved = run(server.write_text("a.md", "new", ctx(), etag=SHA, node="n1", note="typo"))
    assert saved.proposed is True
    assert workspace.calls[0][1]["node"] == "n1" and workspace.calls[0][1]["note"] == "typo"
    assert run(server.write_text("a.md", "new", ctx(), etag=SHA, experiment="x1")).proposed is False


# --- the contract with Claude and the chat -------------------------------------------


def test_tool_list_is_the_contract():
    tools = {tool.name: tool for tool in asyncio.run(server.mcp.list_tools())}
    assert set(tools) == {"whoami", "read_lines", "write_text"}
    for name in ("whoami", "read_lines"):
        assert tools[name].annotations.read_only_hint is True
    writes = tools["write_text"].annotations
    assert (writes.read_only_hint, writes.destructive_hint) == (False, True)
    assert all(tools[name].annotations.open_world_hint is False for name in tools)
    limit = tools["read_lines"].input_schema["properties"]["limit"]
    assert (limit["minimum"], limit["maximum"]) == (1, pages.MAX_LINES)
    text = tools["write_text"].input_schema["properties"]["text"]
    assert text["maxLength"] == server.MAX_WRITE_CHARS
    assert {"etag", "lines", "next_offset"} <= set(tools["read_lines"].output_schema["properties"])
    assert all(tools[name].description for name in tools)


def test_results_go_out_as_structured_content_and_json_text(workspace):
    """Through the MCP protocol, as the chatroom's agent calls it."""

    async def call():
        async with Client(server.mcp) as client:
            return await client.call_tool("read_lines", {"path": "a.md", "limit": 2})

    result = run(call())
    assert not result.is_error
    assert result.structured_content["lines"] == ["a", "b"]
    assert json.loads(result.content[0].text) == result.structured_content
