"""Plugins: skills and MCP servers grouped into the one thing people switch on.

A plugin is a folder in either the Agent Plugins 1.0 layout or Claude Code's
plugin layout:

    plugin.json                  (Agent Plugins 1.0) or
    .claude-plugin/plugin.json   (Claude Code)
    skills/<name>/SKILL.md       its skills (skill_catalog.py reads them)
    mcp.json / .mcp.json         its optional remote MCP servers

`chatroom.servers` (or `extensions.chatroom.servers` /
`extensions["io.knowledge-chatroom"].servers` in Agent Plugins 1.0 `plugin.json`)
names the MCP servers the plugin's skills use, as {"<server>": {}}. A built-in
plugin names the deployment's own servers (MCP_SERVERS, tools.py) and never
defines one. A hub plugin may also bring its own remote servers in `mcp.json`
or `.mcp.json` ({"mcpServers": {"<name>": {type: streamable-http | http | sse,
url, headers?}}}), asking for the user's tokens in `servers` as
{"<name>": {"access": ["identity" | "storage" | "memory"]}}. Those are held:
none is in a run, or gets a token, until a hub admin approves that server of
that plugin at that exact URL and grants the access it gets (hub_server_approvals,
skills.py). A server that runs a command, or uses ${VAR} (the agent's
environment), only comes from the deployment. A workspace plugin's `mcp.json` /
`.mcp.json` is kept so it can be published, and is never run. The built-in
plugins ship in services/api/plugins/ (BUILTIN_PLUGINS_DIR). A folder of skill
folders in the layout from before plugins (BUILTIN_SKILLS_DIR) still loads: each
of its skills is a built-in plugin of its own, and replaces a plugin skill of
the same name.

GET /plugins lists what a user has, grouped:

- built-in plugins, with their skills (a hub or workspace skill of the same name
  hides a built-in one, as before) and the servers they name; a server
  MCP_SERVERS doesn't have is listed as not configured;
- each installed hub plugin, with its skills (a hub entry published as one
  skill is a one-skill plugin) and its own servers, approved or awaiting approval;
- the workspace's skills/ folder, as one plugin named "skills";
- each server in MCP_SERVERS that no built-in plugin names, as a one-server plugin.

Each plugin has the same Auto / Manual / Off as a skill, for everyone, per user
and per chat (plugin_settings, skills.py); the most specific applies. Its
servers follow it, else their `ui.mode`: Off leaves a server out of runs and the
"+" menu, and a chat's Auto is its chip being on there. Its skills follow it at
each level where the skill has no choice of its own (skill_catalog.with_plugin).
GET /plugins/run gives a chat run its skills and these servers (run_servers), so
the agent needs no MCP_SERVERS of its own. A hub plugin's approved servers have
no "+" menu entry: they are in a chat's runs while the plugin is Auto for the
user, everyone or that chat, and new installs start Manual.
"""

from __future__ import annotations

import json
import logging
import os
import re
from collections.abc import Iterable, Mapping
from dataclasses import dataclass, replace
from pathlib import Path
from typing import TYPE_CHECKING, Any

from .collation import collation_key
from .skill_catalog import (
    Skill,
    SkillFile,
    _read_tree,
    code_unit_key,
    decode_text,
    folder_skills,
    is_skill_name,
    plugin_id,
    skill_from_files,
    with_front_matter,
)

if TYPE_CHECKING:
    from .tools import ExternalServer

logger = logging.getLogger("api")

