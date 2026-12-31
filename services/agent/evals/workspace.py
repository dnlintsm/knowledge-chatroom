"""The workspace the test runs work in: its plugins, files and MCP servers, without a database.

`TestApi` answers the storage API's calls a run makes, as `services/api` would, from the
plugin folders and `workspace/`. The MCP servers are the repository's own, started for the
test, so Claude reads their real tool descriptions. No tool of theirs is ever run
(runner.py stops a run at its first pick).
"""

from __future__ import annotations

import base64
import contextlib
import hashlib
import json
import mimetypes
import os
import socket
import subprocess
import sys
import tempfile
import time
from collections.abc import Generator, Iterable, Mapping, Sequence
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

import httpx

from .cases import HERE

REPO = HERE.parents[2]
# The built-in plugins, the sample Python agent's skill, and the plugins that stand in for a
# team's own agents.
PLUGINS = (
    REPO / "services/api/plugins",
    REPO / "examples/python-agent/skills",
    HERE / "plugins",
)
FILES = HERE / "workspace"
# What the app sends with every run: the words over its context, and its question card tool.
BROWSER: dict[str, Any] = json.loads((HERE / "browser.json").read_text(encoding="utf-8"))
WRITTEN_AT = "2026-01-05T09:00:00.000Z"


@dataclass(frozen=True)
class Server:
    """One of the repository's MCP servers, and the settings that place it on a port."""

    name: str
    module: str
    port_setting: str
    folder: Path


SERVERS = (
    Server("papers", "papers_mcp.server", "PAPERS_PORT", REPO / "services/papers-mcp"),
    Server("lab", "lab_tools.server", "LAB_TOOLS_PORT", REPO / "services/lab-tools"),
)


def front_matter(text: str) -> dict[str, str]:
    """The simple `key: value` lines between the first two `---` of a SKILL.md."""
    lines = text.splitlines()
    if not lines or lines[0].strip() != "---":
        return {}
    fields = {}
    for line in lines[1:]:
        if line.strip() == "---":
            return fields
        key, colon, value = line.partition(":")
        if colon and not key.startswith((" ", "\t")):
            fields[key.strip()] = value.strip().strip("\"'")
    return {}


def read_skills(folders: Iterable[Path]) -> list[dict[str, Any]]:
    """Every skill under these folders, as GET /plugins/run gives it. ValueError for a repeated name."""
    skills: dict[str, dict[str, Any]] = {}
    for folder in folders:
        if not folder.is_dir():
            raise ValueError(f"{folder} is not a folder")
        for file in sorted(folder.rglob("SKILL.md")):
            meta = front_matter(file.read_text(encoding="utf-8"))
            name = meta.get("name") or file.parent.name
            if name in skills:
                raise ValueError(f"two skills are named {name}")
            manual = meta.get("disable-model-invocation", "").lower() == "true"
            skills[name] = {
                "name": name,
                "mode": "manual" if manual else "auto",
                "source": "workspace",
                "userInvocable": True,
                "needsExecution": False,
                "files": [
                    {
                        "path": f.relative_to(file.parent).as_posix(),
                        "content": base64.b64encode(f.read_bytes()).decode(),
                    }
                    for f in sorted(file.parent.rglob("*"))
                    if f.is_file()
                ],
            }
    return list(skills.values())


@dataclass
class TestApi:
    """The storage API a run calls, over httpx.MockTransport: reads only."""

    __test__ = False  # not a test class, whatever pytest makes of its name

    skills: Sequence[dict[str, Any]]
    # name -> URL.
    servers: Mapping[str, str] = field(default_factory=dict)
    root: Path = FILES

    def files(self) -> dict[str, bytes]:
        return {
            f.relative_to(self.root).as_posix(): f.read_bytes()
            for f in sorted(self.root.rglob("*"))
            if f.is_file()
        }

    def handle(self, request: httpx.Request) -> httpx.Response:
        route = (request.method, request.url.path)
        match route:
            case ("GET", "/plugins/run"):
                return httpx.Response(
                    200, json={"skills": list(self.skills), "servers": self._servers()}
                )
            case ("GET", "/access"):
                return httpx.Response(200, json={"me": {"id": "local"}})
            case ("GET", "/nodes"):
                return httpx.Response(200, json={"types": [], "nodes": [], "rootRole": "editor"})
            case ("GET", "/experiments"):
                return httpx.Response(200, json={"experiments": []})
            case ("GET", "/search"):
                return httpx.Response(200, json={"results": []})
            case ("GET", "/files"):
                return httpx.Response(200, json={"files": [*map(_info, self.files().items())]})
            case ("GET", path) if path.startswith("/files/"):
                data = self.files().get(path.removeprefix("/files/"))
                if data is not None:
                    return httpx.Response(200, content=data)
            case ("POST", "/skills/used"):
                return httpx.Response(204)
        return httpx.Response(404, json={"error": "Not found"})

    def _servers(self) -> list[dict[str, Any]]:
        return [
            {
                "name": name,
                "plugin": f"deployment:{name}",
                "mode": "auto",
                "chipOn": False,
                "access": [],
                "label": None,
                "chip": None,
                "config": {"type": "http", "url": url},
            }
            for name, url in self.servers.items()
        ]


