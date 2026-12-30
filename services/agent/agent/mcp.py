"""Outside MCP servers and the chat's tool chips.

`api` alone reads MCP_SERVERS: each run gets its servers from GET /plugins/run
(skills.py fetches it), so this agent no longer needs the setting. Each server
comes as {name, plugin, mode, access, label, chip, chipOn, config}:

- config is Claude Code's entry for it (type "http", "sse" or "stdio"), with
  ${VAR} in headers and env left for this agent to fill from its own
  environment, so a secret never travels with the answer.
- access names the tokens it gets (identity, storage, memory): each run sends
  the server the user's identity signed for "mcp:<name>", a storage token and a
  memory token for the chat. This agent holds no AUTH_SECRET, so it trades the
  run's own tokens for them at `api` (POST /identity/mcp-tokens).
- exchange in access: the server takes the login provider's access token
  (`tokenExchange` in MCP_SERVERS) and is never contacted without one. The run
  reaches it through relay.py, and is without it when there is no token: the chat
  gets a `server_unavailable` event with the reason.
- label and chip, for a server in the chat's "+" menu: while its chip is on in
  this chat (knowledge_chatroom.tools, or chipOn: the chat's saved choice), the
  prompt tells Claude to use its tools. mode "manual": only in runs with its
  chip on. A server the user turned off isn't in the answer.

Every tool of a server given is allowed. A bad entry is logged and left out; a
server that is down leaves its tools out of the run.
"""

from __future__ import annotations

import json
import logging
import re
from collections.abc import Callable, Mapping, Sequence
from dataclasses import dataclass, field
from typing import Any, Literal

from ag_ui.core import RunAgentInput

from .place import chatroom_props
from .relay import REASONS, Grant, Outcome, grant_from
from .workspace import SERVER_NAME, STORAGE_HEADER, Storage, WorkspaceError

logger = logging.getLogger("agent")

IDENTITY_HEADER = "X-Knowledge-User"
MEMORY_HEADER = "X-Knowledge-Memory"
Kind = Literal["identity", "storage", "memory"]
# Which header each kind of token goes in.
HEADERS: dict[Kind, str] = {
    "identity": IDENTITY_HEADER,
    "storage": STORAGE_HEADER,
    "memory": MEMORY_HEADER,
}
# The kind that asks for the login provider's access token; it isn't one of the chatroom's own.
EXCHANGE = "exchange"
_NAME = re.compile(r"^[A-Za-z0-9_-]{1,64}$")
_VAR = re.compile(r"\$\{([A-Za-z_][A-Za-z0-9_]*)\}")


@dataclass(frozen=True)
class ToolUi:
    """How a server shows in the chat's "+" menu."""

    label: str
    chip: str


@dataclass(frozen=True)
class McpServer:
    config: dict[str, Any]
    kinds: tuple[Kind, ...] = ()
    ui: ToolUi | None = None
    # auto: in every run; manual: only in runs with its chip on.
    mode: Literal["auto", "manual"] = "auto"
    # Its chip is saved as on for this chat.
    chip_on: bool = False
    # It takes the login provider's token, and is reached only through relay.py.
    exchange: bool = False


@dataclass
class RunServers:
    """One run's outside servers: their SDK configs and the chips on."""

    configs: dict[str, dict[str, Any]] = field(default_factory=dict)
    chips: list[str] = field(default_factory=list)
    prompt: str = ""
    # The servers with `exchange` it can't use, and why.
    without: dict[str, Outcome] = field(default_factory=dict)


def _expand(value: str, env: Mapping[str, str], where: str) -> str:
    def var(match: re.Match[str]) -> str:
        found = env.get(match[1])
        if found is None:
            logger.warning("%s uses ${%s}, which isn't set", where, match[1])
        return found or ""

    return _VAR.sub(var, value)


def _strings(value: Any, env: Mapping[str, str], where: str) -> dict[str, str] | None:
    if value is None:
        return None
    if not isinstance(value, dict) or not all(isinstance(v, str) for v in value.values()):
        raise ValueError(f"{where} must map names to strings")
    return {k: _expand(v, env, f"{where}.{k}") for k, v in value.items()}


def _text(value: Any, most: int, what: str) -> str | None:
    if value is None:
        return None
    if not isinstance(value, str) or not value.strip() or len(value) > most:
        raise ValueError(f"{what} must be a string of at most {most} characters")
    return value.strip()


