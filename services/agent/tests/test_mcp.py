"""Outside MCP servers and tool chips: the servers api-py gives the run, with the user's tokens."""

from __future__ import annotations

import json
import time
from typing import Any

import httpx
import pytest
from fastapi.testclient import TestClient

from agent.app import create_app, make_adapter
from agent.mcp import servers_from_run

# GET /plugins/run's servers, as api-py answers for this deployment's MCP_SERVERS.
SERVERS: list[dict[str, Any]] = [
    {
        "name": "lab",
        "plugin": "deployment:lab",
        "mode": "manual",
        "access": ["identity", "storage", "memory"],
        "label": "Lab tools",
        "chip": "Lab",
        "config": {
            "type": "http",
            "url": "http://lab:9000/mcp",
            "headers": {"Authorization": "Bearer ${LAB_TOKEN}"},
        },
    },
    {
        "name": "papers",
        "plugin": "builtin:papers",
        "mode": "auto",
        "access": [],
        "label": "Search papers",
        "chip": "Papers",
        "config": {"type": "http", "url": "http://papers:9100/mcp"},
    },
    {
        "name": "local",
        "plugin": "deployment:local",
        "mode": "auto",
        "access": [],
        "label": None,
        "chip": None,
        "config": {"type": "stdio", "command": "python", "args": ["tools.py"]},
    },
]


class AgentServer:
    """api-py's /plugins/run, /memory/agent and /identity/mcp-tokens."""

    def __init__(self) -> None:
        self.requests: list[httpx.Request] = []
        self.servers = SERVERS
        self.memory_on = True
        self.tokens_status = 200

    def handle(self, request: httpx.Request) -> httpx.Response:
        self.requests.append(request)
        path = request.url.path
        if path == "/plugins/run":
            return httpx.Response(200, json={"skills": [], "servers": self.servers})
        if path == "/memory/agent":
            if not self.memory_on:
                return httpx.Response(
                    403, json={"error": "Memory is off in this chat (incognito, or turned off)"}
                )
            return httpx.Response(200, json={"prompt": "- Memory: ...", "tools": []})
        if path == "/identity/mcp-tokens":
            if self.tokens_status != 200:
                return httpx.Response(self.tokens_status, json={"error": "nope"})
            wanted = json.loads(request.content)["servers"]
            memory = request.headers.get("x-knowledge-memory")
            return httpx.Response(
                200,
                json={
                    "tokens": {
                        name: {k: f"{k}-for-{name}" for k in kinds if k != "memory" or memory}
                        for name, kinds in wanted.items()
                    }
                },
            )
        return httpx.Response(500, json={"error": f"unexpected {request.method} {path}"})

    def trades(self) -> list[httpx.Request]:
        return [r for r in self.requests if r.url.path == "/identity/mcp-tokens"]


@pytest.fixture
def agent_server() -> AgentServer:
    return AgentServer()


@pytest.fixture
def client(claude, agent_server, tmp_path):
    env = {
        "AUTH_MODE": "local",
        "AGENT_PY_WORKDIR": str(tmp_path),
        "LAB_TOKEN": "s3cret",
    }
    adapter = make_adapter(env, transport=httpx.MockTransport(agent_server.handle))
    with TestClient(create_app(env=env, adapter=adapter)) as c:
        yield c


def run_input(chips: list[str], thread: str = "t1") -> dict[str, Any]:
    return {
        "threadId": thread,
        "runId": f"r-{time.monotonic_ns()}",
        "state": {},
        "messages": [{"id": "m1", "role": "user", "content": "find papers"}],
        "tools": [],
        "context": [],
        "forwardedProps": {
            "knowledge_chatroom": {
                "version": 2,
                "user": {"id": "local"},
                "storage": "server",
                "tools": chips,
            }
        },
    }


def post(client, body, headers: dict[str, str] | None = None):
    response = client.post(
        "/agent/report",
        json=body,
        headers={
            "X-Knowledge-Storage": "storage-tok",
            "X-Knowledge-Memory": "memory-tok",
            **(headers or {}),
        },
    )
    assert response.status_code == 200, response.text
    return response


def test_reads_the_servers_api_gives_with_this_servers_variables(caplog):
    bad = [
        {"name": "copilotkit", "config": {"url": "http://x/mcp"}},
        {"name": "bad name", "config": {"url": "http://x/mcp"}},
        {"name": "sneaky", "config": {"url": "http://x/mcp", "headers": {"x-knowledge-user": "f"}}},
        {"name": "ftp", "config": {"url": "ftp://x"}},
        {"name": "noisy", "access": ["identity"], "config": {"type": "stdio", "command": "x"}},
        {"name": "nameless-config"},
        {"config": {"url": "http://x/mcp"}},
        "not an object",
    ]
    servers = servers_from_run([*SERVERS, *bad], {"LAB_TOKEN": "s3cret"})
    assert sorted(servers) == ["lab", "local", "papers"]
    assert servers["lab"].config == {
        "type": "http",
        "url": "http://lab:9000/mcp",
        "alwaysLoad": True,
        "headers": {"Authorization": "Bearer s3cret"},
    }
    assert servers["lab"].kinds == ("identity", "storage", "memory")
    assert servers["lab"].mode == "manual" and servers["papers"].mode == "auto"
    assert servers["papers"].ui and servers["papers"].ui.chip == "Papers"
    assert servers["local"].config == {"type": "stdio", "command": "python", "args": ["tools.py"]}
    assert servers["local"].ui is None
    assert servers_from_run(None, {}) == {}


