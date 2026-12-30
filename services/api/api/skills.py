"""Skills per user and the skill hub.

SkillService: which skills exist for a user (built-in, installed from the hub,
and the workspace's own; the latter two if they can read the workspace root)
and the mode each is in, chosen at up to three levels: for everyone (by an
editor of the workspace root), by the user, and by the user for one chat; the
most specific applies (009_skills.sql, 010_skill_scopes.sql).

SkillHub, one per deployment: owners of the workspace publish its skills as
immutable, numbered versions (files kept as blobs); editors install one pinned
to a version, update it, or fork it into the workspace's skills/ to change it.
Each version is scanned when it's published (skill_catalog.scan_skill); hub
admins (HUB_ADMINS, or the local user without login) verify versions,
handle reports, and approve the MCP servers a hub plugin brings, each at its
exact URL with the tokens they grant (037_hub_server_approvals.sql): until then
no run gets one. A publisher can yank a version. Skills also move in and out
as .zip files in the Agent Skills layout (<name>/SKILL.md + files).

Everything here is the user's own doing over HTTP: Claude has no tools for the
hub, so a document can't talk it into installing a skill.
"""

from __future__ import annotations

import asyncio
import builtins
import dataclasses
import io
import json
import logging
import re
import zipfile
from collections.abc import Iterable, Mapping
from dataclasses import replace
from pathlib import Path
from typing import TYPE_CHECKING, Any

from psycopg import AsyncConnection
from psycopg.sql import SQL, Identifier
from psycopg.types.json import Jsonb

from .access import ForbiddenError, Principal, Role, at_least, is_uuid, iso
from .access import parse_admins as parse_admins
from .blobs import sha256_hex
from .collation import collation_key
from .files import FileChangedError, FileExistsError_
from .paths import InvalidPathError, js_trim, mime_for_path, normalize_path, utf16_len
from .plugin_catalog import (
    ACCESS_KINDS,
    MANIFEST,
    MANIFEST_PATHS,
    WORKSPACE_SKILLS,
    Layers,
    PluginManifest,
    builtin_plugins,
    catalog,
    find_manifest_path,
    folder_files,
    hub_manifest,
    manifest_format_of,
    plugin_files,
    plugin_skills,
    run_servers,
    workspace_plugins,
)
from .session import FilesSession, Session
from .skill_catalog import (
    LARGE_FILE_BYTES,
    MAX_SKILL_BYTES,
    MAX_SKILL_FILE_BYTES,
    SCRIPT_FILE,
    SKILL_MODES,
    Skill,
    SkillFile,
    chosen_mode,
    code_unit_key,
    decode_text,
    describe,
    effective_mode,
    is_skill_name,
    manifest_of,
    merge_skills,
    plugin_id,
    scan_skill,
    skill_from_files,
    strict_text,
    with_front_matter,
    with_plugin,
    workspace_skills,
)
from .storage import Storage

if TYPE_CHECKING:
    from .tools import ExternalServer

logger = logging.getLogger("api")

MODE_SCOPES = ("workspace", "user", "chat")
# Most files a skill (published or imported) may have.
MAX_FILES = 200
# Biggest .zip accepted for import.
MAX_ZIP_BYTES = 10 * 1024 * 1024
_MB = 1024 * 1024
_BLOB_CACHE_SIZE = 500


class UnknownSkillError(Exception):
    """No such skill (or plugin) for this user: 404."""


class InvalidModeError(ValueError):
    """A mode or scope that doesn't exist: 400."""


class SkillForbiddenError(Exception):
    """Not allowed (setting the workspace's defaults, publishing, installing...): 403."""


class HubError(ValueError):
    """The request is wrong (bad zip, wrong kind of skill...): 400."""


class HubNotFoundError(Exception):
    """404."""


class HubConflictError(Exception):
    """Something is in the way (a skill folder of that name...): 409."""