def _info(item: tuple[str, bytes]) -> dict[str, Any]:
    path, data = item
    return {
        "path": path,
        "kind": "upload" if path.startswith("uploads/") else "note",
        "mime": mimetypes.guess_type(path)[0] or "text/plain",
        "size": len(data),
        "sha256": hashlib.sha256(data).hexdigest(),
        "author": "user",
        "updatedAt": WRITTEN_AT,
    }


@contextlib.contextmanager
def running_servers(servers: Iterable[Server] = SERVERS) -> Generator[dict[str, str]]:
    """Starts the MCP servers on free ports of 127.0.0.1; name -> URL, until it is left."""
    # Not this process's environment: a server needs none of its keys.
    env = {k: os.environ[k] for k in ("PATH", "HOME", "LANG") if k in os.environ}
    started: list[subprocess.Popen[bytes]] = []
    urls: dict[str, str] = {}
    with tempfile.TemporaryDirectory(prefix="routing-servers-") as logs:
        try:
            for server in servers:
                port = _free_port()
                log = Path(logs, server.name)
                with log.open("wb") as said:
                    process = subprocess.Popen(
                        [sys.executable, "-m", server.module],
                        cwd=server.folder,
                        env={**env, "AUTH_MODE": "local", server.port_setting: str(port)},
                        stdout=said,
                        stderr=said,
                    )
                started.append(process)
                _wait_for(server, process, port, log)
                urls[server.name] = f"http://127.0.0.1:{port}/mcp"
            yield urls
        finally:
            for process in started:
                process.terminate()
            for process in started:
                process.wait()


def _free_port() -> int:
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        return sock.getsockname()[1]


def _wait_for(server: Server, process: subprocess.Popen[bytes], port: int, log: Path) -> None:
    until = time.monotonic() + 30
    while time.monotonic() < until:
        if process.poll() is not None:
            said = log.read_text(errors="replace").strip().splitlines() or ["no message"]
            raise OSError(
                f"the {server.name} MCP server didn't start: {said[-1]} "
                "(run `uv sync --all-packages` first)"
            )
        with contextlib.suppress(OSError), socket.create_connection(("127.0.0.1", port), 1):
            return
        time.sleep(0.05)
    raise OSError(f"the {server.name} MCP server didn't answer")


def numbered(text: str) -> str:
    """Each line with its number and a tab, as the app sends the open file (file-refs.ts)."""
    lines = text.splitlines()
    if text.endswith("\n"):
        lines.append("")
    width = len(str(len(lines)))
    return "\n".join(f"{i:>{width}}\t{line}" for i, line in enumerate(lines, 1))


def app_context(files: Mapping[str, bytes], opened: str | None) -> list[dict[str, str]]:
    """The app's context entry (agent-bridge.tsx) for a user at the workspace root."""
    listed = [_info(item) for item in files.items()]
    open_file = None
    if opened:
        open_file = {
            "path": opened,
            "kind": next(f["kind"] for f in listed if f["path"] == opened),
            "content": numbered(files[opened].decode()),
            "truncated": False,
        }
    value = {
        "currentNode": None,
        "currentExperiment": None,
        "openFile": open_file,
        "openSkill": None,
        "openPlugin": None,
        "selection": None,
        "selectionTruncated": False,
        "files": [{"path": f["path"], "kind": f["kind"], "by": f["author"]} for f in listed],
    }
    return [
        {"description": BROWSER["context"], "value": json.dumps(value, ensure_ascii=False)},
    ]