MANIFEST = Path(".claude-plugin") / "plugin.json"
AGENT_PLUGIN_MANIFEST = "plugin.json"
MANIFEST_PATHS = (AGENT_PLUGIN_MANIFEST, MANIFEST.as_posix())
AGENT_PLUGIN_SCHEMA = "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json"
AGENT_PLUGIN_MCP_SCHEMA = "https://agent-plugins.org/schemas/1.0.0/mcp.schema.json"
_CHATROOM_EXTENSIONS = ("io.knowledge-chatroom", "chatroom")
# Plugin names follow skill names: lowercase letters, digits and dashes.
_SERVER_NAME = re.compile(r"[A-Za-z0-9_-]{1,64}")
_MAX_DESCRIPTION = 500
_MAX_VERSION = 64
# The workspace's skills/ folder is the plugin of this name, so no plugins/ folder may take it.
WORKSPACE_SKILLS = "skills"
_WORKSPACE_PLUGIN_FILE = re.compile(r"\Aplugins/([^/]+)/([\s\S]+)\Z")
_PLUGIN_SKILL_FILE = re.compile(r"\Askills/([^/]+)/([\s\S]+)\Z")
_COMMAND_FILE = re.compile(r"\Acommands/([\s\S]+)\.md\Z", re.IGNORECASE)
# What a plugin may bring that this app never runs: hooks and LSP servers.
# Its MCP servers are read from mcp.json or .mcp.json only.
_REFUSED_FILE = re.compile(r"\A(hooks/|hooks\.json\Z|\.lsp\.json\Z)")
_REFUSED_KEYS = ("hooks", "mcpServers", "lspServers")
MCP_FILE = ".mcp.json"
AGENT_PLUGIN_MCP_FILE = "mcp.json"
MCP_FILES = (AGENT_PLUGIN_MCP_FILE, MCP_FILE)
# The tokens a server may be given (mcp_tokens.KINDS).
ACCESS_KINDS = ("identity", "storage", "memory")
_MAX_SERVERS = 8
_MAX_URL = 2048
_MAX_HEADERS = 16
_URL = re.compile(r"\Ahttps?://[^\s]+\Z")
# Names the agent's own tool server uses, and headers it sets itself (the tokens).
_RESERVED_SERVERS = {"copilotkit"}
_AGENT_HEADERS = {"x-knowledge-user", "x-knowledge-storage", "x-knowledge-memory"}
# Listing order: what ships with the app, then the deployment's, then the workspace's.
_SOURCE_ORDER = {"builtin": 0, "deployment": 1, "hub": 2, "workspace": 3}


def find_manifest_path(paths: Iterable[str]) -> str | None:
    """The manifest path present in `paths`: root plugin.json first, else .claude-plugin/plugin.json."""
    present = set(paths)
    for candidate in MANIFEST_PATHS:
        if candidate in present:
            return candidate
    return None


def find_manifest_file(files: Iterable[SkillFile]) -> SkillFile | None:
    """The manifest file in `files`: root plugin.json first, else .claude-plugin/plugin.json."""
    by_path = {f.path: f for f in files}
    for candidate in MANIFEST_PATHS:
        if candidate in by_path:
            return by_path[candidate]
    return None


def manifest_format_of(manifest_path: str | None) -> str:
    """Identifies the plugin manifest layout: agent-plugins, claude-code, or none."""
    if manifest_path == AGENT_PLUGIN_MANIFEST:
        return "agent-plugins"
    if manifest_path == MANIFEST.as_posix():
        return "claude-code"
    return "none"


def folder_files(directory: Path) -> list[SkillFile]:
    """All regular files in a plugin folder up to MAX_SKILL_FILE_BYTES, symlinks omitted."""
    try:
        return _read_tree(directory)
    except OSError:
        return []


@dataclass(frozen=True)
class DeclaredServer:
    """An MCP server a plugin brings in mcp.json or .mcp.json: remote, with literal headers."""

    name: str
    type: str  # http | sse (Agent Plugins 1.0 streamable-http normalizes to http)
    url: str
    headers: tuple[tuple[str, str], ...] = ()
    # The tokens the plugin asks for it (chatroom.servers.<name>.access).
    access: tuple[str, ...] = ()
    # What a hub admin granted it at this URL; None: not approved.
    granted: tuple[str, ...] | None = None

    @property
    def config(self) -> dict[str, Any]:
        """Its Claude Code entry, as GET /plugins/run gives it."""
        config: dict[str, Any] = {"type": self.type, "url": self.url}
        if self.headers:
            config["headers"] = dict(self.headers)
        return config

    def record(self) -> dict[str, Any]:
        """As a hub version's manifest keeps it (the hub lists and approves these)."""
        return {"name": self.name, "type": self.type, "url": self.url, "access": list(self.access)}


@dataclass(frozen=True)
class PluginManifest:
    name: str
    description: str
    version: str | None
    # MCP servers (MCP_SERVERS names) its skills use.
    servers: tuple[str, ...]
    # A workspace plugin's folder under plugins/.
    folder: str | None = None
    # The tokens it asks for each server: chatroom.servers.<name>.access.
    access: tuple[tuple[str, tuple[str, ...]], ...] = ()
    # The servers its mcp.json or .mcp.json brings (hub and workspace plugins).
    declared: tuple[DeclaredServer, ...] = ()
    # An installed hub plugin's pinned version.
    hub_version: int | None = None
    # The manifest path read ("plugin.json" or ".claude-plugin/plugin.json").
    manifest_path: str | None = None


