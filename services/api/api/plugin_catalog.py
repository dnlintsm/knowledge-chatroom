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
- each installed hub skill, as a one-skill plugin;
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

from .skill_catalog import Skill, code_unit_key, folder_skills, is_skill_name, plugin_id

if TYPE_CHECKING:
    from .tools import ExternalServer

logger = logging.getLogger("api")

MANIFEST = Path(".claude-plugin") / "plugin.json"
# Plugin names follow skill names: lowercase letters, digits and dashes.
_SERVER_NAME = re.compile(r"[A-Za-z0-9_-]{1,64}")
_MAX_DESCRIPTION = 500
_MAX_VERSION = 64
# Listing order: what ships with the app, then the deployment's, then the workspace's.
_SOURCE_ORDER = {"builtin": 0, "deployment": 1, "hub": 2, "workspace": 3}


@dataclass(frozen=True)
class PluginManifest:
    name: str
    description: str
    version: str | None
    # MCP servers (MCP_SERVERS names) its skills use.
    servers: tuple[str, ...]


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
) -> list[dict[str, Any]]:
    """The plugins for GET /plugins, from the built-in manifests, the user's skills (merged) and MCP_SERVERS.

    `layers` are the modes chosen for each plugin; its servers' modes follow them.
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
    for skill in skills:
        if skill.source != "hub":
            continue
        version = skill.hub.get("version") if skill.hub else None
        plugins.append(
            {
                "id": plugin_id(skill),
                "name": skill.name,
                "title": skill.name,
                "description": skill.description,
                "version": str(version) if version is not None else None,
                "source": "hub",
                "skills": [skill.name],
                "servers": [],
            }
        )
    if own := by_plugin.get("workspace:skills"):
        plugins.append(
            {
                "id": "workspace:skills",
                "name": "skills",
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