def test_a_long_label_without_a_chip_keeps_its_server():
    # api gives a 25-40 character label as the chip when ui.chip is unset.
    label = "Search the lab's internal paper archive"
    entry = {**SERVERS[1], "name": "archive", "label": label, "chip": label}
    servers = servers_from_run([entry], {})
    assert servers["archive"].ui and servers["archive"].ui.chip == label


def test_mcp_servers_on_this_server_is_not_read(claude, agent_server, tmp_path):
    agent_server.servers = []
    env = {
        "AUTH_MODE": "local",
        "AGENT_PY_WORKDIR": str(tmp_path),
        "MCP_SERVERS": json.dumps({"mcpServers": {"old": {"url": "http://old/mcp"}}}),
    }
    adapter = make_adapter(env, transport=httpx.MockTransport(agent_server.handle))
    with TestClient(create_app(env=env, adapter=adapter)) as c:
        post(c, run_input([]))
    assert "old" not in claude.created[0].options.mcp_servers


def test_without_the_api_server_the_run_has_no_outside_servers(claude, agent_server, tmp_path):
    def down(request: httpx.Request) -> httpx.Response:
        if request.url.path == "/plugins/run":
            return httpx.Response(503, json={"error": "Storage is not ready"})
        return agent_server.handle(request)

    env = {"AUTH_MODE": "local", "AGENT_PY_WORKDIR": str(tmp_path)}
    adapter = make_adapter(env, transport=httpx.MockTransport(down))
    with TestClient(create_app(env=env, adapter=adapter)) as c:
        post(c, run_input(["lab"]))
    options = claude.created[0].options
    assert not {"lab", "papers", "local"} & set(options.mcp_servers)
    assert not agent_server.trades()


def test_a_run_gets_the_servers_with_the_users_tokens_and_its_chips(client, claude, agent_server):
    post(client, run_input(["lab", "nope"]))
    options = claude.created[0].options
    assert options.mcp_servers["lab"]["headers"] == {
        "Authorization": "Bearer s3cret",
        "X-Knowledge-User": "identity-for-lab",
        "X-Knowledge-Storage": "storage-for-lab",
        "X-Knowledge-Memory": "memory-for-lab",
    }
    assert "headers" not in options.mcp_servers["papers"]
    for name in ("lab", "papers", "local"):
        assert f"mcp__{name}" in options.allowed_tools
    assert (
        '- The user turned on "Lab" (Lab tools) for this chat: answer with the mcp__lab__ tools'
        in options.system_prompt
    )
    assert "Papers" not in options.system_prompt  # its chip is off
    (trade,) = agent_server.trades()
    assert json.loads(trade.content) == {"servers": {"lab": ["identity", "storage", "memory"]}}
    assert (
        trade.headers["x-knowledge-storage"] == "storage-tok"
        and trade.headers["x-knowledge-memory"] == "memory-tok"
    )


def test_a_manual_server_is_left_out_without_its_chip(client, claude):
    post(client, run_input([]))
    options = claude.created[0].options
    assert "lab" not in options.mcp_servers and "mcp__lab" not in options.allowed_tools
    assert "papers" in options.mcp_servers


def test_no_tokens_are_made_for_a_manual_server_without_its_chip(client, claude, agent_server):
    """A token for a server the run never calls is authority nobody asked for."""
    agent_server.servers = [SERVERS[0], {**SERVERS[1], "access": ["identity"]}]
    post(client, run_input([]))
    (trade,) = agent_server.trades()
    assert json.loads(trade.content) == {"servers": {"papers": ["identity"]}}
    headers = claude.created[0].options.mcp_servers["papers"]["headers"]
    assert headers == {"X-Knowledge-User": "identity-for-papers"}


def test_a_run_whose_servers_need_no_tokens_asks_for_none(client, agent_server):
    post(client, run_input([]))
    assert agent_server.trades() == []


def test_a_chip_saved_for_the_chat_is_on_without_the_browser_sending_it(
    client, claude, agent_server
):
    # api answers a chat's saved Auto as the server's mode with chipOn.
    agent_server.servers = [
        {**SERVERS[0], "mode": "auto", "chipOn": True},
        {**SERVERS[1], "chipOn": "yes"},  # only true turns it on
        {**SERVERS[2], "chipOn": True},  # not in the "+" menu: no chip
    ]
    post(client, run_input([]))
    options = claude.created[0].options
    assert "lab" in options.mcp_servers
    assert '- The user turned on "Lab" (Lab tools) for this chat' in options.system_prompt
    assert "Papers" not in options.system_prompt and "local" not in options.system_prompt


def test_without_memory_in_the_chat_no_memory_token_is_asked_for(client, claude, agent_server):
    agent_server.memory_on = False
    post(client, run_input(["lab"]))
    assert "x-knowledge-memory" not in agent_server.trades()[0].headers
    assert "X-Knowledge-Memory" not in claude.created[0].options.mcp_servers["lab"]["headers"]


def test_when_the_trade_fails_the_servers_get_no_user(client, claude, agent_server):
    agent_server.tokens_status = 401
    post(client, run_input(["lab"]))
    assert claude.created[0].options.mcp_servers["lab"]["headers"] == {
        "Authorization": "Bearer s3cret"
    }