def _server(name: str, raw: dict[str, Any], env: Mapping[str, str]) -> McpServer:
    if not _NAME.match(name):
        raise ValueError("names may use letters, digits, _ and - only")
    if name == SERVER_NAME:
        raise ValueError("that name is the agent's own tool server")
    given = raw.get("config")
    if not isinstance(given, dict):
        raise ValueError("needs a config")
    access = raw.get("access") or []
    if not isinstance(access, list):
        raise ValueError("access must be a list")
    kinds: tuple[Kind, ...] = tuple(k for k in HEADERS if k in access)
    exchange = EXCHANGE in access
    kind = given.get("type", "http")
    if exchange and (kind != "http" or "identity" in kinds):
        raise ValueError("exchange needs an http server without identity")
    if kind == "stdio":
        command, args = given.get("command"), given.get("args")
        if not isinstance(command, str) or not command:
            raise ValueError("stdio needs a command")
        if args is not None and not (
            isinstance(args, list) and all(isinstance(a, str) for a in args)
        ):
            raise ValueError("args must be a list of strings")
        if kinds or raw.get("label") is not None:
            raise ValueError("tokens and a menu entry need an http or sse server")
        config: dict[str, Any] = {"type": "stdio", "command": command}
        if args:
            config["args"] = args
        if (env_vars := _strings(given.get("env"), env, f"{name}.env")) is not None:
            config["env"] = env_vars
        return McpServer(config)
    if kind not in ("http", "sse"):
        raise ValueError(f"unknown type {json.dumps(kind)}")
    url = given.get("url")
    if not isinstance(url, str) or not re.match(r"^https?://", url):
        raise ValueError("needs an http(s) url")
    headers = _strings(given.get("headers"), env, f"{name}.headers")
    for header in HEADERS.values():
        if headers and any(h.lower() == header.lower() for h in headers):
            raise ValueError(f"{header} is set by the agent (the tokens in access)")
    if exchange and headers and any(h.lower() == "authorization" for h in headers):
        raise ValueError("Authorization carries the exchanged token")
    if exchange and re.match(r"^https?://[^/?#]*@", url):
        # The HTTP client would send them as Authorization, in the token's place.
        raise ValueError("exchange needs a url without a user name or password")
    # alwaysLoad: the run has no tool search, so tools must not be deferred.
    config = {"type": kind, "url": url, "alwaysLoad": True}
    if headers:
        config["headers"] = headers
    label = _text(raw.get("label"), 40, "label")
    # Up to 40: `api` gives the label (at most 40) as the chip when ui.chip is unset.
    ui = ToolUi(label, _text(raw.get("chip"), 40, "chip") or label) if label else None
    mode = raw.get("mode", "auto")
    if mode not in ("auto", "manual"):
        raise ValueError('mode must be "auto" or "manual"')
    chip_on = ui is not None and raw.get("chipOn") is True
    return McpServer(config, kinds, ui, mode, chip_on, exchange)


def servers_from_run(entries: Any, env: Mapping[str, str]) -> dict[str, McpServer]:
    """The servers in GET /plugins/run's answer, ${VAR} filled from `env`; bad entries are logged and left out."""
    servers: dict[str, McpServer] = {}
    for raw in entries if isinstance(entries, list) else []:
        name = raw.get("name") if isinstance(raw, dict) else None
        if not isinstance(name, str):
            logger.error("skipping an MCP server without a name")
            continue
        try:
            servers[name] = _server(name, raw, env)
        except ValueError as err:
            logger.error("skipping MCP server %s: %s", json.dumps(name), err)
    return servers


def chips_from(input_data: RunAgentInput, servers: Mapping[str, McpServer]) -> list[str]:
    """The chips on in this chat, kept to servers in the "+" menu: those the run sends, then those saved for the chat."""
    tools = chatroom_props(input_data).get("tools")
    sent = [t for t in tools if isinstance(t, str)] if isinstance(tools, list) else []
    saved = [name for name, server in servers.items() if server.chip_on]
    return list(dict.fromkeys(t for t in [*sent, *saved] if t in servers and servers[t].ui))


def chip_prompt(
    chips: Sequence[str], servers: Mapping[str, McpServer], without: Mapping[str, Outcome]
) -> str:
    """The prompt's line for each chip on; `without` are the servers the run can't use, and why."""
    lines = []
    for name in chips:
        ui = servers[name].ui
        assert ui is not None
        if name in without:
            lines.append(
                f'- The user turned on "{ui.chip}" ({ui.label}) for this chat, but it can\'t be '
                f"used in this answer: {REASONS[without[name]]}"
            )
            continue
        lines.append(
            f'- The user turned on "{ui.chip}" ({ui.label}) for this chat: answer with the '
            f"mcp__{name}__ tools, and say so if they find nothing."
        )
    return "\n".join(lines)