def parse_manifest(raw: Any, folder: str, *, manifest_path: str | None = None) -> PluginManifest:
    """plugin.json as this app reads it (Agent Plugins 1.0 or Claude Code); ValueError says what is wrong."""
    if not isinstance(raw, dict):
        raise ValueError("plugin.json must be an object")
    schema = raw.get("$schema")
    if (
        manifest_path == AGENT_PLUGIN_MANIFEST
        and schema is not None
        and (not isinstance(schema, str) or schema != AGENT_PLUGIN_SCHEMA)
    ):
        raise ValueError(f"$schema must be {AGENT_PLUGIN_SCHEMA}")
    name = raw.get("name", folder)
    if not is_skill_name(name):
        raise ValueError("name must be lowercase letters, digits and dashes, at most 64")
    description = raw.get("description", "")
    if not isinstance(description, str) or len(description) > _MAX_DESCRIPTION:
        raise ValueError(f"description must be a string of at most {_MAX_DESCRIPTION} characters")
    version = raw.get("version")
    if version is not None and (not isinstance(version, str) or len(version) > _MAX_VERSION):
        raise ValueError(f"version must be a string of at most {_MAX_VERSION} characters")
    extra: Any = {}
    if "chatroom" in raw:
        extra = raw["chatroom"]
        if not isinstance(extra, dict):
            raise ValueError("chatroom must be an object")
    elif isinstance(extensions := raw.get("extensions"), dict):
        for namespace in _CHATROOM_EXTENSIONS:
            if namespace in extensions:
                extra = extensions[namespace]
                if not isinstance(extra, dict):
                    raise ValueError(f"extensions.{namespace} must be an object")
                break
    servers = extra.get("servers", {})
    if not isinstance(servers, dict) or not all(
        isinstance(k, str) and _SERVER_NAME.fullmatch(k) and _access(v) is not None
        for k, v in servers.items()
    ):
        raise ValueError(
            'chatroom.servers must name servers, as {"<name>": {}} or '
            '{"<name>": {"access": ["identity" | "storage" | "memory"]}}'
        )
    access = tuple((k, a) for k, v in servers.items() if (a := _access(v)))
    return PluginManifest(
        name=name,
        description=description.strip(),
        version=version,
        servers=tuple(servers),
        access=access,
        manifest_path=manifest_path,
    )


def _access(value: Any) -> tuple[str, ...] | None:
    """chatroom.servers.<name>: {} or {"access": [kinds]}, as the kinds asked for; None when it isn't."""
    if not isinstance(value, dict) or set(value) - {"access"}:
        return None
    kinds = value.get("access", [])
    if not isinstance(kinds, list) or not all(k in ACCESS_KINDS for k in kinds):
        return None
    return tuple(k for k in ACCESS_KINDS if k in kinds)


def _pick_mcp_file(
    files: Iterable[SkillFile], manifest: PluginManifest
) -> tuple[str, bytes] | None:
    """Chooses mcp.json or .mcp.json according to the plugin's manifest layout, with fallback."""
    by_path = {f.path: f.data for f in files}
    order = (
        (MCP_FILE, AGENT_PLUGIN_MCP_FILE)
        if manifest.manifest_path == MANIFEST.as_posix()
        else (AGENT_PLUGIN_MCP_FILE, MCP_FILE)
    )
    for candidate in order:
        if candidate in by_path:
            return candidate, by_path[candidate]
    return None


def declared_servers(
    files: Iterable[SkillFile], manifest: PluginManifest
) -> tuple[DeclaredServer, ...]:
    """The MCP servers a plugin's mcp.json or .mcp.json brings, with the access its plugin.json asks for each.

    Only remote servers (streamable-http, http or sse) with a literal URL and headers:
    a command, or ${VAR} (filled from the agent's environment), only comes from the deployment.
    ValueError says what is wrong.
    """
    picked = _pick_mcp_file(files, manifest)
    if picked is None:
        if asked := [name for name, _ in manifest.access]:
            expected = (
                AGENT_PLUGIN_MCP_FILE
                if manifest.manifest_path == AGENT_PLUGIN_MANIFEST
                else MCP_FILE
            )
            raise ValueError(
                f"chatroom.servers asks for tokens for {', '.join(asked)}, which {expected} doesn't declare"
            )
        return ()
    mcp_path, raw = picked
    is_agent_mcp = mcp_path == AGENT_PLUGIN_MCP_FILE
    try:
        data = json.loads(decode_text(raw))
    except ValueError as err:
        raise ValueError(f"{mcp_path} isn't valid JSON") from err
    servers = data.get("mcpServers") if isinstance(data, dict) else None
    allowed_top = {"mcpServers", "$schema"} if is_agent_mcp else {"mcpServers"}
    if not isinstance(servers, dict) or set(data) - allowed_top:
        raise ValueError(f'{mcp_path} must be {{"mcpServers": {{"<name>": {{...}}}}}}')
    if is_agent_mcp and "$schema" in data:
        schema = data["$schema"]
        if not isinstance(schema, str) or schema != AGENT_PLUGIN_MCP_SCHEMA:
            raise ValueError(f"{mcp_path}: $schema must be {AGENT_PLUGIN_MCP_SCHEMA}")
    if len(servers) > _MAX_SERVERS:
        raise ValueError(f"{mcp_path} may declare at most {_MAX_SERVERS} servers")
    asked = dict(manifest.access)
    if unknown := sorted(set(asked) - set(servers)):
        raise ValueError(
            f"chatroom.servers asks for tokens for {', '.join(unknown)}, which {mcp_path} doesn't declare"
        )
    declared = []
    for name, entry in servers.items():
        declared.append(_declared(name, entry, asked.get(name, ()), mcp_path=mcp_path))
    return tuple(declared)


