"""Outside MCP servers and tool chips: the servers api-py gives the run, with the user's tokens."""

from __future__ import annotations

import asyncio
import json
import time
from datetime import UTC, datetime
from typing import Any

import httpx
import pytest
from ag_ui.core import RunAgentInput
from fastapi.testclient import TestClient

from agent.app import create_app, make_adapter
from agent.mcp import servers_from_run
from agent.relay import REASONS, Outcome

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


# A server that takes the login provider's access tokens, behind a gateway.
INVENTORY: dict[str, Any] = {
    "name": "inventory",
    "plugin": "deployment:inventory",
    "mode": "auto",
    "access": ["exchange", "storage"],
    "label": "Inventory search",
    "chip": "Inventory",
    "config": {
        "type": "http",
        "url": "https://gateway.example.com/inventory/mcp",
        "headers": {"x-gateway-key": "Bearer ${LAB_TOKEN}"},
    },
}


class AgentServer:
    """api-py's /plugins/run, /memory/agent and /identity/mcp-tokens, and the gateway of INVENTORY."""

    def __init__(self) -> None:
        self.requests: list[httpx.Request] = []
        self.servers = SERVERS
        self.memory_on = True
        self.tokens_status = 200
        # What comes of each exchange; the last one stays. A number is seconds until the token ends.
        self.exchanges: list[str | float] = [300]
        self.gateway: list[httpx.Request] = []

    def exchange(self, wanted: dict[str, list[str]]) -> httpx.Response:
        came = self.exchanges.pop(0) if len(self.exchanges) > 1 else self.exchanges[0]
        if came == "a bare 401":
            return httpx.Response(401, json={"error": "Sign in first"})
        if came == "an older api":
            return httpx.Response(400, json={"error": "Send {servers: ...}"})
        if isinstance(came, str):
            body = {"exchanged": {name: {"outcome": came} for name in wanted}}
            if came in ("PERMISSION_DENIED", "NOT_CONFIGURED"):
                return httpx.Response(200, json={"tokens": {name: {} for name in wanted}, **body})
            status = 503 if came == "TOKEN_SERVICE_UNAVAILABLE" else 401
            return httpx.Response(status, json={"error": "no", **body})
        ends = datetime.fromtimestamp(time.time() + came, UTC).isoformat()
        issued = {"outcome": "ISSUED", "accessToken": "access-token", "expiresAt": ends}
        return httpx.Response(
            200,
            json={
                "tokens": {name: {"storage": f"storage-for-{name}"} for name in wanted},
                "exchanged": dict.fromkeys(wanted, issued),
            },
        )

    def handle(self, request: httpx.Request) -> httpx.Response:
        if request.url.host == "gateway.example.com":
            self.gateway.append(request)
            return httpx.Response(200, json={"jsonrpc": "2.0", "id": 1, "result": {}})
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
            if any("exchange" in kinds for kinds in wanted.values()):
                return self.exchange(wanted)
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
        # The provider's token goes in Authorization, and is the only proof of the user.
        {**INVENTORY, "config": {**INVENTORY["config"], "headers": {"authorization": "x"}}},
        {**INVENTORY, "access": ["exchange", "identity"]},
        {**INVENTORY, "config": {**INVENTORY["config"], "type": "sse"}},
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


# --- Servers that take the login provider's token (tokenExchange), through relay.py


def calling(claude, monkeypatch, after: float = 0.0) -> list[httpx.Response]:
    """Has the run's engine call INVENTORY as it was told to, `after` seconds into the run."""
    answers: list[httpx.Response] = []
    query = claude.query

    async def calls(self, prompt: Any, session_id: str = "default") -> None:
        entry = self.options.mcp_servers["inventory"]
        await asyncio.sleep(after)
        body = {"jsonrpc": "2.0", "id": 1, "method": "tools/call"}
        async with httpx.AsyncClient(trust_env=False) as http:
            answers.append(await http.post(entry["url"], headers=entry["headers"], json=body))
        await query(self, prompt, session_id)

    monkeypatch.setattr(claude, "query", calls)
    return answers


def events(response) -> list[dict[str, Any]]:
    """The run's server_unavailable events."""
    lines = [json.loads(x[6:]) for x in response.text.splitlines() if x.startswith("data: ")]
    assert lines[-1]["type"] == "RUN_FINISHED"
    return [e["value"] for e in lines if e.get("name") == "server_unavailable"]