def servers_in_run(servers: Mapping[str, McpServer], chips: Sequence[str]) -> dict[str, McpServer]:
    """The servers this run connects to: every auto one, and the manual ones with their chip on."""
    return {
        name: server for name, server in servers.items() if server.mode == "auto" or name in chips
    }


async def _ask(
    storage: Storage, memory_token: str | None, wanted: Mapping[str, list[str]]
) -> dict[str, Any]:
    """POST /identity/mcp-tokens for the run's tokens. WorkspaceError when it gives none."""
    headers = {
        k: v for k, v in ((STORAGE_HEADER, storage.token), (MEMORY_HEADER, memory_token)) if v
    }
    data = await storage.json(
        "POST", "/identity/mcp-tokens", json_body={"servers": wanted}, headers=headers
    )
    return data if isinstance(data, dict) else {}


def _part(data: Mapping[str, Any], field: str, name: str) -> dict[str, Any]:
    """data[field][name], when it is there as an object."""
    part = data.get(field)
    found = part.get(name) if isinstance(part, dict) else None
    return found if isinstance(found, dict) else {}


def _headers(server: McpServer, given: Mapping[str, Any]) -> dict[str, str]:
    """The headers for the tokens `api` gave a server."""
    return {HEADERS[kind]: given[kind] for kind in server.kinds if isinstance(given.get(kind), str)}


async def trade_tokens(
    storage: Storage, memory_token: str | None, servers: Mapping[str, McpServer]
) -> dict[str, dict[str, str]]:
    """The chatroom's own tokens for the servers, by header; {} when `api` gives none."""
    wanted: dict[str, list[str]] = {
        name: list(s.kinds) for name, s in servers.items() if s.kinds and not s.exchange
    }
    if not wanted or not (storage.token or memory_token):
        return {}
    try:
        data = await _ask(storage, memory_token, wanted)
    except (WorkspaceError, ValueError) as err:
        logger.warning("couldn't get the MCP servers' tokens; they get no user: %s", err)
        return {}
    return {name: _headers(servers[name], _part(data, "tokens", name)) for name in wanted}


async def exchange_tokens(
    storage: Storage, memory_token: str | None, servers: Mapping[str, McpServer]
) -> dict[str, Grant | Outcome]:
    """
    For each server with `exchange`, the login provider's token with the others it gets, or why
    there is none. Asked for apart from trade_tokens, so a failure here leaves the rest alone.
    """
    wanted = {name: [EXCHANGE, *s.kinds] for name, s in servers.items() if s.exchange}
    if not wanted:
        return {}
    try:
        data = await _ask(storage, memory_token, wanted)
    except WorkspaceError as err:
        # A 401 or a 503 says why for each server. A 401 for a bad token names none.
        logger.warning("no access tokens for %s: %s", ", ".join(wanted), err)
        data = err.body if isinstance(err.body, dict) else {}
        if err.status == 401 and not isinstance(data.get("exchanged"), dict):
            return dict.fromkeys(wanted, Outcome.REAUTH_REQUIRED)
    except ValueError:
        data = {}
    return {
        name: grant_from(
            _part(data, "exchanged", name), _headers(servers[name], _part(data, "tokens", name))
        )
        for name in wanted
    }


def run_servers(
    servers: Mapping[str, McpServer],
    chips: Sequence[str],
    tokens: Mapping[str, Mapping[str, str]],
    grants: Mapping[str, Grant | Outcome],
    relayed: Callable[[str, Grant], dict[str, Any]],
) -> RunServers:
    """
    The configs of the run's servers (servers_in_run), each with its tokens, and the chip prompt.
    A server with `exchange` gets the config `relayed` makes, or is left out without a grant.
    """
    configs: dict[str, dict[str, Any]] = {}
    without: dict[str, Outcome] = {}
    for name, server in servers.items():
        if server.exchange:
            grant = grants.get(name, Outcome.TOKEN_SERVICE_UNAVAILABLE)
            if isinstance(grant, Outcome):
                without[name] = grant
            else:
                configs[name] = relayed(name, grant)
            continue
        config = dict(server.config)
        if added := tokens.get(name):
            config["headers"] = {**config.get("headers", {}), **added}
        configs[name] = config
    prompt = chip_prompt(chips, servers, without)
    return RunServers(configs=configs, chips=list(chips), prompt=prompt, without=without)