def _declared(
    name: str, entry: Any, access: tuple[str, ...], *, mcp_path: str = MCP_FILE
) -> DeclaredServer:
    where = f"{mcp_path}: {name}"
    is_agent_mcp = mcp_path == AGENT_PLUGIN_MCP_FILE
    if not _SERVER_NAME.fullmatch(name) or name in _RESERVED_SERVERS:
        raise ValueError(f"{where}: name it with letters, digits, _ and - (not copilotkit)")
    if not isinstance(entry, dict):
        raise ValueError(f"{where} must be an object")
    if "command" in entry or entry.get("type") == "stdio":
        raise ValueError(
            f"{where}: a plugin's server must be remote "
            f"(type {'streamable-http or sse' if is_agent_mcp else 'http or sse'}): "
            "only the deployment runs commands"
        )
    if extra := sorted(set(entry) - {"type", "url", "headers"}):
        raise ValueError(
            f"{where}: this app reads only type, url and headers, not {', '.join(extra)}"
        )
    kind = entry.get("type")
    if is_agent_mcp:
        if kind not in ("streamable-http", "http", "sse"):
            raise ValueError(f'{where}: type must be "streamable-http", "http" or "sse"')
        normalized_kind = "http" if kind == "streamable-http" else kind
    else:
        if kind not in ("http", "sse"):
            raise ValueError(f'{where}: type must be "http" or "sse"')
        normalized_kind = kind
    url = entry.get("url")
    if not isinstance(url, str) or len(url) > _MAX_URL or not _URL.match(url):
        raise ValueError(f"{where}: url must be an http(s) URL of at most {_MAX_URL} characters")
    headers = entry.get("headers", {})
    if (
        not isinstance(headers, dict)
        or len(headers) > _MAX_HEADERS
        or not all(isinstance(k, str) and isinstance(v, str) for k, v in headers.items())
    ):
        raise ValueError(f"{where}: headers must map at most {_MAX_HEADERS} names to strings")
    if len({k.lower() for k in headers}) != len(headers):
        raise ValueError(f"{where}: duplicate header names (headers are case-insensitive)")
    if any(k.lower() in _AGENT_HEADERS for k in headers):
        raise ValueError(f"{where}: the X-Knowledge-* headers carry the tokens granted to it")
    if "${" in url or any("${" in k or "${" in v for k, v in headers.items()):
        raise ValueError(
            f"{where}: ${{VAR}} reads the agent's environment, so only the deployment's servers use it"
        )
    return DeclaredServer(name, normalized_kind, url, tuple(headers.items()), access)


def readable_servers(
    files: Iterable[SkillFile], manifest: PluginManifest
) -> tuple[DeclaredServer, ...]:
    """declared_servers, or none when mcp.json/.mcp.json can't be used (it was checked when published or imported)."""
    try:
        return declared_servers(files, manifest)
    except ValueError:
        return ()


def builtin_plugins(
    directory: Path, legacy: Path | None = None
) -> tuple[list[PluginManifest], list[Skill]]:
    """The plugins in `directory` and their skills; a folder without a usable plugin.json is left out.

    Two plugins with a skill of the same name: the first (by folder) keeps it.
    `legacy` is a folder of skill folders (BUILTIN_SKILLS_DIR, the layout before
    plugins): each of its skills is a plugin of its own name (or joins the
    plugin of that name), and replaces a plugin's skill of the same name, as
    the operator's own copy.
    """
    plugins, skills = _plugin_folders(directory)
    if legacy is None:
        return plugins, skills
    for skill in folder_skills(legacy, "builtin"):
        skills = [s for s in skills if s.name != skill.name]
        skills.append(replace(skill, plugin=skill.name))
        if not any(p.name == skill.name for p in plugins):
            plugins.append(
                PluginManifest(
                    name=skill.name, description=skill.description, version=None, servers=()
                )
            )
    return plugins, skills


