"""The run's skills.

`api` decides
which skills a run gets: built-in, hub and workspace skills that aren't off for
the user in this chat (GET /plugins/run, with the run's storage token, which
also names the run's outside MCP servers: mcp.py). Claude
Code loads skills from <cwd>/.claude/skills/, so each user gets a folder of
their own holding exactly those (written again only when the set changes), and
the run starts there with:

  skills          the ones it may use; any other skill is hidden and refused
  skillOverrides  auto -> "on", manual -> "user-invocable-only" (/name only)
  no shell        `!` commands in a SKILL.md never run, and the run has no
                  shell tool, unless scripts are on: with SKILL_SCRIPTS=on, a
                  run with a skill that ships scripts gets Bash in Claude
                  Code's sandbox (scripts.py).

The folder stays the same per user, so resumed sessions (stored by Claude Code
per working folder) still find their history. Each skill the run uses is
reported to the chat (a `skill_used` event) and to the usage history
(POST /skills/used).
"""

from __future__ import annotations

import base64
import hashlib
import json
import re
import shutil
import uuid
from collections.abc import Callable, Sequence
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Literal

from claude_agent_sdk import HookMatcher
from claude_agent_sdk.types import HookContext, HookInput, HookJSONOutput

from .workspace import Storage

Trigger = Literal["slash", "model"]
# A skill's name is its folder: one path segment (the SDK refuses others too).
_NAME = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._:-]*$")
_SLASH = re.compile(r"^/([^\s/]+)")


@dataclass(frozen=True)
class RunSkill:
    name: str
    mode: Literal["auto", "manual"]
    source: str
    user_invocable: bool = True
    # It ships scripts, which run only with SKILL_SCRIPTS=on (scripts.py).
    needs_execution: bool = False
    files: tuple[tuple[str, bytes], ...] = field(default=(), repr=False)
    # The plugin it comes in, as GET /plugins names it (builtin:papers).
    plugin: str | None = None


async def fetch_run(storage: Storage, thread: str) -> dict[str, Any]:
    """What `api` gives a run for this user in this chat: {skills, servers} (GET /plugins/run).

    `supports`: servers with `tokenExchange` are only for an agent that never calls one
    without its token (relay.py)."""
    data = await storage.json(
        "GET", "/plugins/run", params={"thread": thread, "supports": "tokenExchange"}
    )
    if not isinstance(data, dict):
        raise ValueError("GET /plugins/run didn't answer an object")
    return data


def run_skills(data: dict[str, Any]) -> list[RunSkill]:
    """The skills in GET /plugins/run's answer; ones that can't be a folder or a mode are left out."""
    skills = []
    for s in data.get("skills") or []:
        if not _NAME.match(s.get("name", "")) or s.get("mode") not in ("auto", "manual"):
            continue
        files = tuple((f["path"], base64.b64decode(f["content"])) for f in s.get("files", []))
        skills.append(
            RunSkill(
                s["name"],
                s["mode"],
                s.get("source", "builtin"),
                user_invocable=bool(s.get("userInvocable", True)),
                needs_execution=bool(s.get("needsExecution", False)),
                files=files,
                plugin=s.get("plugin") if isinstance(s.get("plugin"), str) else None,
            )
        )
    return skills


def run_folder(root: Path, user: str) -> Path:
    """The run folder under `root` for `user` (their id, with the workspace when there is one)."""
    return root / hashlib.sha256(user.encode()).hexdigest()[:16]


def materialize(root: Path, user: str, skills: Sequence[RunSkill]) -> Path:
    """Writes the user's skills to their run folder under `root` (if they changed) and returns it."""
    cwd = run_folder(root, user)
    claude = cwd / ".claude"
    target = claude / "skills"
    digest = hashlib.sha256()
    for skill in skills:
        digest.update(f"{skill.name}\0".encode())
        for path, data in skill.files:
            digest.update(f"{path}\0".encode())
            digest.update(hashlib.sha256(data).digest())
    fingerprint = digest.hexdigest()
    marker = target / ".fingerprint"
    if marker.is_file() and marker.read_text() == fingerprint:
        return cwd

    # Build the new set beside the old one, then swap it in.
    staged = claude / f"skills.{uuid.uuid4().hex}"
    for skill in skills:
        folder = (staged / skill.name).resolve()
        for path, data in skill.files:
            file = (folder / path).resolve()
            # Paths come from storage, which refuses "..", but stay inside regardless.
            if not file.is_relative_to(folder) or file == folder:
                continue
            file.parent.mkdir(parents=True, exist_ok=True)
            file.write_bytes(data)
    staged.mkdir(parents=True, exist_ok=True)
    (staged / ".fingerprint").write_text(fingerprint)
    old = claude / f"skills.old.{uuid.uuid4().hex}"
    if target.exists():
        target.rename(old)
    staged.rename(target)
    shutil.rmtree(old, ignore_errors=True)
    return cwd


def slash_command(text: str, skills: Sequence[RunSkill]) -> tuple[str, RunSkill | None]:
    """`text` as the session should get it, and the skill it runs as /name, if any.

    Claude Code treats a prompt starting with "/" as a command: one of the run's
    skills, but also its own (/clear, /compact, bundled skills...). Only /name for
    a skill this run has stays a command; anything else goes as plain text (a
    leading space keeps it from being read as a command).
    """
    match = _SLASH.match(text)
    if not match:
        return text, None
    skill = next((s for s in skills if s.name == match[1] and s.user_invocable), None)
    return (text, skill) if skill else (f" {text}", None)


def skill_options(
    skills: Sequence[RunSkill], on_use: Callable[[str, Trigger], None]
) -> dict[str, Any]:
    """ClaudeAgentOptions fields for a run with these skills; `on_use` hears each one Claude picks."""

    async def picked(
        input_data: HookInput, _tool_use_id: str | None, _context: HookContext
    ) -> HookJSONOutput:
        tool_input = input_data.get("tool_input")
        name = tool_input.get("skill") if isinstance(tool_input, dict) else None
        if isinstance(name, str):
            on_use(name, "model")
        return {}

    return {
        # Only the run folder's .claude/: never this server's ~/.claude settings or skills.
        "setting_sources": ["project"],
        "skills": [s.name for s in skills],
        "settings": json.dumps(
            {
                "skillOverrides": {
                    s.name: "on" if s.mode == "auto" else "user-invocable-only" for s in skills
                },
                "disableSkillShellExecution": True,
                # The project settings are only for the skills: no CLAUDE.md or
                # rules are read from the run folder or below, where a script or
                # another member's file could have put them.
                "claudeMdExcludes": ["**"],
            }
        ),
        "pre_tool_use": HookMatcher(matcher="Skill", hooks=[picked]),
    }
