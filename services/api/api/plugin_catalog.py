"""Plugins: skills and MCP servers grouped into the one thing people switch on.

A plugin is a folder in Claude Code's plugin layout:

    .claude-plugin/plugin.json   {name, version?, description?, chatroom?}
    skills/<name>/SKILL.md       its skills (skill_catalog.py reads them)

`chatroom.servers` names the MCP servers the plugin's skills use, as
{"<server>": {}}. For now these are the deployment's own servers (MCP_SERVERS,
tools.py), named here and never defined here, so a plugin can't bring a server
URL or ask for the user's tokens. The built-in plugins ship in
services/api/plugins/ (BUILTIN_PLUGINS_DIR). A folder of skill folders in the
layout from before plugins (BUILTIN_SKILLS_DIR) still loads: each of its skills
is a built-in plugin of its own, and replaces a plugin skill of the same name.

GET /plugins lists what a user has, grouped:

- built-in plugins, with their skills (a hub or workspace skill of the same name
  hides a built-in one, as before) and the servers they name; a server
  MCP_SERVERS doesn't have is listed as not configured;
- each installed hub plugin, with its skills (a hub entry published as one
  skill is a one-skill plugin);
- the workspace's skills/ folder, as one plugin named "skills";
- each server in MCP_SERVERS that no built-in plugin names, as a one-server plugin.

Each plugin has the same Auto / Manual / Off as a skill, for everyone, per user
and per chat (plugin_settings, skills.py); the most specific applies. Its
servers follow it, else their `ui.mode`: Off leaves a server out of runs and the
"+" menu, and a chat's Auto is its chip being on there. Its skills follow it at
each level where the skill has no choice of its own (skill_catalog.with_plugin).
GET /plugins/run gives a chat run its skills and these servers (run_servers), so
the agent needs no MCP_SERVERS of its own.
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
# Plugin names follow skill names: lowercase letters, digits and dashes.
_SERVER_NAME = re.compile(r"[A-Za-z0-9_-]{1,64}")
_MAX_DESCRIPTION = 500
_MAX_VERSION = 64
# The workspace's skills/ folder is the plugin of this name, so no plugins/ folder may take it.
WORKSPACE_SKILLS = "skills"
_WORKSPACE_PLUGIN_FILE = re.compile(r"\Aplugins/([^/]+)/([\s\S]+)\Z")
_PLUGIN_SKILL_FILE = re.compile(r"\Askills/([^/]+)/([\s\S]+)\Z")
_COMMAND_FILE = re.compile(r"\Acommands/([\s\S]+)\.md\Z", re.IGNORECASE)
# What a Claude Code plugin may bring that this app never runs: hooks, and MCP or
# LSP servers it defines itself.
_REFUSED_FILE = re.compile(r"\A(hooks/|\.mcp\.json\Z|\.lsp\.json\Z)")
_REFUSED_KEYS = ("hooks", "mcpServers", "lspServers")
# Listing order: what ships with the app, then the deployment's, then the workspace's.
_SOURCE_ORDER = {"builtin": 0, "deployment": 1, "hub": 2, "workspace": 3}


@dataclass(frozen=True)
class PluginManifest:
    name: str
    description: str
    version: str | None
    # MCP servers (MCP_SERVERS names) its skills use.
    servers: tuple[str, ...]
    # A workspace plugin's folder under plugins/.
    folder: str | None = None


def parse_manifest(raw: Any, folder: str) -> PluginManifest:
    """plugin.json as this app reads it; ValueError says what is wrong."""
    if not isinstance(raw, dict):
        raise ValueError("plugin.json must be an object")
    name = raw.get("name", folder)
    if not is_skill_name(name):
        raise ValueError("name must be lowercase letters, digits and dashes, at most 64")
    description = raw.get("description", "")
    if not isinstance(description, str) or len(description) > _MAX_DESCRIPTION:
        raise ValueError(f"description must be a string of at most {_MAX_DESCRIPTION} characters")
    version = raw.get("version")
    if version is not None and (not isinstance(version, str) or len(version) > _MAX_VERSION):
        raise ValueError(f"version must be a string of at most {_MAX_VERSION} characters")
    extra = raw.get("chatroom", {})
    if not isinstance(extra, dict):
        raise ValueError("chatroom must be an object")
    servers = extra.get("servers", {})
    if not isinstance(servers, dict) or not all(
        isinstance(k, str) and _SERVER_NAME.fullmatch(k) and v == {} for k, v in servers.items()
    ):
        raise ValueError(
            'chatroom.servers must name MCP_SERVERS servers, as {"<name>": {}}; '
            "a plugin can't define a server yet"
        )
    return PluginManifest(
        name=name, description=description.strip(), version=version, servers=tuple(servers)
    )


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
    """The workspace's plugins/<folder>/ folders, in Claude Code's layout, and their skills.

    Each needs a usable .claude-plugin/plugin.json; its skills are skills/<name>/
    inside it. A folder without one, a second plugin with a name already used, and
    one named "skills" (the workspace's skills/ folder) are left out, as is a skill
    whose name `taken` (the workspace's skills/) or an earlier plugin already has.
    A workspace plugin can't use MCP servers yet: chatroom.servers is not read.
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
        raw = own.get(MANIFEST.as_posix())
        if raw is None:
            continue
        try:
            manifest = parse_manifest(json.loads(decode_text(raw)), folder)
        except ValueError:
            continue
        if manifest.name == WORKSPACE_SKILLS or any(p.name == manifest.name for p in plugins):
            continue
        plugins.append(replace(manifest, servers=(), folder=folder))
        files_here = [SkillFile(rel, data) for rel, data in own.items()]
        for skill in plugin_skills(manifest.name, files_here, "workspace", f"plugins/{folder}/"):
            if skill.name not in names:
                names.add(skill.name)
                skills.append(skill)
    return plugins, skills


def hub_manifest(name: str, files: Iterable[SkillFile]) -> PluginManifest:
    """A hub plugin version's plugin.json, named for its hub entry, without servers (it can't use any yet)."""
    raw = next((f.data for f in files if f.path == MANIFEST.as_posix()), b"{}")
    try:
        manifest = parse_manifest(json.loads(decode_text(raw)), name)
    except ValueError:
        manifest = PluginManifest(name=name, description="", version=None, servers=())
    return replace(manifest, name=name, servers=())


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
    """A plugin from a zip in Claude Code's layout, as the workspace keeps it in plugins/<name>/.

    `files` hold .claude-plugin/plugin.json; `folder` names the plugin when it
    doesn't. A plugin that brings hooks or MCP or LSP servers of its own is
    refused, since this app runs none of them. Each commands/<name>.md becomes
    skills/<name>/SKILL.md, a skill only people start, since slash commands are
    skills here. Returns the manifest, the files to write and the commands
    converted; ValueError says what is wrong.
    """
    manifest_file = next(f for f in files if f.path == MANIFEST.as_posix())
    try:
        raw = json.loads(decode_text(manifest_file.data))
    except ValueError as err:
        raise ValueError("plugin.json isn't valid JSON") from err
    refused = sorted(
        {f.path.split("/")[0] for f in files if _REFUSED_FILE.match(f.path)}
        | {k for k in _REFUSED_KEYS if isinstance(raw, dict) and k in raw}
    )
    if refused:
        raise ValueError(
            "This app doesn't run a plugin's hooks or its own MCP or LSP servers: "
            f"remove {', '.join(refused)}"
        )
    try:
        manifest = parse_manifest(raw, folder)
    except ValueError as err:
        raise ValueError(f"plugin.json: {err}") from err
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
        path = directory / folder / MANIFEST
        try:
            manifest = parse_manifest(json.loads(path.read_text(encoding="utf-8")), folder)
        except (OSError, ValueError) as err:
            logger.error("[plugins] skipping built-in plugin %s: %s", json.dumps(folder), err)
            continue
        if any(p.name == manifest.name for p in plugins):
            logger.error("[plugins] skipping %s: another plugin is named %s", folder, manifest.name)
            continue
        plugins.append(manifest)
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
) -> list[dict[str, Any]]:
    """The servers for GET /plugins/run: each one's Claude Code config, the tokens it gets and its "+" menu entry.

    The config keeps ${VAR} as written: the agent fills it from its own environment,
    so a secret in it never travels with the answer. A server that is off for the
    user (or in the chat) is left out.
    """
    plugins = server_plugins(builtins, servers)
    layers = layers or {}
    run = []
    for name, server in servers.items():
        ui = server.ui
        chosen = layers.get(plugins[name]) or {}
        mode = server_mode(server, chosen)
        if mode == "off":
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
    """
    layers = layers or {}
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
            "servers": [],
        }
        plugins.append(entry)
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
                "servers": [],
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