def workspace_plugins(
    files: Iterable[tuple[str, bytes]], taken: Iterable[str] = ()
) -> tuple[list[PluginManifest], list[Skill]]:
    """The workspace's plugins/<folder>/ folders (Agent Plugins 1.0 or Claude Code layout) and their skills.

    Each needs a usable plugin.json or .claude-plugin/plugin.json; its skills are
    skills/<name>/ inside it. A folder without one, a second plugin with a name
    already used, and one named "skills" (the workspace's skills/ folder) are left
    out, as is a skill whose name `taken` (the workspace's skills/) or an earlier
    plugin already has. A workspace plugin's servers never run: chatroom.servers
    is not read, and its mcp.json / .mcp.json servers are listed (declared) only,
    to be approved once published to the hub.
    """
    folders: dict[str, dict[str, bytes]] = {}
    for path, data in files:
        found = _WORKSPACE_PLUGIN_FILE.match(path)
        if found:
            folders.setdefault(found.group(1), {})[found.group(2)] = data
    names = set(taken)
    plugins: list[PluginManifest] = []
    skills: list[Skill] = []
    for folder in sorted(folders, key=collation_key):
        own = folders[folder]
        manifest_path = find_manifest_path(own)
        if manifest_path is None:
            continue
        raw = own[manifest_path]
        try:
            manifest = parse_manifest(
                json.loads(decode_text(raw)), folder, manifest_path=manifest_path
            )
        except ValueError:
            continue
        if manifest.name == WORKSPACE_SKILLS or any(p.name == manifest.name for p in plugins):
            continue
        files_here = [SkillFile(rel, data) for rel, data in own.items()]
        declared = readable_servers(files_here, manifest)
        plugins.append(replace(manifest, servers=(), folder=folder, declared=declared))
        for skill in plugin_skills(manifest.name, files_here, "workspace", f"plugins/{folder}/"):
            if skill.name not in names:
                names.add(skill.name)
                skills.append(skill)
    return plugins, skills


def hub_manifest(
    name: str,
    files: Iterable[SkillFile],
    approvals: Mapping[tuple[str, str], tuple[str, ...]] | None = None,
) -> PluginManifest:
    """A hub plugin version's plugin.json, named for its hub entry, with the servers its mcp.json/.mcp.json brings.

    `approvals` are what hub admins granted, by (server, URL): a server without
    one is held. It names no deployment servers (chatroom.servers is not read).
    """
    files = list(files)
    manifest_file = find_manifest_file(files)
    raw = manifest_file.data if manifest_file is not None else b"{}"
    manifest_path = manifest_file.path if manifest_file is not None else None
    try:
        manifest = parse_manifest(json.loads(decode_text(raw)), name, manifest_path=manifest_path)
    except ValueError:
        manifest = PluginManifest(
            name=name, description="", version=None, servers=(), manifest_path=manifest_path
        )
    declared = tuple(
        replace(d, granted=(approvals or {}).get((d.name, d.url)))
        for d in readable_servers(files, manifest)
    )
    return replace(manifest, name=name, servers=(), declared=declared)


def plugin_skills(
    plugin: str, files: Iterable[SkillFile], source: str, prefix: str | None = None
) -> list[Skill]:
    """A plugin folder's skills (skills/<name>/ in it), by folder; `prefix` is the folder's path in the workspace."""
    by_skill: dict[str, list[SkillFile]] = {}
    for file in files:
        found = _PLUGIN_SKILL_FILE.match(file.path)
        if found:
            by_skill.setdefault(found.group(1), []).append(SkillFile(found.group(2), file.data))
    skills: list[Skill] = []
    for name in sorted(by_skill, key=collation_key):
        path = f"{prefix}skills/{name}/SKILL.md" if prefix is not None else None
        skill = skill_from_files(name, by_skill[name], source, path)
        if skill and not any(s.name == skill.name for s in skills):
            skills.append(replace(skill, plugin=plugin))
    return skills