class SkillService:
    def __init__(
        self, storage: Storage, plugins_dir: Path, scripts: bool, legacy_dir: Path | None = None
    ) -> None:
        self.storage = storage
        self.plugins_dir = plugins_dir
        # The built-in plugins and the skills they ship (plugin_catalog.py).
        self.builtin_plugins, self.builtins = builtin_plugins(plugins_dir, legacy_dir)
        self.scripts = scripts
        # Skill file bytes by content hash, so unchanged files aren't fetched again.
        self._blobs: dict[str, bytes] = {}

    def _session(self, user_id: str, actor: str = "agent") -> Session:
        return Session(self.storage, self.storage.access, Principal(user_id=user_id, actor=actor))  # pyrefly: ignore[bad-argument-type]

    async def list(self, user_id: str, thread_id: str | None = None) -> dict[str, Any]:
        """Every skill the user can see, with its modes (with `thread_id`, that chat's too)."""
        skills, layers, plugins, role = await asyncio.gather(
            self.skills(user_id),
            self.layers(user_id, thread_id),
            self.plugin_layers(user_id, thread_id),
            self.root_role(user_id),
        )
        return {
            "skills": [
                describe(skill, layers.get(skill.name), plugins.get(plugin_id(skill)))
                for skill in skills
            ],
            "canSetDefaults": at_least(role, "editor"),
            "canPublish": at_least(role, "owner"),
            "hub": True,
            "scripts": self.scripts,
        }

    async def plugins(
        self,
        user_id: str,
        servers: Mapping[str, ExternalServer],
        thread_id: str | None = None,
    ) -> builtins.list[dict[str, Any]]:
        """The user's plugins (built-in, the deployment's MCP servers, hub installs, the workspace's), with their modes."""
        (in_hub, hub), (manifests, own), layers = await asyncio.gather(
            self.hub_catalog(user_id),
            self.workspace_catalog(user_id),
            self.plugin_layers(user_id, thread_id),
        )
        skills = merge_skills(self.builtins, hub, own)
        return catalog(
            self.builtin_plugins, skills, servers, layers, workspace=manifests, hub=in_hub
        )

    async def export_plugin(
        self, user_id: str, plugin: str, servers: Mapping[str, ExternalServer]
    ) -> tuple[str, bytes]:
        """A plugin the user has, as a .zip in Claude Code's layout under one folder: (its name, the zip).

        A workspace plugin is its plugins/<name>/ folder as it is, and a hub
        plugin its installed version's files; any other gets a plugin.json and
        its skills, each in skills/<name>/. The
        workspace's skills/ folder is named workspace-skills, since "skills"
        can't be a plugin's own name.
        """
        (in_hub, hub), (manifests, own) = await asyncio.gather(
            self.hub_catalog(user_id), self.workspace_catalog(user_id)
        )
        skills = merge_skills(self.builtins, hub, own)
        listed = catalog(self.builtin_plugins, skills, servers, workspace=manifests, hub=in_hub)
        found = next((p for p in listed if p["id"] == plugin), None)
        if found is None:
            raise UnknownSkillError(f"No plugin {plugin}")
        files: builtins.list[tuple[str, bytes]]
        folder = next((m.folder for m in manifests if f"workspace:{m.name}" == plugin), None)
        pinned = (
            await self._installed_files(found["name"])
            if any(f"hub:{m.name}" == plugin for m in in_hub)
            else None
        )
        if not (folder or pinned or found["skills"]):
            raise HubError(f"{plugin} has no skills to export, only MCP servers")
        if pinned is not None:
            files = [(f.path, f.data) for f in pinned]
            name = found["name"]
        elif folder:
            prefix = f"plugins/{folder}/"
            # Every file in it, however large: a .zip that left one out would drop
            # it from the folder when imported again with replace.
            files = [
                (path[len(prefix) :], data)
                for path, data in await self._workspace_files(user_id, (prefix,), None)
            ]
            name = found["name"]
        else:
            name = (
                "workspace-skills" if plugin == f"workspace:{WORKSPACE_SKILLS}" else found["name"]
            )
            manifest: dict[str, Any] = {"name": name, "description": found["description"]}
            if found["version"] is not None:
                manifest["version"] = found["version"]
            if found["source"] == "builtin" and found["servers"]:
                manifest["chatroom"] = {"servers": {s["name"]: {} for s in found["servers"]}}
            files = [(MANIFEST.as_posix(), (json.dumps(manifest, indent=2) + "\n").encode())]
            for skill in skills:
                if plugin_id(skill) == plugin:
                    files += [(f"skills/{skill.name}/{f.path}", f.data) for f in skill.files]
        out = io.BytesIO()
        with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as archive:
            for path, data in files:
                archive.writestr(f"{name}/{path}", data)
        return name, out.getvalue()

    async def _proposed_plugin_files(self, user_id: str, folder: str) -> builtins.list[SkillFile]:
        """Newest open proposals under plugins/<folder>/ at the workspace root."""
        prefix = f"plugins/{folder}/"
        try:
            listed = await self._session(user_id, actor="user").proposals(node=None, status="open")
        except ForbiddenError:
            return []
        chosen: dict[str, dict[str, Any]] = {}
        for item in listed:
            path = item.get("path", "")
            if not path.startswith(prefix):
                continue
            rel = path[len(prefix) :]
            if rel and rel not in chosen:
                chosen[rel] = item
        if not chosen:
            return []
        entries = list(chosen.items())
        blobs = await asyncio.gather(*(self.blob(item["sha256"]) for _, item in entries))
        return [
            SkillFile(rel, data)
            for (rel, _), data in zip(entries, blobs, strict=True)
            if len(data) <= MAX_SKILL_FILE_BYTES
        ]

    async def plugin_detail(
        self,
        user_id: str,
        plugin: str,
        servers: Mapping[str, ExternalServer],
        thread_id: str | None = None,
    ) -> dict[str, Any]:
        """Full files, manifest format and scan flags for a plugin (or proposed workspace plugin)."""
        if thread_id is not None and (not thread_id or utf16_len(thread_id) > 200):
            raise InvalidModeError("Invalid thread")
        (in_hub, hub), (manifests, own), layers = await asyncio.gather(
            self.hub_catalog(user_id),
            self.workspace_catalog(user_id),
            self.plugin_layers(user_id, thread_id),
        )
        skills = merge_skills(self.builtins, hub, own)
        listed = catalog(
            self.builtin_plugins, skills, servers, layers, workspace=manifests, hub=in_hub
        )
        found = next((p for p in listed if p["id"] == plugin), None)

        folder: str | None = None
        base_files: builtins.list[SkillFile] = []
        proposed_files: builtins.list[SkillFile] = []

        if plugin.startswith("workspace:") and plugin != f"workspace:{WORKSPACE_SKILLS}":
            name = plugin[len("workspace:") :]
            if not is_skill_name(name):
                raise UnknownSkillError(f"No plugin {plugin}")
            ws_manifest = next((m for m in manifests if m.name == name), None)
            if ws_manifest is None:
                ws_manifest = next((m for m in manifests if m.folder == name), None)
                if ws_manifest is not None and found is None:
                    found = next(
                        (p for p in listed if p["id"] == f"workspace:{ws_manifest.name}"),
                        None,
                    )
            dir_name = ws_manifest.folder if (ws_manifest and ws_manifest.folder) else name
            folder = f"plugins/{dir_name}/"
            if ws_manifest is not None:
                raw_files = await self._workspace_files(user_id, (folder,), MAX_SKILL_FILE_BYTES)
                base_files = [SkillFile(path[len(folder) :], data) for path, data in raw_files]
            proposed_files = await self._proposed_plugin_files(user_id, dir_name)
            if found is None and not proposed_files:
                raise UnknownSkillError(f"No plugin {plugin}")
        elif found is None:
            raise UnknownSkillError(f"No plugin {plugin}")
        elif found["source"] == "builtin":
            bi_manifest = next((m for m in self.builtin_plugins if m.name == found["name"]), None)
            if (
                bi_manifest
                and bi_manifest.folder
                and (self.plugins_dir / bi_manifest.folder).is_dir()
            ):
                base_files = folder_files(self.plugins_dir / bi_manifest.folder)
            else:
                base_files = [
                    SkillFile(f"skills/{s.name}/{f.path}", f.data)
                    for s in skills
                    if plugin_id(s) == plugin
                    for f in s.files
                ]
        elif found["source"] == "hub":
            if any(m.name == found["name"] for m in in_hub):
                base_files = await self._installed_files(found["name"])
            else:
                base_files = [
                    SkillFile(f"skills/{s.name}/{f.path}", f.data)
                    for s in skills
                    if plugin_id(s) == plugin
                    for f in s.files
                ]

        base_files = sorted(base_files, key=lambda f: collation_key(f.path))
        flags = scan_skill(base_files) if base_files else []
        if proposed_files:
            merged = self._merge_draft_files(base_files, proposed_files)
            proposed_flags = scan_skill(merged)
            manifest_path = find_manifest_path(f.path for f in merged)
        else:
            proposed_flags = flags
            manifest_path = find_manifest_path(f.path for f in base_files)

        files_out: builtins.list[dict[str, Any]] = []
        for f in base_files:
            text = None if b"\0" in f.data else strict_text(f.data)
            files_out.append(
                {
                    "path": f.path,
                    "size": len(f.data),
                    "sha256": sha256_hex(f.data),
                    "binary": text is None,
                    "content": text,
                }
            )
        return {
            "id": plugin,
            "plugin": found,
            "folder": folder,
            "manifestFormat": manifest_format_of(manifest_path),
            "files": files_out,
            "flags": flags,
            "proposedFlags": proposed_flags,
        }

    async def _installed_files(self, name: str) -> builtins.list[SkillFile]:
        """The files of the version of the hub entry `name` installed in the workspace."""
        async with self.storage.pool.connection() as conn:
            cur = await conn.execute(
                """
                SELECT v.files FROM plugin_installs i
                JOIN hub_plugins h ON h.id = i.hub_plugin_id
                JOIN hub_plugin_versions v ON v.id = i.version_id
                WHERE i.workspace_id = %s AND h.name = %s""",
                (self.storage.workspace_id, name),
            )
            row = await cur.fetchone()
        return await self.files_of(row[0]) if row else []

    async def for_run(
        self, user_id: str, thread_id: str | None = None
    ) -> builtins.list[tuple[Skill, str]]:
        """The skills a run for this user (in this chat) gets: everything not off, with its mode."""
        skills, trials, layers, plugins = await asyncio.gather(
            self.skills(user_id),
            self._trial_skills(user_id, thread_id),
            self.layers(user_id, thread_id),
            self.plugin_layers(user_id, thread_id),
        )
        merged = merge_skills(skills, trials) if trials else skills
        run = [
            (
                skill,
                "manual"
                if skill.source == "draft"
                else effective_mode(
                    skill,
                    chosen_mode(with_plugin(layers.get(skill.name), plugins.get(plugin_id(skill)))),
                ),
            )
            for skill in merged
        ]
        return [(skill, mode) for skill, mode in run if mode != "off"]

    async def servers_for_run(
        self,
        user_id: str,
        servers: Mapping[str, ExternalServer],
        thread_id: str | None = None,
        *,
        exchange: bool = False,
    ) -> builtins.list[dict[str, Any]]:
        """The MCP servers a run for this user (in this chat) gets: every one not off, and the installed hub plugins' approved ones that are on (plugin_catalog.run_servers)."""
        (in_hub, _), layers = await asyncio.gather(
            self.hub_catalog(user_id), self.plugin_layers(user_id, thread_id)
        )
        return run_servers(self.builtin_plugins, servers, layers, hub=in_hub, exchange=exchange)

    async def set_plugin_mode(
        self,
        user_id: str,
        plugin: str,
        mode: Any,
        servers: Mapping[str, ExternalServer],
        scope: Any = "user",
        thread_id: str | None = None,
    ) -> dict[str, Any]:
        """Sets a plugin's mode at one level; None clears it there. Returns the plugin as this user now sees it."""
        if mode is not None and mode not in SKILL_MODES:
            raise InvalidModeError(
                f"mode must be one of {', '.join(SKILL_MODES)}, or null to clear it"
            )
        if not isinstance(scope, str) or scope not in MODE_SCOPES:
            raise InvalidModeError(f"scope must be one of {', '.join(MODE_SCOPES)}")
        if scope == "chat" and not (thread_id and utf16_len(thread_id) <= 200):
            raise InvalidModeError("A chat's mode needs its thread")
        if not any(p["id"] == plugin for p in await self.plugins(user_id, servers)):
            raise UnknownSkillError(f"No plugin {plugin}")
        if scope == "workspace" and not at_least(await self.root_role(user_id), "editor"):
            raise SkillForbiddenError("Only editors of the workspace can set its defaults")
        ws = self.storage.workspace_id
        async with self.storage.pool.connection() as conn:
            if scope == "chat":
                if mode is None:
                    await conn.execute(
                        """
                        DELETE FROM chat_plugin_settings
                        WHERE workspace_id = %s AND user_id = %s AND thread_id = %s AND plugin = %s""",
                        (ws, user_id, thread_id, plugin),
                    )
                else:
                    await conn.execute(
                        """
                        INSERT INTO chat_plugin_settings (workspace_id, user_id, thread_id, plugin, mode)
                        VALUES (%s, %s, %s, %s, %s)
                        ON CONFLICT (workspace_id, user_id, thread_id, plugin)
                        DO UPDATE SET mode = EXCLUDED.mode, updated_at = now()""",
                        (ws, user_id, thread_id, plugin, mode),
                    )
            else:
                owner = None if scope == "workspace" else user_id
                if mode is None:
                    await conn.execute(
                        """
                        DELETE FROM plugin_settings
                        WHERE workspace_id = %s AND user_id IS NOT DISTINCT FROM %s::uuid AND plugin = %s""",
                        (ws, owner, plugin),
                    )
                else:
                    await conn.execute(
                        """
                        INSERT INTO plugin_settings (workspace_id, user_id, plugin, mode)
                        VALUES (%s, %s, %s, %s)
                        ON CONFLICT (workspace_id, user_id, plugin)
                        DO UPDATE SET mode = EXCLUDED.mode, updated_at = now()""",
                        (ws, owner, plugin, mode),
                    )
        found = await self.plugins(user_id, servers, thread_id if scope == "chat" else None)
        return next(p for p in found if p["id"] == plugin)

    async def set_mode(
        self, user_id: str, name: str, mode: Any, scope: Any = "user", thread_id: str | None = None
    ) -> dict[str, Any]:
        """Sets a skill's mode at one level; None clears it there. Returns the skill as this user now sees it."""
        if mode is not None and mode not in SKILL_MODES:
            raise InvalidModeError(
                f"mode must be one of {', '.join(SKILL_MODES)}, or null to clear it"
            )
        if not isinstance(scope, str) or scope not in MODE_SCOPES:
            raise InvalidModeError(f"scope must be one of {', '.join(MODE_SCOPES)}")
        if scope == "chat" and not (thread_id and utf16_len(thread_id) <= 200):
            raise InvalidModeError("A chat's mode needs its thread")
        skill = await self.find(user_id, name)
        if skill is None:
            raise UnknownSkillError(f"No skill named {name}")
        if scope == "workspace" and not at_least(await self.root_role(user_id), "editor"):
            raise SkillForbiddenError("Only editors of the workspace can set its defaults")
        ws = self.storage.workspace_id
        async with self.storage.pool.connection() as conn:
            if scope == "chat":
                if mode is None:
                    await conn.execute(
                        """
                        DELETE FROM chat_skill_settings
                        WHERE workspace_id = %s AND user_id = %s AND thread_id = %s AND skill = %s""",
                        (ws, user_id, thread_id, name),
                    )
                else:
                    await conn.execute(
                        """
                        INSERT INTO chat_skill_settings (workspace_id, user_id, thread_id, skill, mode)
                        VALUES (%s, %s, %s, %s, %s)
                        ON CONFLICT (workspace_id, user_id, thread_id, skill)
                        DO UPDATE SET mode = EXCLUDED.mode, updated_at = now()""",
                        (ws, user_id, thread_id, name, mode),
                    )
            else:
                owner = None if scope == "workspace" else user_id
                if mode is None:
                    await conn.execute(
                        """
                        DELETE FROM skill_settings
                        WHERE workspace_id = %s AND user_id IS NOT DISTINCT FROM %s::uuid AND skill = %s""",
                        (ws, owner, name),
                    )
                else:
                    await conn.execute(
                        """
                        INSERT INTO skill_settings (workspace_id, user_id, skill, mode)
                        VALUES (%s, %s, %s, %s)
                        ON CONFLICT (workspace_id, user_id, skill)
                        DO UPDATE SET mode = EXCLUDED.mode, updated_at = now()""",
                        (ws, owner, name, mode),
                    )
        thread = thread_id if scope == "chat" else None
        layers, plugins = await asyncio.gather(
            self.layers(user_id, thread), self.plugin_layers(user_id, thread)
        )
        return describe(skill, layers.get(name), plugins.get(plugin_id(skill)))

    async def record(
        self, user_id: str, thread_id: str, run_id: str, skill: str, source: str, trigger: str
    ) -> None:
        """Notes that a turn used a skill; history for later (best effort)."""
        try:
            async with self.storage.pool.connection() as conn:
                await conn.execute(
                    """
                    INSERT INTO skill_invocations (workspace_id, user_id, thread_id, run_id, skill, source, trigger)
                    VALUES (%s, %s, %s, %s, %s, %s, %s)""",
                    (self.storage.workspace_id, user_id, thread_id, run_id, skill, source, trigger),
                )
        except Exception as err:  # Failure to record a skill use must not fail a run.
            logger.warning("[skills] couldn't record a skill use: %s", err)

    async def layers(self, user_id: str, thread_id: str | None = None) -> dict[str, dict[str, str]]:
        """Each skill's choices at the three levels."""
        ws = self.storage.workspace_id
        async with self.storage.pool.connection() as conn:
            cur = await conn.execute(
                """
                SELECT skill, mode, CASE WHEN user_id IS NULL THEN 'workspace' ELSE 'user' END AS level
                FROM skill_settings
                WHERE workspace_id = %s AND (user_id IS NULL OR user_id = %s)
                UNION ALL
                SELECT skill, mode, 'chat' FROM chat_skill_settings
                WHERE workspace_id = %s AND user_id = %s AND thread_id = %s""",
                (ws, user_id, ws, user_id, thread_id or ""),
            )
            rows = await cur.fetchall()
        layers: dict[str, dict[str, str]] = {}
        for skill, mode, level in rows:
            layers.setdefault(skill, {})[level] = mode
        return layers

    async def plugin_layers(self, user_id: str, thread_id: str | None = None) -> Layers:
        """Each plugin's choices at the three levels."""
        ws = self.storage.workspace_id
        async with self.storage.pool.connection() as conn:
            cur = await conn.execute(
                """
                SELECT plugin, mode, CASE WHEN user_id IS NULL THEN 'workspace' ELSE 'user' END AS level
                FROM plugin_settings
                WHERE workspace_id = %s AND (user_id IS NULL OR user_id = %s)
                UNION ALL
                SELECT plugin, mode, 'chat' FROM chat_plugin_settings
                WHERE workspace_id = %s AND user_id = %s AND thread_id = %s""",
                (ws, user_id, ws, user_id, thread_id or ""),
            )
            rows = await cur.fetchall()
        layers: dict[str, dict[str, str]] = {}
        for plugin, mode, level in rows:
            layers.setdefault(plugin, {})[level] = mode
        return layers

    async def find(self, user_id: str, name: str) -> Skill | None:
        """The skill named so, with its files, as this user sees it."""
        return next((s for s in await self.skills(user_id) if s.name == name), None)

    async def find_for_thread(
        self, user_id: str, name: str, thread_id: str | None = None
    ) -> Skill | None:
        """The skill as this chat sees it, including a pinned draft trial."""
        if thread_id:
            trial = next(
                (s for s in await self._trial_skills(user_id, thread_id) if s.name == name), None
            )
            if trial is not None:
                return trial
        return await self.find(user_id, name)

    async def _proposed_skill_files(
        self, user_id: str, name: str, *, mine_only: bool = False
    ) -> builtins.list[SkillFile]:
        """Newest open proposals under skills/<name>/ at the workspace root."""
        prefix = f"skills/{name}/"
        try:
            listed = await self._session(user_id, actor="user").proposals(node=None, status="open")
        except ForbiddenError:
            return []
        chosen: dict[str, dict[str, Any]] = {}
        for item in listed:
            path = item.get("path", "")
            if not path.startswith(prefix):
                continue
            if mine_only and not item.get("mine"):
                continue
            rel = path[len(prefix) :]
            if rel and rel not in chosen:
                chosen[rel] = item
        if not chosen:
            return []
        entries = list(chosen.items())
        blobs = await asyncio.gather(*(self.blob(item["sha256"]) for _, item in entries))
        return [
            SkillFile(rel, data)
            for (rel, _), data in zip(entries, blobs, strict=True)
            if len(data) <= MAX_SKILL_FILE_BYTES
        ]

    @staticmethod
    def _merge_draft_files(
        base: Iterable[SkillFile], proposed: Iterable[SkillFile]
    ) -> builtins.list[SkillFile]:
        by_path = {f.path: f for f in base}
        for f in proposed:
            by_path[f.path] = f
        return sorted(by_path.values(), key=lambda f: collation_key(f.path))

    @staticmethod
    def _file_manifest(files: Iterable[SkillFile]) -> builtins.list[dict[str, str]]:
        return [
            {"path": f.path, "sha256": sha256_hex(f.data)}
            for f in sorted(files, key=lambda item: collation_key(item.path))
        ]

    async def _trial_row(
        self, user_id: str, name: str, thread_id: str
    ) -> builtins.list[dict[str, str]] | None:
        async with self._session(user_id, actor="user").scoped() as conn:
            cur = await conn.execute(
                """
                SELECT files FROM chat_skill_trials
                WHERE workspace_id = %s AND user_id = %s AND thread_id = %s AND skill = %s""",
                (self.storage.workspace_id, user_id, thread_id, name),
            )
            row = await cur.fetchone()
        return list(row[0]) if row and isinstance(row[0], list) else None

    async def _trial_skills(self, user_id: str, thread_id: str | None) -> builtins.list[Skill]:
        """Draft skills the user explicitly pinned for this chat thread."""
        if not thread_id or utf16_len(thread_id) > 200:
            return []
        role = await self.root_role(user_id)
        if not at_least(role, "viewer"):
            return []
        async with self._session(user_id, actor="user").scoped() as conn:
            cur = await conn.execute(
                """
                SELECT skill, files FROM chat_skill_trials
                WHERE workspace_id = %s AND user_id = %s AND thread_id = %s
                ORDER BY skill""",
                (self.storage.workspace_id, user_id, thread_id),
            )
            rows = await cur.fetchall()
        if not rows:
            return []
        can_run_scripts = at_least(role, "editor")

        async def load_one(name: str, files_json: Any) -> Skill | None:
            if not is_skill_name(name) or not isinstance(files_json, list):
                return None
            loaded = await self.files_of(files_json)
            if not can_run_scripts:
                loaded = [f for f in loaded if not SCRIPT_FILE.search(f.path)]
            skill = skill_from_files(name, loaded, "draft", f"skills/{name}/SKILL.md")
            if skill is None:
                return None
            # Keep the folder name as the slash command and strip script execution for non-editors.
            return replace(
                skill,
                name=name,
                needs_execution=skill.needs_execution if can_run_scripts else False,
            )

        loaded_skills = await asyncio.gather(*(load_one(name, files) for name, files in rows))
        return [s for s in loaded_skills if s is not None]

    async def detail(self, user_id: str, name: str, thread_id: str | None = None) -> dict[str, Any]:
        """Full files, scan flags and optional per-chat draft trial state for a skill."""
        if not is_skill_name(name):
            raise InvalidModeError("Invalid skill name")
        if thread_id is not None and (not thread_id or utf16_len(thread_id) > 200):
            raise InvalidModeError("Invalid thread")
        skill, layers, role, proposed_all, proposed_mine = await asyncio.gather(
            self.find(user_id, name),
            self.layers(user_id, thread_id),
            self.root_role(user_id),
            self._proposed_skill_files(user_id, name, mine_only=False),
            self._proposed_skill_files(user_id, name, mine_only=True),
        )
        if skill is None and not proposed_all:
            raise UnknownSkillError(f"No skill named {name}")
        base_files = sorted(skill.files, key=lambda f: collation_key(f.path)) if skill else []
        flags = scan_skill(base_files) if base_files else []
        if proposed_all:
            merged_all = self._merge_draft_files(base_files, proposed_all)
            proposed_flags = scan_skill(merged_all)
        else:
            proposed_flags = flags
        files_out: builtins.list[dict[str, Any]] = []
        for f in base_files:
            text = None if b"\0" in f.data else strict_text(f.data)
            files_out.append(
                {
                    "path": f.path,
                    "size": len(f.data),
                    "sha256": sha256_hex(f.data),
                    "binary": text is None,
                    "content": text,
                }
            )
        trial: dict[str, bool] | None = None
        if thread_id is not None:
            pinned = await self._trial_row(user_id, name, thread_id)
            if pinned is not None:
                mine_merged = (
                    self._merge_draft_files(base_files, proposed_mine) if proposed_mine else []
                )
                mine_manifest = self._file_manifest(mine_merged) if mine_merged else []
                trial = {
                    "active": True,
                    "stale": pinned != mine_manifest,
                    "scriptsStripped": (not at_least(role, "editor"))
                    and any(SCRIPT_FILE.search(item.get("path", "")) for item in pinned),
                }
            else:
                trial = {"active": False, "stale": False, "scriptsStripped": False}
        return {
            "name": name,
            "skill": describe(skill, layers.get(skill.name)) if skill else None,
            "files": files_out,
            "flags": flags,
            "proposedFlags": proposed_flags,
            "trial": trial,
        }

    async def set_trial(
        self, user_id: str, name: str, thread_id: Any, reviewed_files: Any = None
    ) -> dict[str, Any]:
        """Pins the signed-in user's reviewed proposed draft of `name` for one chat thread."""
        if not is_skill_name(name):
            raise InvalidModeError("Invalid skill name")
        if not isinstance(thread_id, str) or not thread_id or utf16_len(thread_id) > 200:
            raise InvalidModeError("Say which chat thread to test this draft in")
        if not isinstance(reviewed_files, list) or not reviewed_files:
            raise InvalidModeError("Say which draft files you reviewed: [{path, sha256}]")
        reviewed: dict[str, str] = {}
        for item in reviewed_files:
            if (
                not isinstance(item, dict)
                or not isinstance(item.get("path"), str)
                or not item["path"]
                or not isinstance(item.get("sha256"), str)
                or not item["sha256"]
            ):
                raise InvalidModeError("Each reviewed file needs path and sha256")
            if item["path"] in reviewed:
                raise InvalidModeError("Duplicate file in reviewed draft manifest")
            reviewed[item["path"]] = item["sha256"]
        reviewed_manifest = [
            {"path": path, "sha256": reviewed[path]} for path in sorted(reviewed, key=collation_key)
        ]
        role = await self.root_role(user_id)
        if not at_least(role, "viewer"):
            raise SkillForbiddenError("You don't have access to this workspace's skills")
        skill, proposed_mine = await asyncio.gather(
            self.find(user_id, name),
            self._proposed_skill_files(user_id, name, mine_only=True),
        )
        if not proposed_mine:
            raise UnknownSkillError(f"No open draft for skill {name}")
        merged = self._merge_draft_files(skill.files if skill else (), proposed_mine)
        parsed = skill_from_files(name, merged, "draft", f"skills/{name}/SKILL.md")
        if parsed is None:
            raise InvalidModeError("Draft needs a valid SKILL.md")
        manifest = self._file_manifest(merged)
        if reviewed_manifest != manifest:
            raise HubConflictError(
                "This draft changed since you opened it; review the latest version before testing"
            )
        async with self._session(user_id, actor="user").scoped() as conn:
            await conn.execute(
                """
                INSERT INTO chat_skill_trials (workspace_id, user_id, thread_id, skill, files)
                VALUES (%s, %s, %s, %s, %s)
                ON CONFLICT (workspace_id, user_id, thread_id, skill)
                DO UPDATE SET files = EXCLUDED.files, updated_at = now()""",
                (self.storage.workspace_id, user_id, thread_id, name, Jsonb(manifest)),
            )
        return await self.detail(user_id, name, thread_id)

    async def clear_trial(self, user_id: str, name: str, thread_id: Any) -> dict[str, Any]:
        """Clears this chat thread's pinned draft trial for `name`."""
        if not is_skill_name(name):
            raise InvalidModeError("Invalid skill name")
        if not isinstance(thread_id, str) or not thread_id or utf16_len(thread_id) > 200:
            raise InvalidModeError("Say which chat thread to clear the draft from")
        async with self._session(user_id, actor="user").scoped() as conn:
            await conn.execute(
                """
                DELETE FROM chat_skill_trials
                WHERE workspace_id = %s AND user_id = %s AND thread_id = %s AND skill = %s""",
                (self.storage.workspace_id, user_id, thread_id, name),
            )
        return {"name": name, "active": False}

    async def root_role(self, user_id: str) -> Role | None:
        return await self.storage.access.role(user_id, None)

    async def blob(self, sha256: str) -> bytes:
        """A blob's bytes, from the cache when this server has read it before."""
        data = self._blobs.get(sha256)
        if data is None:
            data = await self.storage.require_blobs().get(sha256)
            self._remember(sha256, data)
        return data

    async def files_of(self, listed: Iterable[dict[str, Any]]) -> builtins.list[SkillFile]:
        """A hub version's files ({path, sha256}), with their bytes."""
        listed = list(listed)
        data = await asyncio.gather(*(self.blob(f["sha256"]) for f in listed))
        return [SkillFile(f["path"], d) for f, d in zip(listed, data, strict=True)]

    async def skills(self, user_id: str) -> builtins.list[Skill]:
        # A workspace skill hides an installed hub skill of the same name (e.g. its fork).
        hub, (_, workspace) = await asyncio.gather(
            self.installed(user_id), self.workspace_catalog(user_id)
        )
        return merge_skills(self.builtins, hub, workspace)

    async def installed(self, user_id: str) -> builtins.list[Skill]:
        """The skills of the hub plugins installed in the workspace, at their pinned versions."""
        return (await self.hub_catalog(user_id))[1]

    async def hub_catalog(
        self, user_id: str
    ) -> tuple[builtins.list[PluginManifest], builtins.list[Skill]]:
        """The hub plugins installed in the workspace and their skills, at their pinned versions.

        A version in the skill layout is one skill, named for its hub entry; one in
        the plugin layout has its plugin.json (listed), its skills/ folders and the
        servers its .mcp.json brings, each with what a hub admin granted it at its URL.
        """
        if not await self.root_role(user_id):
            return [], []
        async with self.storage.pool.connection() as conn:
            cur = await conn.execute(
                """
                SELECT h.name, v.version, v.files, v.layout, v.verified_at IS NOT NULL AS verified,
                       v.yanked_at IS NOT NULL AS yanked, v.yank_reason,
                       (SELECT max(version) FROM hub_plugin_versions
                        WHERE hub_plugin_id = h.id AND yanked_at IS NULL) AS latest,
                       (SELECT coalesce(jsonb_agg(jsonb_build_array(a.server, a.url, a.access)), '[]')
                        FROM hub_server_approvals a WHERE a.hub_plugin_id = h.id) AS approvals
                FROM plugin_installs i
                JOIN hub_plugins h ON h.id = i.hub_plugin_id
                JOIN hub_plugin_versions v ON v.id = i.version_id
                WHERE i.workspace_id = %s
                ORDER BY h.name""",
                (self.storage.workspace_id,),
            )
            rows = await cur.fetchall()

        async def one(row: tuple) -> tuple[PluginManifest | None, builtins.list[Skill]]:
            name, version, listed, layout, verified, yanked, yank_reason, latest, approvals = row
            pin = {
                "version": version,
                "latest": latest if latest is not None else version,
                "verified": verified,
                "yanked": yanked,
                "yankReason": yank_reason,
            }
            files = await self.files_of(listed)
            if layout == "skill":
                skill = skill_from_files(name, files, "hub", None)
                return None, [skill.with_hub(name, pin)] if skill else []
            granted = {(server, url): tuple(access) for server, url, access in approvals}
            manifest = dataclasses.replace(hub_manifest(name, files, granted), hub_version=version)
            return manifest, [
                dataclasses.replace(skill, hub=pin) for skill in plugin_skills(name, files, "hub")
            ]

        found = await asyncio.gather(*(one(r) for r in rows))
        manifests = [m for m, _ in found if m is not None]
        return manifests, [skill for _, skills in found for skill in skills]

    async def workspace_catalog(
        self, user_id: str
    ) -> tuple[builtins.list[PluginManifest], builtins.list[Skill]]:
        """The workspace's plugins/<name>/ folders, and its skills: skills/<name>/ first, then the plugins'.

        As far as the user may read the workspace root.
        """
        files = await self._workspace_files(user_id)
        own = workspace_skills(files)
        manifests, in_plugins = workspace_plugins(files, taken=(s.name for s in own))
        return manifests, own + in_plugins

    async def _workspace_files(
        self,
        user_id: str,
        prefixes: tuple[str, ...] = ("skills/", "plugins/"),
        limit: int | None = _MB,
    ) -> builtins.list[tuple[str, bytes]]:
        """The files under `prefixes` at the workspace root, up to `limit` bytes each (None: all)."""
        try:
            files = await self._session(user_id).files(None)
        except ForbiddenError:
            return []  # No access to the workspace root: no workspace skills.
        infos = [
            f
            for f in await files.list()
            if f["path"].startswith(prefixes) and (limit is None or f["size"] <= limit)
        ]

        async def read(info: dict[str, Any]) -> tuple[str, bytes] | None:
            data = self._blobs.get(info["sha256"])
            if data is None:
                found = await files.read(info["path"])
                if found is None:
                    return None
                data = found[1]
                if len(data) <= _MB:
                    self._remember(info["sha256"], data)
            return info["path"], data

        read_files = await asyncio.gather(*(read(i) for i in infos))
        return [f for f in read_files if f is not None]

    def _remember(self, sha256: str, data: bytes) -> None:
        if len(self._blobs) >= _BLOB_CACHE_SIZE:
            del self._blobs[next(iter(self._blobs))]
        self._blobs[sha256] = data