def test_a_server_with_exchange_is_reached_through_the_relay_for_this_run_only(
    client, claude, agent_server, monkeypatch
):
    agent_server.servers = [INVENTORY, SERVERS[0]]
    answers = calling(claude, monkeypatch)
    response = post(client, run_input(["inventory", "lab"]))
    options = claude.created[0].options
    entry = options.mcp_servers["inventory"]
    # Claude Code never holds the tokens, the gateway's key or its address.
    assert entry["url"].startswith("http://127.0.0.1:")
    for secret in ("access-token", "storage-for", "s3cret", "gateway"):
        assert secret not in json.dumps(entry)
    assert "mcp__inventory" in options.allowed_tools
    assert options.env["NO_PROXY"].endswith("127.0.0.1")
    assert "answer with the mcp__inventory__ tools" in options.system_prompt

    assert [a.status_code for a in answers] == [200]
    (sent,) = agent_server.gateway
    assert str(sent.url) == INVENTORY["config"]["url"]
    assert sent.headers["authorization"] == "Bearer access-token"
    assert sent.headers["x-gateway-key"] == "Bearer s3cret"
    assert sent.headers["x-knowledge-storage"] == "storage-for-inventory"
    # Asked for apart from the others' tokens, so neither can fail the other.
    asked = sorted(list(json.loads(t.content)["servers"].items()) for t in agent_server.trades())
    assert asked == [
        [("inventory", ["exchange", "storage"])],
        [("lab", ["identity", "storage", "memory"])],
    ]
    assert events(response) == []

    # The run is over, and so is its way there.
    after = httpx.post(entry["url"], headers=entry["headers"], json={}, trust_env=False)
    assert after.status_code == 404 and len(agent_server.gateway) == 1


@pytest.mark.parametrize("who", ["me:pw-in-url", "pw-in-url", ":pw-in-url"])
def test_a_url_with_a_password_gets_no_call_in_the_tokens_name(
    client, claude, agent_server, caplog, who
):
    """The HTTP client would send it in the token's place."""
    url = INVENTORY["config"]["url"].replace("//", f"//{who}@")
    config = {**INVENTORY["config"], "url": url}
    agent_server.servers = [{**INVENTORY, "config": config}]
    post(client, run_input(["inventory"]))
    assert "inventory" not in claude.created[0].options.mcp_servers
    assert agent_server.gateway == [] and agent_server.trades() == []
    assert 'skipping MCP server "inventory"' in caplog.text and "pw-in-url" not in caplog.text
    # Without the exchange it is the operator's choice, and an @ further on is no password.
    plain = {**INVENTORY, "access": [], "config": config}
    later = {**INVENTORY, "config": {**config, "url": "https://gateway.example.com/mcp?to=a@b"}}
    assert (
        list(servers_from_run([plain], {})) == list(servers_from_run([later], {})) == ["inventory"]
    )


@pytest.mark.parametrize(
    ("came", "outcome"),
    [
        *((o.value, o) for o in Outcome),
        ("a bare 401", Outcome.REAUTH_REQUIRED),
        ("an older api", Outcome.TOKEN_SERVICE_UNAVAILABLE),
        (-5, Outcome.TOKEN_SERVICE_UNAVAILABLE),
    ],
)
def test_without_the_token_the_run_goes_on_without_that_server_alone(
    client, claude, agent_server, came, outcome
):
    agent_server.servers = [INVENTORY, SERVERS[0]]
    agent_server.exchanges = [came]
    response = post(client, run_input(["inventory", "lab"]))
    options = claude.created[0].options
    assert "inventory" not in options.mcp_servers
    assert "mcp__inventory" not in options.allowed_tools
    assert agent_server.gateway == []
    assert options.mcp_servers["lab"]["headers"]["X-Knowledge-User"] == "identity-for-lab"
    # The chat learns why, and so does Claude, as the user asked for this server.
    value = {"server": "inventory", "label": "Inventory search", "outcome": outcome.value}
    assert events(response) == [value]
    assert "mcp__inventory__" not in options.system_prompt
    assert f"can't be used in this answer: {REASONS[outcome]}" in options.system_prompt


def test_a_token_that_cant_be_renewed_is_told_to_the_chat(
    client, claude, agent_server, monkeypatch
):
    agent_server.servers = [INVENTORY]
    agent_server.exchanges = [0.2, "REAUTH_REQUIRED"]
    answers = calling(claude, monkeypatch, after=0.15)
    response = post(client, run_input([]))
    assert REASONS[Outcome.REAUTH_REQUIRED] in answers[0].json()["error"]["message"]
    assert agent_server.gateway == [] and len(agent_server.trades()) == 2
    assert [e["outcome"] for e in events(response)] == ["REAUTH_REQUIRED"]


def test_a_server_with_exchange_that_is_off_or_unchipped_gets_no_token(client, agent_server):
    agent_server.servers = [{**INVENTORY, "mode": "manual"}]
    post(client, run_input([]))
    assert agent_server.trades() == []


@pytest.mark.parametrize("ends", ["a failed start", "a stop"])
def test_a_run_that_ends_early_leaves_no_way_to_the_server(claude, agent_server, tmp_path, ends):
    agent_server.servers = [INVENTORY]
    claude.script(claude.start_failure() if ends == "a failed start" else claude.stalled())
    env = {"AUTH_MODE": "local", "AGENT_PY_WORKDIR": str(tmp_path)}

    async def check() -> None:
        adapter = make_adapter(env, transport=httpx.MockTransport(agent_server.handle))
        run = adapter.run(RunAgentInput.model_validate(run_input([])), storage_token="tok")
        reading = asyncio.create_task(_read(run))
        if ends == "a stop":
            await claude.until_stalled()
            assert adapter._relay and len(adapter._relay._routes) == 1
            reading.cancel()
        await asyncio.wait({reading})
        await adapter.shutdown()
        assert "inventory" in claude.created[0].options.mcp_servers
        (route,) = adapter._runs["t1"].routes
        assert route.closed

    asyncio.run(check())


async def _read(run: Any) -> None:
    async for _event in run:
        pass