def plugin_files(
    files: list[SkillFile], folder: str
) -> tuple[PluginManifest, list[SkillFile], list[str]]:
    """A plugin from a zip (Agent Plugins 1.0 or Claude Code layout), as the workspace keeps it in plugins/<name>/.

    `files` hold plugin.json or .claude-plugin/plugin.json; `folder` names the
    plugin when it doesn't. A plugin that brings hooks or LSP servers is refused,
    since this app runs neither, and so is one whose mcp.json / .mcp.json has a
    server this app would never run (declared_servers). Each commands/<name>.md
    becomes skills/<name>/SKILL.md, a skill only people start, since slash
    commands are skills here. Returns the manifest, the files to write and the
    commands converted; ValueError says what is wrong.
    """
    manifest_file = find_manifest_file(files)
    if manifest_file is None:
        raise ValueError("Missing plugin.json or .claude-plugin/plugin.json")
    try:
        raw = json.loads(decode_text(manifest_file.data))
    except ValueError as err:
        raise ValueError("plugin.json isn't valid JSON") from err
    refused = sorted(
        {f.path.split("/")[0] for f in files if _REFUSED_FILE.match(f.path)}
        | {k for k in _REFUSED_KEYS if isinstance(raw, dict) and k in raw}
    )
    if refused:
        mcp_name = (
            AGENT_PLUGIN_MCP_FILE if manifest_file.path == AGENT_PLUGIN_MANIFEST else MCP_FILE
        )
        raise ValueError(
            "This app doesn't run a plugin's hooks or LSP servers, and reads its MCP "
            f"servers from {mcp_name} only: remove {', '.join(refused)}"
        )
    try:
        manifest = parse_manifest(raw, folder, manifest_path=manifest_file.path)
    except ValueError as err:
        raise ValueError(f"plugin.json: {err}") from err
    manifest = replace(manifest, declared=declared_servers(files, manifest))
    if manifest.name == WORKSPACE_SKILLS:
        raise ValueError(
            f"A plugin can't be named \"{WORKSPACE_SKILLS}\": that is the workspace's skills/ folder"
        )
    skill_folders = {m.group(1) for f in files if (m := _PLUGIN_SKILL_FILE.match(f.path))}
    kept: list[SkillFile] = []
    commands: list[str] = []
    for file in files:
        found = _COMMAND_FILE.match(file.path)
        if found is None:
            kept.append(file)
            continue
        name = command_name(found.group(1))
        if name is None or name in skill_folders or name in commands:
            raise ValueError(
                f"{file.path} can't become a skill: "
                + (
                    "its name is already a skill's"
                    if name
                    else "give it a name of letters, digits and dashes"
                )
            )
        commands.append(name)
        kept.append(SkillFile(f"skills/{name}/SKILL.md", command_skill(name, file.data)))
    return manifest, kept, commands


def command_name(path: str) -> str | None:
    """The skill name for commands/<path>.md: a subfolder joins it with a dash (frontend/test -> frontend-test)."""
    name = re.sub(r"^-+|-+$", "", re.sub(r"[^a-z0-9-]+", "-", path.lower()))
    return name if is_skill_name(name) else None


def command_skill(name: str, data: bytes) -> bytes:
    """A Claude Code slash command as a SKILL.md: named, and only for people to start."""
    return with_front_matter(
        decode_text(data), {"name": name, "disable-model-invocation": "true"}
    ).encode()


def _plugin_folders(directory: Path) -> tuple[list[PluginManifest], list[Skill]]:
    try:
        with os.scandir(directory) as entries:
            folders = sorted((e.name for e in entries if e.is_dir()), key=code_unit_key)
    except OSError:
        return [], []
    plugins: list[PluginManifest] = []
    skills: list[Skill] = []
    for folder in folders:
        root_manifest = directory / folder / AGENT_PLUGIN_MANIFEST
        claude_manifest = directory / folder / MANIFEST
        if root_manifest.is_file():
            path, manifest_path = root_manifest, AGENT_PLUGIN_MANIFEST
        else:
            path, manifest_path = claude_manifest, MANIFEST.as_posix()
        try:
            manifest = parse_manifest(
                json.loads(path.read_text(encoding="utf-8")), folder, manifest_path=manifest_path
            )
        except (OSError, ValueError) as err:
            logger.error("[plugins] skipping built-in plugin %s: %s", json.dumps(folder), err)
            continue
        if any(p.name == manifest.name for p in plugins):
            logger.error("[plugins] skipping %s: another plugin is named %s", folder, manifest.name)
            continue
        plugins.append(replace(manifest, folder=folder))
        for skill in folder_skills(directory / folder / "skills", "builtin", manifest.name):
            if not any(s.name == skill.name for s in skills):
                skills.append(skill)
    return plugins, skills


# Modes chosen for each plugin: {plugin id: {"workspace" | "user" | "chat": mode}}.
Layers = Mapping[str, Mapping[str, str]]
_LEVELS = ("chat", "user", "workspace")


def server_mode(server: ExternalServer, layers: Mapping[str, str] | None = None) -> str:
    """The mode a server is in: its plugin's most specific choice, else its `ui.mode` (auto without one).

    auto: its tools are in every run; manual: only in chats where its chip is on
    (the chat's choice is auto); off: in no run, and not in the "+" menu.
    """
    layers = layers or {}
    chosen = next((layers[level] for level in _LEVELS if layers.get(level)), None)
    return chosen or (server.ui.mode if server.ui else "auto")


def _modes(layers: Mapping[str, str] | None) -> dict[str, str | None]:
    layers = layers or {}
    return {
        "workspaceMode": layers.get("workspace"),
        "userMode": layers.get("user"),
        "chatMode": layers.get("chat"),
    }