# Hub skills with their newest version that isn't yanked (else the newest),
# this workspace's install and the open reports; the WHERE is added.
# The servers that versions of hub entry h (not yanked) bring, at URLs no hub admin approved.
_AWAITING = """
    FROM hub_plugin_versions av
    CROSS JOIN LATERAL jsonb_array_elements(coalesce(av.manifest->'servers', '[]'::jsonb)) s
    WHERE av.hub_plugin_id = h.id AND av.yanked_at IS NULL
      AND NOT EXISTS (SELECT 1 FROM hub_server_approvals a
                      WHERE a.hub_plugin_id = h.id AND a.server = s->>'name' AND a.url = s->>'url')"""
_LISTINGS = (
    """
    SELECT h.id::text, h.name, h.owner_id::text, h.updated_at, v.id::text AS version_id, v.version AS latest,
           v.manifest, v.files, v.layout, v.flags, v.verified_at IS NOT NULL AS verified,
           v.yanked_at IS NOT NULL AS yanked,
           coalesce(u.name, u.email) AS publisher, iv.version AS installed,
           (SELECT count(*)::int FROM hub_plugin_reports r
            WHERE r.hub_plugin_id = h.id AND r.dismissed_at IS NULL) AS reports,
           (SELECT count(DISTINCT (s->>'name') || ' ' || (s->>'url'))::int"""
    + _AWAITING
    + """) AS servers_awaiting
    FROM hub_plugins h
    JOIN LATERAL (
      SELECT id, version, manifest, files, layout, flags, verified_at, yanked_at FROM hub_plugin_versions
      WHERE hub_plugin_id = h.id ORDER BY (yanked_at IS NULL) DESC, version DESC LIMIT 1
    ) v ON true
    LEFT JOIN users u ON u.id = h.owner_id
    LEFT JOIN plugin_installs i ON i.hub_plugin_id = h.id AND i.workspace_id = %s
    LEFT JOIN hub_plugin_versions iv ON iv.id = i.version_id
"""
)
_LISTING_KEYS = [
    "id",
    "name",
    "owner_id",
    "updated_at",
    "version_id",
    "latest",
    "manifest",
    "files",
    "layout",
    "flags",
    "verified",
    "yanked",
    "publisher",
    "installed",
    "reports",
    "servers_awaiting",
]


