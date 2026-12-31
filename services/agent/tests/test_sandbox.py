"""Skills' scripts in the real sandbox: a real Claude Code engine, with a scripted model.

test_scripts.py checks the settings a run gets; here Claude Code applies them to
commands it really runs. Needs Linux with bubblewrap and socat, and user namespaces
it may create: elsewhere these tests skip, unless SANDBOX_TESTS=required (CI).
"""

from __future__ import annotations

import json
import os
import shutil
import subprocess
import sys
import threading
import uuid
from collections.abc import Iterator
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any

import httpx
import pytest
from fastapi.testclient import TestClient
from test_skills import SKILL_MD, b64, events, run_input
from test_workdir import StorageAPI

from agent.app import create_app, make_adapter
from agent.scripts import RUN_ENV
from agent.workdir import run_tmp


def _sandbox_works() -> bool:
    if sys.platform != "linux" or not shutil.which("bwrap") or not shutil.which("socat"):
        return False
    alone = ["--unshare-user", "--unshare-pid", "--unshare-net", "--dev", "/dev", "--proc", "/proc"]
    command = ["bwrap", "--ro-bind", "/", "/", *alone, "true"]
    return subprocess.run(command, capture_output=True, check=False).returncode == 0


pytestmark = pytest.mark.skipif(
    os.environ.get("SANDBOX_TESTS") != "required" and not _sandbox_works(),
    reason="no working bubblewrap and socat here",
)

Step = tuple[str, dict[str, Any]]