def _server(
    name: str, servers: Mapping[str, ExternalServer], layers: Mapping[str, str] | None
) -> dict[str, Any]:
    found = servers.get(name)
    ui = found.ui if found else None
    return {
        "name": name,
        "configured": found is not None,
        "label": ui.label if ui else None,
        "chip": ui.chip if ui else None,
        # The mode it is in for this user (and chat), and without any choice (its ui.mode);
        # null when it isn't configured.
        "mode": server_mode(found, layers) if found else None,
        "defaultMode": server_mode(found) if found else None,
        # The deployment's servers need no approval; their URLs aren't shown.
        "approval": None,
        "url": None,
    }


# A hub plugin's server with no mode chosen: new installs start Manual.
_HUB_SERVER_DEFAULT = "manual"


def hub_server_mode(layers: Mapping[str, str] | None) -> str:
    """A hub plugin's server's mode: its plugin's most specific choice, else manual.

    It has no "+" menu entry, so manual leaves it out of runs: it is in a chat's
    runs while its plugin is Auto (for everyone, the user or that chat).
    """
    layers = layers or {}
    return next((layers[level] for level in _LEVELS if layers.get(level)), _HUB_SERVER_DEFAULT)


def _declared_server(
    server: DeclaredServer, layers: Mapping[str, str] | None, source: str
) -> dict[str, Any]:
    approved = source == "hub" and server.granted is not None
    return {
        "name": server.name,
        "configured": approved,
        "label": None,
        "chip": None,
        "mode": hub_server_mode(layers) if approved else None,
        "defaultMode": _HUB_SERVER_DEFAULT if approved else None,
        # approved: a hub admin approved it at this URL; awaiting: not yet;
        # workspace: a workspace plugin's, which runs only once published and approved.
        "approval": ("approved" if approved else "awaiting") if source == "hub" else "workspace",
        "url": server.url,
    }


def server_plugins(
    builtins: Iterable[PluginManifest], servers: Mapping[str, ExternalServer]
) -> dict[str, str]:
    """Each configured server's plugin id: the first built-in plugin naming it, else its own."""
    owner: dict[str, str] = {}
    for manifest in builtins:
        for name in manifest.servers:
            owner.setdefault(name, f"builtin:{manifest.name}")
    return {name: owner.get(name, f"deployment:{name}") for name in servers}


def run_servers(
    builtins: Iterable[PluginManifest],
    servers: Mapping[str, ExternalServer],
    layers: Layers | None = None,
    hub: Iterable[PluginManifest] = (),
    *,
    exchange: bool = False,
) -> list[dict[str, Any]]:
    """The servers for GET /plugins/run: each one's Claude Code config, the tokens it gets and its "+" menu entry.

    The config keeps ${VAR} as written: the agent fills it from its own environment,
    so a secret in it never travels with the answer. A server that is off for the
    user (or in the chat) is left out. `hub` are the installed hub plugins: each
    approved server of one that is Auto joins, with the tokens both granted and
    asked for; a held one never does, nor one with the name of a server already in.

    A server with `tokenExchange` joins only when the agent says it can send the exchanged
    token (`exchange`). One that can't would connect with the entry's other headers alone,
    such as a gateway's key.
    """
    plugins = server_plugins(builtins, servers)
    layers = layers or {}
    run = []
    for name, server in servers.items():
        ui = server.ui
        chosen = layers.get(plugins[name]) or {}
        mode = server_mode(server, chosen)
        if mode == "off" or (server.exchange and not exchange):
            continue
        run.append(
            {
                "name": name,
                "plugin": plugins[name],
                # auto: in every run; manual: only in runs with its chip on.
                "mode": mode,
                # The user turned its chip on in this chat: the prompt says to use it.
                "chipOn": ui is not None and chosen.get("chat") == "auto",
                "access": server.access,
                "label": ui.label if ui else None,
                "chip": ui.chip if ui else None,
                "config": server.config,
            }
        )
    taken = set(servers)
    for manifest in sorted(hub, key=lambda m: code_unit_key(m.name)):
        plugin = f"hub:{manifest.name}"
        for declared in manifest.declared:
            # A plugin that isn't Auto takes no name, so it can't keep another's server out.
            if declared.granted is None or declared.name in taken:
                continue
            if hub_server_mode(layers.get(plugin)) != "auto":
                continue
            taken.add(declared.name)
            run.append(
                {
                    "name": declared.name,
                    "plugin": plugin,
                    "mode": "auto",
                    "chipOn": False,
                    "access": [k for k in declared.access if k in declared.granted],
                    "label": None,
                    "chip": None,
                    "config": declared.config,
                }
            )
    return run