class SkillHub:
    def __init__(self, storage: Storage, skills: SkillService, admins: frozenset[str]) -> None:
        self.storage = storage
        self.skills = skills
        self.admins = admins

    @property
    def ws(self) -> str:
        return self.storage.workspace_id

    async def list(self, user_id: str, query: str = "", awaiting: bool = False) -> dict[str, Any]:
        """The hub's skills, newest first; `query` matches names and descriptions.

        `awaiting`: only the entries with servers awaiting a hub admin's approval.
        """
        role = await self._open(user_id, "viewer")
        like = "%" + re.sub(r"[\\%_]", lambda m: "\\" + m.group(0), js_trim(query)) + "%"
        held = f" AND EXISTS (SELECT 1 {_AWAITING})" if awaiting else ""
        rows = await self._listings(
            "WHERE (h.name ILIKE %s OR v.manifest->>'description' ILIKE %s)"
            + held
            + " ORDER BY h.updated_at DESC LIMIT 100",
            (like, like),
        )
        await self._scanned(rows)
        admin = await self.is_admin(user_id)
        return {
            "skills": [self._listing(row, user_id, admin) for row in rows],
            "canInstall": at_least(role, "editor"),
            "canPublish": at_least(role, "owner"),
            "isAdmin": admin,
        }

    async def detail(self, user_id: str, name: str, version: int | None = None) -> dict[str, Any]:
        """One hub skill with its versions, showing `version` (default the latest)."""
        await self._open(user_id, "viewer")
        found = await self._listings("WHERE h.name = %s", (name,))
        if not found:
            raise HubNotFoundError(f"No skill named {name} on the hub")
        row = found[0]
        async with self.storage.pool.connection() as conn:
            cur = await conn.execute(
                """
                SELECT v.id::text AS version_id, v.version, v.published_at, v.files, v.layout, v.manifest, v.flags,
                       v.verified_at IS NOT NULL AS verified, v.yanked_at IS NOT NULL AS yanked, v.yank_reason,
                       coalesce(u.name, u.email) AS published_by
                FROM hub_plugin_versions v LEFT JOIN users u ON u.id = v.published_by
                WHERE v.hub_plugin_id = %s
                ORDER BY v.version DESC""",
                (row["id"],),
            )
            keys = [c.name for c in cur.description]  # pyrefly: ignore[not-iterable]
            versions = [dict(zip(keys, r, strict=True)) for r in await cur.fetchall()]
        await self._scanned([row, *versions])
        wanted = version if version is not None else row["latest"]
        shown = next((v for v in versions if v["version"] == wanted), None)
        if shown is None:
            raise HubNotFoundError(f"{name} has no version {version}")
        main = _front_page(shown["files"], shown["layout"])
        admin = await self.is_admin(user_id)
        mine = row["owner_id"] == user_id
        granted = await self._approvals(row["id"])
        open_reports = None
        if admin or mine:
            async with self.storage.pool.connection() as conn:
                cur = await conn.execute(
                    """
                    SELECT r.id::text, r.version, r.reason, r.created_at, coalesce(u.name, u.email) AS reporter
                    FROM hub_plugin_reports r LEFT JOIN users u ON u.id = r.reporter_id
                    WHERE r.hub_plugin_id = %s AND r.dismissed_at IS NULL
                    ORDER BY r.created_at DESC""",
                    (row["id"],),
                )
                open_reports = [
                    {
                        "id": id_,
                        "version": v,
                        "reason": reason,
                        "reporter": reporter,
                        "createdAt": iso(created),
                    }
                    for id_, v, reason, created, reporter in await cur.fetchall()
                ]
        return {
            **self._listing(row, user_id, admin),
            "versions": [
                {
                    "version": v["version"],
                    "publishedAt": iso(v["published_at"]),
                    "publishedBy": v["published_by"],
                    "files": len(v["files"]),
                    "size": sum(f["size"] for f in v["files"]),
                    "needsExecution": v["manifest"]["needsExecution"],
                    "verified": v["verified"],
                    "yanked": v["yanked"],
                    "yankReason": v["yank_reason"],
                    "flags": v["flags"] or [],
                }
                for v in versions
            ],
            "version": shown["version"],
            "skillMd": decode_text(await self.skills.blob(main["sha256"])) if main else "",
            "page": main["path"] if main else None,
            "canModerate": admin,
            "canYank": admin or mine,
            "openReports": open_reports,
            # The servers this version brings, each with what a hub admin granted it
            # at its URL (null: awaiting approval).
            "servers": [
                {
                    "name": server["name"],
                    "type": server["type"],
                    "url": server["url"],
                    "access": server["access"],
                    "granted": granted.get((server["name"], server["url"])),
                }
                for server in shown["manifest"].get("servers", [])
            ],
        }

    async def _approvals(self, hub_id: str) -> dict[tuple[str, str], builtins.list[str]]:
        """What hub admins granted the servers of hub entry `hub_id`, by (server, URL)."""
        async with self.storage.pool.connection() as conn:
            cur = await conn.execute(
                "SELECT server, url, access FROM hub_server_approvals WHERE hub_plugin_id = %s",
                (hub_id,),
            )
            return {
                (server, url): [k for k in ACCESS_KINDS if k in access]
                for server, url, access in await cur.fetchall()
            }

    async def set_server_approval(
        self, user_id: str, name: str, server: Any, url: Any, approved: bool, access: Any
    ) -> dict[str, Any]:
        """Approves a hub plugin's server at one exact URL, granting it `access`, or takes that back (hub admins).

        The URL must be one a version of the plugin declares for that server, and
        the access no more than a version declaring it there asks for. A run gets
        an approved server of an installed version, with the kinds both granted and
        asked for by that version.
        """
        await self._open(user_id, "viewer")
        if not await self.is_admin(user_id):
            raise SkillForbiddenError("Only hub admins can approve a plugin's servers")
        if not isinstance(server, str) or not isinstance(url, str):
            raise HubError("Say which server and URL: {server, url}")
        if approved and (
            not isinstance(access, builtins.list) or not all(isinstance(k, str) for k in access)
        ):
            raise HubError('access must list what it gets: "identity", "storage", "memory"')
        async with self.storage.pool.connection() as conn, conn.transaction():
            cur = await conn.execute(
                """
                SELECT h.id::text, s->'access'
                FROM hub_plugins h
                JOIN hub_plugin_versions v ON v.hub_plugin_id = h.id
                CROSS JOIN LATERAL jsonb_array_elements(coalesce(v.manifest->'servers', '[]'::jsonb)) s
                WHERE h.name = %s AND s->>'name' = %s AND s->>'url' = %s""",
                (name, server, url),
            )
            found = await cur.fetchall()
            if not found:
                cur = await conn.execute("SELECT 1 FROM hub_plugins WHERE name = %s", (name,))
                if await cur.fetchone() is None:
                    raise HubNotFoundError(f"No plugin named {name} on the hub")
                raise HubNotFoundError(f"No version of {name} has the server {server} at {url}")
            hub_id = found[0][0]
            target = {"name": name, "server": server, "url": url}
            if not approved:
                await conn.execute(
                    "DELETE FROM hub_server_approvals WHERE hub_plugin_id = %s AND server = %s AND url = %s",
                    (hub_id, server, url),
                )
                await self._audit(conn, user_id, "skill.server.revoke", target)
                return {**target, "granted": None}
            asked = {k for _, kinds in found for k in kinds or []}
            if extra := sorted(set(access) - asked):
                raise HubError(
                    f"{server} doesn't ask for {', '.join(extra)}: grant only what a version asks for"
                    + (f" ({', '.join(k for k in ACCESS_KINDS if k in asked)})" if asked else "")
                )
            granted = [k for k in ACCESS_KINDS if k in access]
            await conn.execute(
                """
                INSERT INTO hub_server_approvals (hub_plugin_id, server, url, access, approved_by)
                VALUES (%s, %s, %s, %s, %s)
                ON CONFLICT (hub_plugin_id, server, url)
                DO UPDATE SET access = EXCLUDED.access, approved_by = EXCLUDED.approved_by,
                              approved_at = now()""",
                (hub_id, server, url, granted, user_id),
            )
            await self._audit(conn, user_id, "skill.server.approve", {**target, "access": granted})
        return {**target, "granted": granted}

    async def diff(
        self, user_id: str, name: str, before_version: int, after_version: int
    ) -> dict[str, Any]:
        """What changed between two versions, file by file (for reviewing an update)."""
        await self._open(user_id, "viewer")
        async with self.storage.pool.connection() as conn:
            cur = await conn.execute(
                """
                SELECT v.id::text AS version_id, v.version, v.files, v.flags
                FROM hub_plugins h JOIN hub_plugin_versions v ON v.hub_plugin_id = h.id
                WHERE h.name = %s AND v.version IN (%s, %s)""",
                (name, before_version, after_version),
            )
            rows = [
                {"version_id": vid, "version": v, "files": files, "flags": flags}
                for vid, v, files, flags in await cur.fetchall()
            ]
        before = next((r for r in rows if r["version"] == before_version), None)
        after = next((r for r in rows if r["version"] == after_version), None)
        if before is None or after is None:
            missing = before_version if before is None else after_version
            raise HubNotFoundError(f"{name} has no version {missing} on the hub")
        await self._scanned([after])

        async def text(file: dict[str, Any] | None) -> str | None:
            if file is None or file["size"] > LARGE_FILE_BYTES:
                return None
            data = await self.skills.blob(file["sha256"])
            return None if b"\0" in data else strict_text(data)

        old = {f["path"]: f for f in before["files"]}
        now = {f["path"]: f for f in after["files"]}
        files = []
        for path in sorted({*old, *now}, key=code_unit_key):
            a, b = old.get(path), now.get(path)
            if a and b and a["sha256"] == b["sha256"]:
                continue
            before_text, after_text = await asyncio.gather(text(a), text(b))
            files.append(
                {
                    "path": path,
                    "change": "added" if not a else "removed" if not b else "changed",
                    "before": before_text,
                    "after": after_text,
                    "binary": (bool(a) and before_text is None) or (bool(b) and after_text is None),
                }
            )
        return {
            "name": name,
            "from": before_version,
            "to": after_version,
            "files": files,
            "flags": after["flags"] or [],
        }

    async def verify(self, user_id: str, name: str, version: int, verified: bool) -> dict[str, Any]:
        """Marks a version verified, or takes that back (hub admins)."""
        await self._open(user_id, "viewer")
        if not await self.is_admin(user_id):
            raise SkillForbiddenError("Only hub admins can verify skills")
        async with self.storage.pool.connection() as conn, conn.transaction():
            cur = await conn.execute(
                """
                UPDATE hub_plugin_versions v
                SET verified_at = CASE WHEN %s THEN now() END, verified_by = %s
                FROM hub_plugins h
                WHERE v.hub_plugin_id = h.id AND h.name = %s AND v.version = %s""",
                (verified, user_id if verified else None, name, version),
            )
            if not cur.rowcount:
                raise HubNotFoundError(f"{name} has no version {version} on the hub")
            action = "skill.verify" if verified else "skill.unverify"
            await self._audit(conn, user_id, action, {"name": name, "version": version})
        return {"name": name, "version": version, "verified": verified}

    async def yank(
        self, user_id: str, name: str, version: int, yanked: bool, reason: str | None
    ) -> dict[str, Any]:
        """Yanks a version (its publisher or a hub admin): it can no longer be installed. False restores it."""
        await self._open(user_id, "viewer")
        why = js_trim(reason or "")
        if utf16_len(why) > 500:
            raise HubError("Keep the reason under 500 characters")
        async with self.storage.pool.connection() as conn:
            cur = await conn.execute(
                "SELECT owner_id::text FROM hub_plugins WHERE name = %s", (name,)
            )
            hub = await cur.fetchone()
        if hub is None:
            raise HubNotFoundError(f"No skill named {name} on the hub")
        if hub[0] != user_id and not await self.is_admin(user_id):
            raise SkillForbiddenError("Only its publisher or a hub admin can yank a version")
        async with self.storage.pool.connection() as conn, conn.transaction():
            cur = await conn.execute(
                """
                UPDATE hub_plugin_versions v
                SET yanked_at = CASE WHEN %s THEN now() END, yanked_by = %s, yank_reason = %s
                FROM hub_plugins h
                WHERE v.hub_plugin_id = h.id AND h.name = %s AND v.version = %s""",
                (
                    yanked,
                    user_id if yanked else None,
                    why if yanked and why else None,
                    name,
                    version,
                ),
            )
            if not cur.rowcount:
                raise HubNotFoundError(f"{name} has no version {version} on the hub")
            target: dict[str, Any] = {
                "name": name,
                "version": version,
                **({"reason": why} if yanked and why else {}),
            }
            await self._audit(conn, user_id, "skill.yank" if yanked else "skill.unyank", target)
        return {"name": name, "version": version, "yanked": yanked}

    async def report(
        self, user_id: str, name: str, reason: Any, version: int | None = None
    ) -> dict[str, Any]:
        """Reports a hub skill to its publisher and the hub admins; reporting again replaces your open report."""
        await self._open(user_id, "viewer")
        why = js_trim(reason) if isinstance(reason, str) else ""
        if not why:
            raise HubError("Say what's wrong with it")
        if utf16_len(why) > 2000:
            raise HubError("Keep the report under 2000 characters")
        async with self.storage.pool.connection() as conn:
            cur = await conn.execute(
                """
                SELECT id, EXISTS (
                  SELECT 1 FROM hub_plugin_versions WHERE hub_plugin_id = hub_plugins.id AND version = %s
                ) AS has_version
                FROM hub_plugins WHERE name = %s""",
                (version if version is not None else 0, name),
            )
            hub = await cur.fetchone()
        if hub is None:
            raise HubNotFoundError(f"No skill named {name} on the hub")
        if version is not None and not hub[1]:
            raise HubNotFoundError(f"{name} has no version {version}")
        async with self.storage.pool.connection() as conn, conn.transaction():
            cur = await conn.execute(
                """
                INSERT INTO hub_plugin_reports (hub_plugin_id, version, reporter_id, reason)
                VALUES (%s, %s, %s, %s)
                ON CONFLICT (hub_plugin_id, reporter_id) WHERE dismissed_at IS NULL
                DO UPDATE SET reason = EXCLUDED.reason, version = EXCLUDED.version, created_at = now()
                RETURNING id::text""",
                (hub[0], version, user_id, why),
            )
            (report_id,) = await cur.fetchone()  # pyrefly: ignore[not-iterable]
            await self._audit(conn, user_id, "skill.report", {"name": name, "version": version})
        return {"id": report_id}

    async def dismiss_report(self, user_id: str, name: str, report_id: str) -> dict[str, Any]:
        """Closes a report (hub admins)."""
        await self._open(user_id, "viewer")
        if not await self.is_admin(user_id):
            raise SkillForbiddenError("Only hub admins can dismiss reports")
        if not is_uuid(report_id):
            raise HubNotFoundError("No such report")
        async with self.storage.pool.connection() as conn, conn.transaction():
            cur = await conn.execute(
                """
                UPDATE hub_plugin_reports r SET dismissed_at = now(), dismissed_by = %s
                FROM hub_plugins h
                WHERE r.hub_plugin_id = h.id AND h.name = %s AND r.id = %s AND r.dismissed_at IS NULL""",
                (user_id, name, report_id),
            )
            if not cur.rowcount:
                raise HubNotFoundError("No such open report")
            await self._audit(
                conn, user_id, "skill.report.dismiss", {"name": name, "id": report_id}
            )
        return {"id": report_id, "dismissed": True}

    async def publish(self, user_id: str, name: str) -> dict[str, Any]:
        """
        Publishes the workspace's skill as the next version of the hub skill of
        that name (creating it, owned by this user, if it's new). Unchanged
        files add no version.
        """
        await self._open(user_id, "owner", "Only owners of the workspace can publish to the hub")
        skill = await self.skills.find(user_id, name)
        if skill is None:
            raise HubNotFoundError(f"No skill named {name}")
        if skill.source != "workspace":
            raise HubError(
                f"{name} comes from the hub; fork it into the workspace to publish your own version"
                if skill.source == "hub"
                else f"{name} is built in; only the workspace's own skills can be published"
            )
        # The catalog leaves out files over the limits; refuse rather than publish part of the folder.
        folder = skill.path[: -len("SKILL.md")]  # pyrefly: ignore[unsupported-operation]
        files_here = await self.skills._session(user_id).files(None)
        listed = [f for f in await files_here.list() if f["path"].startswith(folder)]
        total = sum(f["size"] for f in listed)
        if (
            len(listed) > MAX_FILES
            or total > MAX_SKILL_BYTES
            or any(f["size"] > MAX_SKILL_FILE_BYTES for f in listed)
        ):
            raise HubError(
                f"{name} is too big to publish: a skill may have at most {MAX_FILES} files and "
                f"{MAX_SKILL_BYTES // _MB} MB, each file {MAX_SKILL_FILE_BYTES // _MB} MB"
            )
        return await self._publish_version(
            user_id, name, builtins.list(skill.files), manifest_of(skill), "skill"
        )

    async def publish_plugin(self, user_id: str, name: str) -> dict[str, Any]:
        """
        Publishes the workspace's plugin (its plugins/<folder>/ folder, as it is)
        as the next version of the hub plugin of that name, as publish does a
        skill. One with hooks or LSP servers, or a server this app would never run
        in its .mcp.json, is refused, as on import, and so is one without skills.
        Its servers are held until a hub admin approves each (set_server_approval).
        """
        await self._open(user_id, "owner", "Only owners of the workspace can publish to the hub")
        manifests, _ = await self.skills.workspace_catalog(user_id)
        found = next((m for m in manifests if m.name == name), None)
        if found is None or found.folder is None:
            raise HubNotFoundError(f"The workspace has no plugin named {name}")
        prefix = f"plugins/{found.folder}/"
        listed = await self.skills._workspace_files(user_id, (prefix,), None)
        if (
            len(listed) > MAX_FILES
            or sum(len(d) for _, d in listed) > MAX_SKILL_BYTES
            or any(len(d) > MAX_SKILL_FILE_BYTES for _, d in listed)
        ):
            raise HubError(
                f"{name} is too big to publish: a plugin may have at most {MAX_FILES} files and "
                f"{MAX_SKILL_BYTES // _MB} MB, each file {MAX_SKILL_FILE_BYTES // _MB} MB"
            )
        try:
            manifest, files, _ = plugin_files(
                [SkillFile(path[len(prefix) :], data) for path, data in listed], name
            )
        except ValueError as err:
            raise HubError(str(err)) from err
        skills = plugin_skills(name, files, "hub")
        if not skills and not manifest.declared:
            raise HubError(f"{name} has no skills to publish: add skills/<name>/SKILL.md")
        record: dict[str, Any] = {
            "description": found.description,
            "argumentHint": None,
            "modelInvocable": any(s.model_invocable for s in skills),
            "userInvocable": any(s.user_invocable for s in skills),
            "needsExecution": any(s.needs_execution for s in skills),
            "skills": [s.name for s in skills],
        }
        if manifest.declared:
            record["servers"] = [d.record() for d in manifest.declared]
        return await self._publish_version(user_id, name, files, record, "plugin")

    async def _publish_version(
        self,
        user_id: str,
        name: str,
        given: builtins.list[SkillFile],
        manifest: dict[str, Any],
        layout: str,
    ) -> dict[str, Any]:
        """Adds these files as the next version of the hub entry `name` (made, owned by this user, if new)."""
        files = []
        for file in sorted(given, key=lambda f: collation_key(f.path)):
            sha256 = sha256_hex(file.data)
            await self.storage.require_blobs().put(sha256, file.data, mime_for_path(file.path))
            files.append({"path": file.path, "sha256": sha256, "size": len(file.data)})
        fingerprint = sha256_hex("\n".join(f"{f['path']}\0{f['sha256']}" for f in files).encode())

        async with self.storage.pool.connection() as conn, conn.transaction():
            await conn.execute(
                "INSERT INTO hub_plugins (name, owner_id) VALUES (%s, %s) ON CONFLICT (name) DO NOTHING",
                (name, user_id),
            )
            cur = await conn.execute(
                "SELECT id, owner_id::text FROM hub_plugins WHERE name = %s FOR UPDATE", (name,)
            )
            hub_id, owner = await cur.fetchone()  # pyrefly: ignore[not-iterable]
            if owner != user_id:
                raise SkillForbiddenError(f"{name} on the hub was published by someone else")
            cur = await conn.execute(
                "SELECT version, fingerprint FROM hub_plugin_versions WHERE hub_plugin_id = %s ORDER BY version DESC LIMIT 1",
                (hub_id,),
            )
            latest = await cur.fetchone()
            if latest and latest[1] == fingerprint:
                return {"name": name, "version": latest[0], "unchanged": True}
            version = (latest[0] if latest else 0) + 1
            await conn.execute(
                """
                INSERT INTO hub_plugin_versions
                  (hub_plugin_id, version, manifest, files, fingerprint, published_by, flags, layout)
                VALUES (%s, %s, %s, %s, %s, %s, %s, %s)""",
                (
                    hub_id,
                    version,
                    Jsonb(manifest),
                    Jsonb(files),
                    fingerprint,
                    user_id,
                    Jsonb(scan_skill(tuple(given))),
                    layout,
                ),
            )
            await conn.execute("UPDATE hub_plugins SET updated_at = now() WHERE id = %s", (hub_id,))
            await self._audit(conn, user_id, "skill.publish", {"name": name, "version": version})
        return {"name": name, "version": version, "unchanged": False}

    async def install(self, user_id: str, name: str, version: int | None = None) -> dict[str, Any]:
        """Installs (or moves the workspace's install to) a version, by default the newest that isn't yanked."""
        await self._open(
            user_id, "editor", "Installing skills needs editor access to the workspace"
        )
        pinned = "" if version is None else "AND v.version = %s"
        async with self.storage.pool.connection() as conn:
            cur = await conn.execute(
                f"""
                SELECT h.id, v.id, v.version, v.yanked_at IS NOT NULL AS yanked, v.yank_reason,
                       i.version_id AS current, v.layout, v.manifest
                FROM hub_plugins h JOIN hub_plugin_versions v ON v.hub_plugin_id = h.id
                LEFT JOIN plugin_installs i ON i.hub_plugin_id = h.id AND i.workspace_id = %s
                WHERE h.name = %s {pinned}
                ORDER BY (v.yanked_at IS NULL) DESC, v.version DESC LIMIT 1""",  # pyrefly: ignore[bad-argument-type]
                (self.ws, name) if version is None else (self.ws, name, version),
            )
            row = await cur.fetchone()
        if row is None:
            raise HubNotFoundError(
                f"No skill named {name} on the hub"
                if version is None
                else f"{name} has no version {version}"
            )
        hub_id, version_id, found, yanked, yank_reason, current, layout, manifest = row
        if yanked and current != version_id:
            why = f" ({yank_reason})" if yank_reason else ""
            raise HubError(f"{name} v{found} was yanked{why}, so it can't be installed")
        # A workspace skill of that name would hide the install (forking is what replaces one with the other).
        now = {s.name: s for s in await self.skills.skills(user_id)}
        existing = now.get(name) if layout == "skill" else None
        if existing and existing.source == "workspace":
            raise HubConflictError(
                f"The workspace already has a skill named {name}; rename or remove it to install this one"
            )
        async with self.storage.pool.connection() as conn, conn.transaction():
            await conn.execute(
                """
                INSERT INTO plugin_installs (workspace_id, hub_plugin_id, version_id, installed_by)
                VALUES (%s, %s, %s, %s)
                ON CONFLICT (workspace_id, hub_plugin_id)
                DO UPDATE SET version_id = EXCLUDED.version_id, installed_by = EXCLUDED.installed_by,
                              installed_at = now()""",
                (self.ws, hub_id, version_id, user_id),
            )
            # Modes are kept by name. One left from an earlier skill of a name this
            # brings would turn it on, and a hub skill starts Manual. The skill in
            # use keeps its modes where it stays: an update's own, a workspace
            # skill, or another hub plugin's that comes later by name (hub_catalog).
            cur = await conn.execute(
                "SELECT name FROM hub_plugins WHERE name = ANY(%s::text[]) AND name >= %s",
                ([s.plugin or s.name for s in now.values() if s.source == "hub"], name),
            )
            stay = {f"hub:{row[0]}" for row in await cur.fetchall()}
            brings = manifest.get("skills", [name])
            new = [
                skill
                for skill in brings
                if not (
                    (had := now.get(skill))
                    and (had.source == "workspace" or plugin_id(had) in stay)
                )
            ]
            # A skill this version drops takes its modes along, as when uninstalled:
            # another plugin's of that name may show now.
            dropped = [
                s.name
                for s in now.values()
                if plugin_id(s) == f"hub:{name}" and s.name not in brings
            ]
            await self._clear_modes(conn, new + dropped)
            await self._audit(conn, user_id, "skill.install", {"name": name, "version": found})
        return {"name": name, "version": found}

    async def uninstall(self, user_id: str, name: str) -> bool:
        await self._open(user_id, "editor", "Removing skills needs editor access to the workspace")
        # Not the ones a workspace skill hides (a fork, say): those modes are its own.
        skills = [
            s.name for s in await self.skills.skills(user_id) if plugin_id(s) == f"hub:{name}"
        ]
        async with self.storage.pool.connection() as conn, conn.transaction():
            cur = await conn.execute(
                """
                DELETE FROM plugin_installs i USING hub_plugins h
                WHERE i.hub_plugin_id = h.id AND h.name = %s AND i.workspace_id = %s""",
                (name, self.ws),
            )
            removed = cur.rowcount
            if removed:
                # Its modes go with it: a later install, or a plugin of the same
                # name from elsewhere, starts from its own default.
                await conn.execute(
                    """
                    DELETE FROM plugin_settings WHERE workspace_id = %s AND plugin = %s""",
                    (self.ws, f"hub:{name}"),
                )
                await conn.execute(
                    """
                    DELETE FROM chat_plugin_settings WHERE workspace_id = %s AND plugin = %s""",
                    (self.ws, f"hub:{name}"),
                )
                await self._clear_modes(conn, skills)
                await self._audit(conn, user_id, "skill.uninstall", {"name": name})
        return removed > 0

    async def _clear_modes(self, conn: AsyncConnection, skills: builtins.list[str]) -> None:
        """Drops everyone's modes for these skills in the workspace, at all three levels."""
        for table in ("skill_settings", "chat_skill_settings"):
            await conn.execute(
                SQL("DELETE FROM {} WHERE workspace_id = %s AND skill = ANY(%s::text[])").format(
                    Identifier(table)
                ),
                (self.ws, skills),
            )

    async def _copy_modes(self, conn: AsyncConnection, old_name: str, new_name: str) -> None:
        """Copies everyone's modes from `old_name` to `new_name` at all three levels."""
        await self._clear_modes(conn, [new_name])
        await conn.execute(
            """
            INSERT INTO skill_settings (workspace_id, user_id, skill, mode, updated_at)
            SELECT workspace_id, user_id, %s, mode, updated_at
            FROM skill_settings
            WHERE workspace_id = %s AND skill = %s""",
            (new_name, self.ws, old_name),
        )
        await conn.execute(
            """
            INSERT INTO chat_skill_settings (workspace_id, user_id, thread_id, skill, mode, updated_at)
            SELECT workspace_id, user_id, thread_id, %s, mode, updated_at
            FROM chat_skill_settings
            WHERE workspace_id = %s AND skill = %s""",
            (new_name, self.ws, old_name),
        )

    async def fork(self, user_id: str, name: str) -> dict[str, Any]:
        """Copies the installed version (else the latest) into the workspace, replacing the install.

        A skill goes to skills/<name>/, a plugin to plugins/<name>/.
        """
        await self._open(user_id, "editor", "Forking skills needs editor access to the workspace")
        async with self.storage.pool.connection() as conn:
            cur = await conn.execute(
                """
                SELECT v.files, v.layout
                FROM hub_plugins h
                JOIN hub_plugin_versions v ON v.hub_plugin_id = h.id
                LEFT JOIN plugin_installs i ON i.hub_plugin_id = h.id AND i.workspace_id = %s
                WHERE h.name = %s
                ORDER BY (v.id = i.version_id) DESC NULLS LAST, (v.yanked_at IS NULL) DESC, v.version DESC
                LIMIT 1""",
                (self.ws, name),
            )
            row = await cur.fetchone()
        if row is None:
            raise HubNotFoundError(f"No skill named {name} on the hub")
        files, layout = row
        folder = f"skills/{name}/" if layout == "skill" else f"plugins/{name}/"
        await self._write_folder(user_id, folder, await self.skills.files_of(files), replace=False)
        await self.uninstall(user_id, name)
        main = (
            "SKILL.md"
            if layout == "skill"
            else (find_manifest_path(f["path"] for f in files) or MANIFEST.as_posix())
        )
        return {"name": name, "path": folder + main}

    async def export_zip(self, user_id: str, name: str) -> bytes:
        """A skill you can see (any source) as a .zip: <name>/SKILL.md and its files."""
        skill = await self.skills.find(user_id, name)
        if skill is None:
            raise HubNotFoundError(f"No skill named {name}")
        out = io.BytesIO()
        with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as archive:
            for file in skill.files:
                archive.writestr(f"{name}/{file.path}", file.data)
        return out.getvalue()

    async def import_zip(
        self, user_id: str, data: bytes, *, replace: bool = False, filename: str | None = None
    ) -> dict[str, Any]:
        """
        Adds a skill or a plugin from a .zip to the workspace. A skill (a
        SKILL.md) goes to skills/<name>/; a plugin in Agent Plugins 1.0 layout
        (plugin.json) or Claude Code's layout (.claude-plugin/plugin.json) goes
        to plugins/<name>/ (plugin_catalog.plugin_files). Either may be at the
        top of the zip or in one folder. With `replace`, an existing folder of
        that name is replaced; otherwise that's a conflict.
        """
        if not at_least(await self.skills.root_role(user_id), "editor"):
            raise SkillForbiddenError("Importing skills needs editor access to the workspace")
        entries = read_zip(data)
        folders = {e.path.split("/")[0] for e in entries}
        stem = re.sub(r"\.zip\Z", "", filename or "", flags=re.IGNORECASE | re.ASCII).lower()
        named = re.sub(r"^-+|-+$", "", re.sub(r"[^a-z0-9-]+", "-", stem))
        top_markers = ("SKILL.md", *MANIFEST_PATHS)
        if any(e.path in top_markers for e in entries):
            folder, files = named, entries
        elif len(folders) == 1 and any(
            e.path in tuple(f"{f}/{m}" for m in top_markers) for f in folders for e in entries
        ):
            folder = next(iter(folders))
            files = [SkillFile(e.path[len(folder) + 1 :], e.data) for e in entries]
        else:
            raise HubError(
                "The zip needs a SKILL.md, or a plugin's plugin.json or .claude-plugin/plugin.json,"
                " at its top or in a single folder"
            )
        if find_manifest_path(f.path for f in files) is not None:
            return await self._import_plugin(user_id, files, folder, replace=replace)
        skill = skill_from_files(
            folder if is_skill_name(folder) else "imported-skill", files, "workspace", None
        )
        if skill is None:
            raise HubError("SKILL.md has no usable name: give it `name:` in its front matter")
        await self._write_folder(user_id, f"skills/{skill.name}/", files, replace=replace)
        return {
            "name": skill.name,
            "path": f"skills/{skill.name}/SKILL.md",
            "files": len(files),
            "plugin": f"workspace:{WORKSPACE_SKILLS}",
            "commands": [],
        }

    async def _import_plugin(
        self, user_id: str, files: builtins.list[SkillFile], folder: str, *, replace: bool
    ) -> dict[str, Any]:
        try:
            manifest, kept, commands = plugin_files(
                files, folder if is_skill_name(folder) else "imported-plugin"
            )
        except ValueError as err:
            raise HubError(str(err)) from err
        prefix = f"plugins/{manifest.name}/"
        await self._write_folder(user_id, prefix, kept, replace=replace)
        return {
            "name": manifest.name,
            "path": prefix + (manifest.manifest_path or MANIFEST.as_posix()),
            "files": len(kept),
            "plugin": f"workspace:{manifest.name}",
            "commands": commands,
        }

    async def delete_skill(self, user_id: str, name: str) -> dict[str, Any]:
        """
        Deletes the workspace skill called `name`: every file in its folder, as
        the user (editors). SKILL.md goes last, so a failure part way leaves the
        skill listed to try again. Its modes go too, so a later skill of the
        name starts from its own default.
        """
        await self._open(user_id, "editor", "Deleting skills needs editor access to the workspace")
        skill = await self.skills.find(user_id, name)
        if skill is None or skill.source != "workspace" or not skill.path:
            raise HubNotFoundError(f"The workspace has no skill named {name}")
        session = await self.skills._session(user_id, "user").files(None)
        prefix = skill.path[: -len("SKILL.md")]
        main = f"{prefix}SKILL.md"
        files = sorted(
            (f for f in await session.list() if f["path"].startswith(prefix)),
            key=lambda f: f["path"] == main,
        )
        for file in files:
            await session.remove(file["path"])
        async with self.storage.pool.connection() as conn, conn.transaction():
            await self._clear_modes(conn, [name])
        return {"name": name, "deleted": len(files)}

    async def rename_skill(
        self, user_id: str, name: str, new_name: Any, thread_id: str | None = None
    ) -> dict[str, Any]:
        """
        Renames a saved workspace skill under skills/ (editors). Moves every file
        in its folder in one transaction keeping history, updates SKILL.md's
        front matter `name:`, and carries over everyone's modes at all three levels.
        """
        await self._open(user_id, "editor", "Renaming skills needs editor access to the workspace")
        if not isinstance(new_name, str) or not is_skill_name(new_name):
            raise HubError("Use lowercase letters, digits and hyphens for the skill name")
        visible = await self.skills.skills(user_id)
        skill = next((s for s in visible if s.name == name), None)
        if skill is None or skill.source != "workspace" or not skill.path:
            raise HubNotFoundError(f"The workspace has no skill named {name}")
        if not skill.path.startswith("skills/") or not skill.path.endswith("/SKILL.md"):
            raise HubError(f"{name} belongs to a plugin; rename it inside its plugin")
        if any(s.name == new_name for s in visible):
            raise HubConflictError(f"A skill named {new_name} already exists")

        old_prefix = skill.path[: -len("SKILL.md")]
        new_prefix = f"skills/{new_name}/"
        root_session = self.skills._session(user_id, "user")
        open_proposals = await root_session.proposals(node=None, status="open")
        prefixes = {old_prefix, new_prefix}
        if any(p["path"].startswith(prefix) for p in open_proposals for prefix in prefixes):
            raise HubConflictError(
                "This skill has open proposals; accept, reject or withdraw them before renaming"
            )

        files_session = await root_session.files(None)
        all_files = await files_session.list()
        if new_prefix != old_prefix and any(f["path"].startswith(new_prefix) for f in all_files):
            raise HubConflictError(f"The workspace already has files under {new_prefix}")
        main_old = f"{old_prefix}SKILL.md"
        expected_shas = {
            f["path"]: f["sha256"] for f in all_files if f["path"].startswith(old_prefix)
        }
        if main_old not in expected_shas:
            raise HubNotFoundError(f"The workspace has no skill named {name}")
        main_read = await files_session.read(main_old)
        if main_read is None:
            raise HubConflictError(
                "A file in the skill changed during the rename; nothing was moved"
            )
        main_info, main_bytes = main_read
        expected_shas[main_old] = main_info["sha256"]
        updated_main = with_front_matter(decode_text(main_bytes), {"name": new_name}).encode(
            "utf-8"
        )

        # Modes live outside row-secured tables: copy to new_name first so a failed
        # move can clean up without ever dropping a user's `off` choice back to Auto.
        async with self.storage.pool.connection() as conn, conn.transaction():
            await self._copy_modes(conn, name, new_name)
        try:
            await files_session.rename_skill_folder(
                old_prefix,
                new_prefix,
                expected_shas,
                updated_main,
                audit_target={
                    "name": new_name,
                    "previous": name,
                    "path": f"{new_prefix}SKILL.md",
                    "previousPath": main_old,
                },
            )
        except (FileChangedError, FileExistsError_) as err:
            async with self.storage.pool.connection() as conn, conn.transaction():
                await self._clear_modes(conn, [new_name])
            if isinstance(err, FileExistsError_):
                raise HubConflictError(
                    f"The workspace already has files under {new_prefix}"
                ) from err
            raise HubConflictError(
                "A file in the skill changed during the rename; nothing was moved"
            ) from err
        except Exception:
            async with self.storage.pool.connection() as conn, conn.transaction():
                await self._clear_modes(conn, [new_name])
            raise
        async with self.storage.pool.connection() as conn, conn.transaction():
            await self._clear_modes(conn, [name])

        renamed = await self.skills.find(user_id, new_name)
        if renamed is None:
            raise HubNotFoundError(f"The workspace has no skill named {new_name}")
        layers, plugins = await asyncio.gather(
            self.skills.layers(user_id, thread_id), self.skills.plugin_layers(user_id, thread_id)
        )
        return describe(renamed, layers.get(new_name), plugins.get(plugin_id(renamed)))

    async def _write_folder(
        self, user_id: str, prefix: str, files: builtins.list[SkillFile], *, replace: bool
    ) -> None:
        """Writes a skill's or plugin's files to the folder `prefix` as the user."""
        session: FilesSession = await self.skills._session(user_id, "user").files(None)
        existing = [f for f in await session.list() if f["path"].startswith(prefix)]
        if existing and not replace:
            kind = "plugin" if prefix.startswith("plugins/") else "skill"
            raise HubConflictError(f"The workspace already has a {kind} folder {prefix}")
        for file in files:
            await session.write(prefix + file.path, file.data)
        kept = {prefix + f.path for f in files}
        for old in existing:
            if old["path"] not in kept:
                await session.remove(old["path"])

    async def _open(self, user_id: str, minimum: Role, why: str | None = None) -> Role:
        """The user's role at the root, which must be at least `minimum`."""
        role = await self.storage.access.role(user_id, None)
        if not role or not at_least(role, minimum):
            raise SkillForbiddenError(why or "The hub needs access to the workspace")
        return role

    async def _audit(self, conn, user_id: str, action: str, target: dict[str, Any]) -> None:
        await self.storage.access.audit(conn, Principal(user_id=user_id), action, target)

    async def is_admin(self, user_id: str) -> bool:
        """Hub admins: HUB_ADMINS (emails or login subjects), and the local user when there is no login."""
        async with self.storage.pool.connection() as conn:
            cur = await conn.execute("SELECT subject, email FROM users WHERE id = %s", (user_id,))
            user = await cur.fetchone()
        if user is None:
            return False
        subject, email = user
        return (
            subject == "local"
            or subject.lower() in self.admins
            or bool(email and email.lower() in self.admins)
        )

    async def _scanned(self, rows: builtins.list[dict[str, Any]]) -> None:
        """Scans versions published before scanning existed (flags NULL), and keeps the result."""
        for row in rows:
            if row["flags"] is not None:
                continue
            row["flags"] = scan_skill(await self.skills.files_of(row["files"]))
            async with self.storage.pool.connection() as conn:
                await conn.execute(
                    "UPDATE hub_plugin_versions SET flags = %s WHERE id = %s",
                    (Jsonb(row["flags"]), row["version_id"]),
                )

    async def _listings(self, where: str, params: tuple) -> builtins.list[dict[str, Any]]:
        async with self.storage.pool.connection() as conn:
            cur = await conn.execute(_LISTINGS + where, (self.ws, *params))  # pyrefly: ignore[bad-argument-type]
            return [dict(zip(_LISTING_KEYS, r, strict=True)) for r in await cur.fetchall()]

    @staticmethod
    def _listing(row: dict[str, Any], user_id: str, admin: bool) -> dict[str, Any]:
        mine = row["owner_id"] == user_id
        manifest = {k: v for k, v in row["manifest"].items() if k not in ("skills", "servers")}
        return {
            **manifest,
            "name": row["name"],
            "kind": row["layout"],
            # A version in the skill layout is the one skill of its name.
            "skills": row["manifest"].get("skills", [row["name"]]),
            "publisher": row["publisher"],
            "mine": mine,
            "latest": row["latest"],
            "verified": row["verified"],
            "yanked": row["yanked"],
            "flags": len(row["flags"] or []),
            "updatedAt": iso(row["updated_at"]),
            "installed": row["installed"],
            "reports": row["reports"] if admin or mine else None,
            "serversAwaiting": row["servers_awaiting"],
        }