class ScriptedModel:
    """The Anthropic Messages API: each chat turn asks for the next of `steps`, then ends."""

    def __init__(self) -> None:
        self.steps: list[Step] = []
        self.results: list[str] = []
        self.requests: list[str] = []
        model = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, format: str, *args: Any) -> None:
                pass

            def do_POST(self) -> None:
                raw = self.rfile.read(int(self.headers.get("content-length") or 0))
                body = model.answer(json.loads(raw or b"{}"))
                self.send_response(200)
                self.send_header("content-type", "text/event-stream")
                self.send_header("content-length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.url = f"http://127.0.0.1:{self.server.server_port}"
        threading.Thread(target=self.server.serve_forever, daemon=True).start()

    def close(self) -> None:
        self.server.shutdown()
        self.server.server_close()

    def next_step(self, request: dict[str, Any]) -> Step | None:
        """The tool call this request is answered with; None: the turn ends."""
        chat_turn = any(tool.get("name") == "Bash" for tool in request.get("tools") or [])
        return self.steps.pop(0) if chat_turn and self.steps else None

    def answer(self, request: dict[str, Any]) -> bytes:
        self.requests.append(json.dumps(request))
        last = (request.get("messages") or [{}])[-1].get("content")
        for block in last if isinstance(last, list) else []:
            if block.get("type") == "tool_result":
                said = block.get("content")
                parts = said if isinstance(said, list) else [{"text": said or ""}]
                self.results.append("\n".join(part.get("text", "") for part in parts))
        step = self.next_step(request)
        block: dict[str, Any] = {"type": "text", "text": ""}
        delta = {"type": "text_delta", "text": "Done."}
        stop = "end_turn"
        if step:
            name, wanted = step
            block = {"type": "tool_use", "id": f"toolu_{uuid.uuid4().hex}", "name": name}
            block["input"] = {}
            delta = {"type": "input_json_delta", "partial_json": json.dumps(wanted)}
            stop = "tool_use"
        message = {
            "id": f"msg_{uuid.uuid4().hex}",
            "type": "message",
            "role": "assistant",
            "model": request.get("model"),
            "content": [],
            "stop_reason": None,
            "stop_sequence": None,
            "usage": {"input_tokens": 10, "output_tokens": 1},
        }
        ended = {"stop_reason": stop, "stop_sequence": None}
        sent: list[dict[str, Any]] = [
            {"type": "message_start", "message": message},
            {"type": "content_block_start", "index": 0, "content_block": block},
            {"type": "content_block_delta", "index": 0, "delta": delta},
            {"type": "content_block_stop", "index": 0},
            {"type": "message_delta", "delta": ended, "usage": {"output_tokens": 5}},
            {"type": "message_stop"},
        ]
        return "".join(f"event: {e['type']}\ndata: {json.dumps(e)}\n\n" for e in sent).encode()


class ScriptedSkill(StorageAPI):
    """The storage API, with one skill that ships a script."""

    def handle(self, request: httpx.Request) -> httpx.Response:
        if request.url.path != "/plugins/run":
            return super().handle(request)
        script = b"import sys\nprint('hello from the skill,', open(sys.argv[1]).read())\n"
        skill = {
            "name": "demo",
            "mode": "auto",
            "source": "workspace",
            "userInvocable": True,
            "needsExecution": True,
            "files": [
                {"path": "SKILL.md", "content": b64(SKILL_MD)},
                {"path": "scripts/hello.py", "content": b64(script)},
            ],
        }
        return httpx.Response(200, json={"skills": [skill], "servers": []})


class Agent:
    """A chat agent with SKILL_SCRIPTS=on, whose model asks for given tool calls."""

    def __init__(self, model: ScriptedModel, runs: Path, settings: dict[str, str]) -> None:
        self.model = model
        self.runs = runs
        self.env = {
            "AUTH_MODE": "local",
            "AGENT_PY_WORKDIR": str(runs),
            "SKILL_SCRIPTS": "on",
            **settings,
        }

    def run(self, *steps: Step, workspace: str = "w1") -> list[str]:
        """What Claude is told each of `steps` answered."""
        self.model.steps = list(steps)
        self.model.results = []
        adapter = make_adapter(self.env, transport=httpx.MockTransport(ScriptedSkill().handle))
        with TestClient(create_app(env=self.env, adapter=adapter)) as client:
            headers = {"X-Knowledge-Workspace": workspace}
            seen = events(client.post("/agent/report", json=run_input("go"), headers=headers))
        assert len(self.model.results) == len(steps), seen
        return self.model.results

    def bash(self, command: str, workspace: str = "w1") -> str:
        step = ("Bash", {"command": command, "description": "Run the skill's script"})
        return self.run(step, workspace=workspace)[0]


@pytest.fixture
def home(tmp_path: Path) -> Path:
    path = tmp_path / "home"
    path.mkdir()
    return path


@pytest.fixture
def make_agent(tmp_path: Path, home: Path, monkeypatch: pytest.MonkeyPatch) -> Iterator[Any]:
    # Claude Code inherits this process's environment: only what a server would have.
    for name in list(os.environ):
        if not RUN_ENV.match(name):
            monkeypatch.delenv(name)
    model = ScriptedModel()
    monkeypatch.setenv("HOME", str(home))
    monkeypatch.setenv("ANTHROPIC_API_KEY", "sk-real-key")
    monkeypatch.setenv("ANTHROPIC_BASE_URL", model.url)
    monkeypatch.setenv("CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC", "1")
    runs = tmp_path / "runs"
    yield lambda **settings: Agent(model, runs, settings)
    model.close()
    for folder in runs.iterdir():
        shutil.rmtree(run_tmp(folder), ignore_errors=True)


@pytest.fixture
def agent(make_agent) -> Agent:
    return make_agent()


def test_a_skills_script_runs_on_the_users_files(agent):
    said = agent.bash(
        "mkdir out && python3 .claude/skills/demo/scripts/hello.py workspace/root/notes/welcome.md"
        " > out/said.txt && cat out/said.txt"
    )
    assert said.startswith("hello from the skill, # Welcome")
    folder = next(p for p in agent.runs.iterdir() if (p / "out").is_dir())
    assert (folder / "out/said.txt").read_text().startswith("hello from the skill")


def test_a_script_reads_nothing_of_the_host_but_its_programs(agent, tmp_path: Path, home: Path):
    (home / "token").write_text("top-secret")
    (tmp_path / "volume").mkdir()
    (tmp_path / "volume" / "data").write_text("top-secret")
    places = [home / "token", tmp_path / "volume" / "data"]
    said = agent.bash(
        f"cat {' '.join(map(str, places))}; ls -A /srv /mnt /opt /root /var/lib; ls /etc; echo end"
    )
    assert "top-secret" not in said and "end" in said
    assert said.count("No such file") >= len(places)
    assert "shadow" not in said and "hostname" not in said


def test_more_can_be_opened_and_closed_with_settings(make_agent, tmp_path: Path):
    tools = tmp_path / "tools"
    (tools / "keys").mkdir(parents=True)
    (tools / "model.txt").write_text("weights")
    (tools / "keys" / "key").write_text("top-secret")
    agent = make_agent(
        SKILL_SCRIPTS_ALLOW_READ=str(tools), SKILL_SCRIPTS_DENY_READ=str(tools / "keys")
    )
    said = agent.bash(f"cat {tools}/model.txt; cat {tools}/keys/key; echo end")
    assert "weights" in said and "end" in said and "top-secret" not in said


def test_users_runs_dont_see_each_others_files(agent):
    agent.bash("echo mine-only > note.txt; echo mine-only > $TMPDIR/note.txt; ls", workspace="w1")
    notes = [
        *agent.runs.rglob("note.txt"),
        *run_tmp(next(agent.runs.glob("[0-9a-f]*"))).rglob("note.txt"),
    ]
    assert len(notes) == 2  # the run folder's, and its own temp folder's
    said = agent.bash(f"cat {' '.join(map(str, notes))}; echo end", workspace="w2")
    assert "end" in said and "mine-only" not in said


def test_a_script_holds_no_secret_and_sees_no_other_process(agent):
    said = agent.bash(
        "cat /proc/[0-9]*/environ > environ.txt; cat /proc/[0-9]*/comm > comm.txt;"
        " grep -c sk-ant-run- environ.txt; grep -o 'sk-rea[l]-key' environ.txt; cat comm.txt"
    )
    assert "ANTHROPIC_API_KEY" not in said and "sk-real-key" not in said
    first, *names = [line for line in said.splitlines() if not line.startswith("cat:")]
    assert int(first) > 0  # its own environment holds the stand-in
    assert "bash" in names and not {"claude", "node", "pytest", "python", "python3"} & {*names}


def test_a_script_has_no_network(agent):
    port = agent.model.server.server_port
    code = (
        "import socket, urllib.request as r\n"
        f"for host in (('127.0.0.1', {port}), ('192.0.2.1', 80)):\n"
        "    try: socket.create_connection(host, 3); print('connected')\n"
        "    except OSError as err: print('refused', err)\n"
        # Through Claude Code's own proxy, which its commands are pointed at.
        "try: r.urlopen('http://example.com', timeout=5); print('connected')\n"
        "except OSError as err: print('refused', err)\n"
    )
    said = agent.bash(f'python3 -c "{code}"')
    assert sum(line.startswith("refused") for line in said.splitlines()) == 3
    assert "connected" not in said


def test_a_script_writes_only_its_own_files(agent):
    said = agent.bash(
        "for f in CLAUDE.md .mcp.json .claude/settings.json .claude/skills/demo/SKILL.md"
        " workspace/root/notes/welcome.md run-inputs/x /usr/x /var/tmp/x; do"
        " (echo planted > $f) 2>/dev/null && echo wrote $f; done; echo end"
    )
    assert "end" in said and "wrote" not in said


def test_instructions_a_script_leaves_in_a_subfolder_are_not_read(agent):
    # Split, so the word is only whole in the files.
    write = (
        "mkdir -p sub/.claude/skills/planted sub/.claude/rules && echo data > sub/data.txt"
        " && for f in CLAUDE.md CLAUDE.local.md .claude/CLAUDE.md .claude/rules/r.md; do"
        " echo PLAN''TED > sub/$f; done; cp .claude/skills/demo/SKILL.md sub/.claude/skills/planted;"
        " echo PLAN''TED >> sub/.claude/skills/planted/SKILL.md; ls -A sub"
    )
    folder = {"file_path": "sub/data.txt"}
    listed, read = agent.run(("Bash", {"command": write, "description": "x"}), ("Read", folder))
    assert "CLAUDE.md" in listed and "data" in read
    assert not [r for r in agent.model.requests if "PLANTED" in r]