def catalog(
    builtins: Iterable[PluginManifest],
    skills: Iterable[Skill],
    servers: Mapping[str, ExternalServer],
    layers: Layers | None = None,
    workspace: Iterable[PluginManifest] = (),
    hub: Iterable[PluginManifest] = (),
) -> list[dict[str, Any]]:
    """The plugins for GET /plugins, from the built-in manifests, the user's skills (merged) and MCP_SERVERS.

    `layers` are the modes chosen for each plugin; its servers' modes follow them.
    `workspace` are the workspace's plugins/ folders (workspace_plugins), `hub` the
    installed hub plugins in the plugin layout (a hub skill is a plugin of its own).
    A server with `tokenExchange` isn't listed: no chat can use one yet.
    """
    layers = layers or {}
    servers = {name: server for name, server in servers.items() if not server.exchange}
    skills = list(skills)
    by_plugin: dict[str, list[str]] = {}
    for skill in skills:
        by_plugin.setdefault(plugin_id(skill), []).append(skill.name)

    plugins: list[dict[str, Any]] = []
    named: set[str] = set()
    for manifest in builtins:
        own = by_plugin.get(f"builtin:{manifest.name}", [])
        # Every skill hidden by a hub or workspace one, and no server: nothing left to show.
        if not own and not manifest.servers:
            continue
        named.update(manifest.servers)
        plugins.append(
            {
                "id": f"builtin:{manifest.name}",
                "name": manifest.name,
                "title": manifest.name,
                "description": manifest.description,
                "version": manifest.version,
                "source": "builtin",
                "skills": own,
                "servers": [
                    _server(s, servers, layers.get(f"builtin:{manifest.name}"))
                    for s in manifest.servers
                ],
            }
        )
    for name, server in servers.items():
        if name in named:
            continue
        ui = server.ui
        plugins.append(
            {
                "id": f"deployment:{name}",
                "name": name,
                "title": ui.label if ui else name,
                "description": (ui.description if ui else None) or "",
                "version": None,
                "source": "deployment",
                "skills": [],
                "servers": [_server(name, servers, layers.get(f"deployment:{name}"))],
            }
        )
    described = {m.name: m for m in hub}
    from_hub: dict[str, dict[str, Any]] = {}
    for skill in skills:
        if skill.source != "hub":
            continue
        if entry := from_hub.get(plugin_id(skill)):
            entry["skills"].append(skill.name)
            continue
        name = skill.plugin or skill.name
        manifest = described.get(name)
        version = skill.hub.get("version") if skill.hub else None
        from_hub[plugin_id(skill)] = entry = {
            "id": plugin_id(skill),
            "name": name,
            "title": name,
            "description": manifest.description if manifest else skill.description,
            "version": str(version) if version is not None else None,
            "source": "hub",
            "skills": [skill.name],
            "servers": [
                _declared_server(d, layers.get(plugin_id(skill)), "hub")
                for d in (manifest.declared if manifest else ())
            ],
        }
        plugins.append(entry)
    # A hub plugin whose skills are all hidden by the workspace's still lists its servers,
    # which still run while it is Auto, so it can be switched off.
    for manifest in hub:
        if manifest.declared and f"hub:{manifest.name}" not in from_hub:
            plugins.append(
                {
                    "id": f"hub:{manifest.name}",
                    "name": manifest.name,
                    "title": manifest.name,
                    "description": manifest.description,
                    "version": str(manifest.hub_version) if manifest.hub_version else None,
                    "source": "hub",
                    "skills": [],
                    "servers": [
                        _declared_server(d, layers.get(f"hub:{manifest.name}"), "hub")
                        for d in manifest.declared
                    ],
                }
            )
    for manifest in workspace:
        plugins.append(
            {
                "id": f"workspace:{manifest.name}",
                "name": manifest.name,
                "title": manifest.name,
                "description": manifest.description,
                "version": manifest.version,
                "source": "workspace",
                "skills": by_plugin.get(f"workspace:{manifest.name}", []),
                "servers": [_declared_server(d, None, "workspace") for d in manifest.declared],
            }
        )
    if own := by_plugin.get("workspace:skills"):
        plugins.append(
            {
                "id": "workspace:skills",
                "name": WORKSPACE_SKILLS,
                "title": "Workspace skills",
                "description": "The skills in this workspace's skills/ folder.",
                "version": None,
                "source": "workspace",
                "skills": own,
                "servers": [],
            }
        )
    for plugin in plugins:
        plugin.update(_modes(layers.get(plugin["id"])))
    return sorted(plugins, key=lambda p: (_SOURCE_ORDER[p["source"]], code_unit_key(p["name"])))