def _front_page(files: builtins.list[dict[str, Any]], layout: str) -> dict[str, Any] | None:
    """The file the hub shows for a version: a skill's SKILL.md; a plugin's README.md, else its first skill's SKILL.md."""
    if layout == "skill":
        return next((f for f in files if f["path"] == "SKILL.md"), None)
    by_path = sorted(files, key=lambda f: code_unit_key(f["path"]))
    return next((f for f in by_path if f["path"].lower() == "readme.md"), None) or next(
        (f for f in by_path if re.fullmatch(r"skills/[^/]+/SKILL\.md", f["path"])), None
    )


_IGNORED = re.compile(r"(^|/)(__MACOSX/|\.DS_Store\Z|Thumbs\.db\Z)")


def read_zip(data: bytes) -> list[SkillFile]:
    """A zip's files, within the skill limits; directories and OS clutter left out."""
    too_big = f"A skill may be at most {MAX_SKILL_BYTES // _MB} MB, each file {MAX_SKILL_FILE_BYTES // _MB} MB"
    try:
        # Names without the UTF-8 flag read as Latin-1, as fflate reads them.
        archive = zipfile.ZipFile(io.BytesIO(data), metadata_encoding="latin-1")
        count = declared = 0
        wanted: list[zipfile.ZipInfo] = []
        for info in archive.infolist():
            if info.filename.endswith("/") or _IGNORED.search(info.filename):
                continue
            count += 1
            declared += info.file_size
            if count > MAX_FILES:
                raise HubError(f"A skill may have at most {MAX_FILES} files")
            if info.file_size > MAX_SKILL_FILE_BYTES or declared > MAX_SKILL_BYTES:
                raise HubError(too_big)
            if info.compress_type not in (zipfile.ZIP_STORED, zipfile.ZIP_DEFLATED):
                raise zipfile.BadZipFile("unsupported compression")
            wanted.append(info)
        # A name given twice keeps its first place and its last bytes, as an object would.
        unzipped: dict[str, bytes] = {}
        for info in wanted:
            unzipped[info.filename] = archive.read(info)
    except HubError:
        raise
    except Exception as err:
        raise HubError("That isn't a readable .zip file") from err
    total = 0
    files: list[SkillFile] = []
    for name, content in unzipped.items():
        total += len(content)
        if len(content) > MAX_SKILL_FILE_BYTES or total > MAX_SKILL_BYTES:
            raise HubError(f"A skill may be at most {MAX_SKILL_BYTES // _MB} MB")
        try:
            files.append(SkillFile(normalize_path(name), content))
        except InvalidPathError as err:
            raise HubError(f"The zip has an invalid path: {name}") from err
    return files
