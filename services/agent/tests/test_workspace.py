"""The workspace tools against a fake storage API (httpx.MockTransport).

These pin the requests they make and what Claude gets back.
"""

from __future__ import annotations

import asyncio
import json
from typing import Any

import httpx
import pytest

from agent.text import EditError, apply_edit, read_lines
from agent.workspace import Storage, WorkspaceError, file_route, file_tools, format_tree

NODE = "6d0e0000-0000-0000-0000-000000000001"


class FakeStorage:
    """Answers the storage API's routes from a dict of files; records each request."""

    def __init__(self) -> None:
        self.files: dict[str, tuple[bytes, str]] = {}
        self.requests: list[httpx.Request] = []
        self.proposals: list[dict[str, Any]] = []
        self.experiments: list[dict[str, Any]] = []
        self.threads: list[dict[str, Any]] = []

    def handle(self, request: httpx.Request) -> httpx.Response:
        self.requests.append(request)
        path = request.url.path
        if path == "/access":
            return httpx.Response(200, json={"me": {"id": "u1"}, "rootRole": "owner"})
        if path == "/experiments" and request.method == "GET":
            return httpx.Response(200, json={"experiments": self.experiments})
        if path == "/proposals" and request.method == "GET":
            return httpx.Response(200, json={"proposals": self.proposals})
        if path.startswith("/experiments/") and path.endswith("/comments"):
            if request.method != "GET":
                return httpx.Response(403, json={"error": "Claude doesn't write comments"})
            return httpx.Response(200, json={"open": True, "threads": self.threads})
        if path.startswith("/experiments/") and path.count("/") == 2 and request.method == "GET":
            return httpx.Response(200, json={"id": path.split("/")[2], "nodeId": NODE})
        if path.startswith("/comments/") and path.endswith("/conclusion"):
            body = json.loads(request.content)
            name = body.get("path") or "conclusions/Etch.md"
            return httpx.Response(201, json={"path": name, "node": NODE, "isNew": True})
        if path.startswith("/proposals/") and path.endswith("/content"):
            return httpx.Response(
                200, content=b"RF 40 W\n", headers={"content-type": "text/markdown"}
            )
        if path.startswith("/files/"):
            name = path[len("/files/") :]
            if request.method == "PUT":
                if "propose" in request.url.params:
                    return httpx.Response(
                        201,
                        json={"path": name, "node": request.url.params.get("node"), "isNew": True},
                    )
                self.files[name] = (request.content, "text/markdown")
                return httpx.Response(200, json={"path": name})
            if name not in self.files:
                return httpx.Response(404, json={"error": "File not found"})
            data, mime = self.files[name]
            if mime == "image/png":
                return httpx.Response(302, headers={"location": "https://s3.example/x.png"})
            return httpx.Response(
                200, content=data, headers={"content-type": mime, "etag": f'"sha-{name}"'}
            )
        if path == "/experiments/runs":
            body = json.loads(request.content)
            inputs = [
                {"path": f"inputs/{i['path'].rsplit('/', 1)[-1]}"} for i in body.get("inputs", [])
            ]
            run = {
                "id": "r1",
                "title": body.get("title", "x (rerun)"),
                "state": "running",
                "fileCount": 2,
            }
            return httpx.Response(
                201, json={**run, "provenance": {**body["provenance"], "inputs": inputs}}
            )
        if path.startswith("/experiments/") and path.endswith("/runs"):
            body = json.loads(request.content)
            inputs = [
                {"path": f"inputs/{i['path'].rsplit('/', 1)[-1]}"} for i in body.get("inputs", [])
            ]
            run = {"id": "run-2", "number": 2, "state": "running", "params": body.get("params", {})}
            return httpx.Response(
                201, json={**run, "provenance": {**body["provenance"], "inputs": inputs}}
            )
        if path.startswith("/runs/") and path.endswith("/finish"):
            body = json.loads(request.content)
            return httpx.Response(
                200,
                json={
                    "id": path.split("/")[2],
                    "number": 2,
                    "experimentId": "e1",
                    "state": body["state"],
                    "results": body["results"],
                    "fileCount": 3,
                },
            )
        if path.endswith("/finish"):
            body = json.loads(request.content)
            return httpx.Response(
                200,
                json={"id": path.split("/")[2], "state": body["state"], "results": body["results"]},
            )
        return httpx.Response(500, json={"error": f"unexpected {request.method} {path}"})


@pytest.fixture
def api() -> FakeStorage:
    return FakeStorage()


def tools_for(api: FakeStorage, token: str | None = "tok") -> dict[str, Any]:
    storage = Storage("http://storage.test", token, transport=httpx.MockTransport(api.handle))
    return {t.name: t for t in file_tools(lambda: storage, {"chat": "chat-1", "model": "claude-x"})}


def call(api: FakeStorage, name: str, token: str | None = "tok", **args: Any) -> tuple[str, bool]:
    result = asyncio.run(tools_for(api, token)[name].handler(args))
    return "\n".join(c["text"] for c in result["content"]), bool(result.get("is_error"))


def test_the_tools_have_the_typescript_agents_names(api):
    assert sorted(tools_for(api)) == sorted(
        [
            "list_nodes",
            "create_node",
            "list_files",
            "read_file",
            "search_files",
            "write_file",
            "edit_file",
            "list_experiments",
            "create_experiment",
            "start_run",
            "finish_run",
            "set_experiment_results",
            "update_experiment",
            "propose_experiment",
            "list_comments",
            "propose_conclusion",
        ]
    )


def test_each_call_carries_the_runs_storage_token(api):
    call(api, "write_file", path="notes/a.md", content="hi")
    assert api.requests[-1].headers["x-knowledge-storage"] == "tok"
    call(api, "write_file", token=None, path="notes/a.md", content="hi")
    assert "x-knowledge-storage" not in api.requests[-1].headers
    assert "x-knowledge-workspace" not in api.requests[-1].headers


def test_each_call_names_the_runs_workspace_with_or_without_a_token(api):
    ws = "11111111-2222-4333-8444-555555555555"
    for token in ("tok", None):
        storage = Storage(
            "http://storage.test", token, transport=httpx.MockTransport(api.handle), workspace=ws
        )
        tools = {t.name: t for t in file_tools(lambda s=storage: s, {"chat": "chat-1"})}
        asyncio.run(tools["write_file"].handler({"path": "notes/a.md", "content": "hi"}))
        assert api.requests[-1].headers["x-knowledge-workspace"] == ws
    # Memory calls send their own token, and the workspace too.
    with pytest.raises(WorkspaceError):  # this fake has no memory
        asyncio.run(storage.call("GET", "/memory/agent", headers={"X-Knowledge-Memory": "m"}))
    assert api.requests[-1].headers["x-knowledge-workspace"] == ws


def test_writes_at_the_root_and_in_an_experiment_change_the_file(api):
    out, failed = call(api, "write_file", path="notes/a.md", content="hello")
    assert not failed and json.loads(out)["ok"] and "proposed" not in out
    call(api, "write_file", path="artifacts/r.md", content="x", node=NODE, experiment="e1")
    request = api.requests[-1]
    assert dict(request.url.params) == {"experiment": "e1"}  # the experiment's, never its node's


def test_writes_in_a_node_and_to_skills_are_proposals(api):
    out, _ = call(api, "write_file", path="notes/r.md", content="x", node=NODE, summary="why")
    assert json.loads(out)["proposed"] is True and "this node" in out
    assert dict(api.requests[-1].url.params) == {"node": NODE, "propose": "", "note": "why"}
    out, _ = call(api, "write_file", path="skills/demo/SKILL.md", content="x")
    assert "the workspace" in out and "propose" in api.requests[-1].url.params
    # A plugin folder holds skills too.
    call(api, "write_file", path="plugins/demo/skills/demo/SKILL.md", content="x")
    assert "propose" in api.requests[-1].url.params


def test_read_file_numbers_lines_and_pages(api):
    api.files["notes/a.md"] = (b"one\ntwo\nthree", "text/markdown")
    assert call(api, "read_file", path="notes/a.md") == (
        "notes/a.md\n1\tone\n2\ttwo\n3\tthree",
        False,
    )
    out, _ = call(api, "read_file", path="notes/a.md", offset=2, limit=1)
    assert out == "notes/a.md (lines 2-2 of 3; continue with offset 3)\n2\ttwo"


def test_read_file_reads_a_past_version_when_given_one(api):
    api.files["inputs/a.csv"] = (b"now", "text/csv")
    call(api, "read_file", path="inputs/a.csv", experiment="r1", version="v1")
    call(api, "read_file", path="inputs/a.csv", experiment="r1")
    named, plain = api.requests[-2:]
    assert dict(named.url.params) == {"experiment": "r1", "version": "v1"}
    assert dict(plain.url.params) == {"experiment": "r1"}


def test_read_file_names_missing_and_binary_files(api):
    assert call(api, "read_file", path="nope.md") == ("No file at nope.md", True)
    api.files["img/a.png"] = (b"", "image/png")
    out, failed = call(api, "read_file", path="img/a.png")
    assert not failed and "Binary file" in out


def test_edit_file_changes_part_of_a_file(api):
    api.files["notes/a.md"] = (b"one\ntwo\nthree\n", "text/markdown")
    out, failed = call(api, "edit_file", path="notes/a.md", oldText="two", newText="2")
    assert not failed
    assert api.files["notes/a.md"][0] == b"one\n2\nthree\n"
    assert "1 replacement" in out and "2\t2" in out


def test_edit_file_builds_on_claudes_own_open_proposal(api):
    api.proposals = [
        {
            "id": "p1",
            "node": NODE,
            "path": "notes/r.md",
            "author": "agent",
            "authorId": "u1",
            "status": "open",
        },
    ]
    out, failed = call(
        api, "edit_file", path="notes/r.md", oldText="40 W", newText="45 W", node=NODE
    )
    assert not failed and "RF 45 W" in out
    assert api.requests[-1].content == b"RF 45 W\n"
    assert "propose" in api.requests[-1].url.params


def test_a_root_skill_edit_builds_only_on_a_root_proposal(api):
    # The same skill path proposed in a node is another proposal, not this one's base.
    api.proposals = [
        {
            "id": "p1",
            "node": NODE,
            "path": "skills/s/SKILL.md",
            "author": "agent",
            "authorId": "u1",
            "status": "open",
        },
    ]
    out, failed = call(api, "edit_file", path="skills/s/SKILL.md", oldText="40 W", newText="45 W")
    assert failed and "No file at skills/s/SKILL.md" in out
    listing = next(r for r in api.requests if r.url.path == "/proposals")
    assert dict(listing.url.params) == {"node": "root", "status": "open"}


def test_edit_file_errors_reach_claude(api):
    assert call(api, "edit_file", path="nope.md", oldText="a", newText="b") == (
        "No file at nope.md. Use write_file to create it.",
        True,
    )
    api.files["notes/a.md"] = (b"x x", "text/markdown")
    out, failed = call(api, "edit_file", path="notes/a.md", oldText="x", newText="y")
    assert failed and "occurs 2 times" in out


def test_storage_refusals_and_outages_reach_claude():
    refuse = Storage(
        "http://storage.test",
        "tok",
        transport=httpx.MockTransport(lambda r: httpx.Response(403, json={"error": "No"})),
    )
    down = Storage(
        "http://storage.test",
        "tok",
        transport=httpx.MockTransport(
            lambda r: (_ for _ in ()).throw(httpx.ConnectError("refused"))
        ),
    )
    for storage, expected in ((refuse, "No"), (down, "unavailable")):
        tool = {t.name: t for t in file_tools(lambda s=storage: s)}["list_nodes"]
        result = asyncio.run(tool.handler({}))
        assert result["is_error"] and expected in result["content"][0]["text"]


def test_create_experiment_starts_a_run_with_its_provenance(api):
    out, failed = call(
        api,
        "create_experiment",
        title="Try 40 W",
        node=NODE,
        inputs=[{"path": "uploads/a.csv"}],
        skill="analysis",
    )
    assert not failed
    assert json.loads(out) == {
        "ok": True,
        "id": "r1",
        "title": "Try 40 W",
        "state": "running",
        "files": 2,
        "inputs": ["inputs/a.csv"],
        "report": "report.md",
    }
    body = json.loads(api.requests[-1].content)
    assert body["nodeId"] == NODE and body["inputs"] == [{"path": "uploads/a.csv"}]
    assert body["provenance"]["chat"] == "chat-1" and body["provenance"]["model"] == "claude-x"
    assert body["provenance"]["skill"] == {"name": "analysis"}
    assert "claudeAgentSdk" in body["provenance"]["tools"]


def test_a_rerun_keeps_the_old_runs_place_unless_told(api):
    call(api, "create_experiment", rerunOf="r0")
    assert "nodeId" not in json.loads(api.requests[-1].content)
    call(api, "create_experiment", title="At the root")
    assert json.loads(api.requests[-1].content)["nodeId"] is None
    assert call(api, "create_experiment") == ("A new run needs a title (or rerunOf).", True)


def test_set_experiment_results_finishes_the_run(api):
    out, failed = call(api, "set_experiment_results", id="r1", results={"yield_pct": 92.5})
    assert not failed and json.loads(out)["state"] == "done"
    assert api.requests[-1].url.path == "/experiments/r1/finish"


def test_start_run_and_finish_run_run_an_experiment_again(api):
    out, failed = call(
        api, "start_run", experiment="e1", params={"rfPower_W": 50}, inputs=[{"path": "a.csv"}]
    )
    assert not failed
    assert json.loads(out) == {
        "ok": True,
        "run": "run-2",
        "number": 2,
        "experiment": "e1",
        "state": "running",
        "params": {"rfPower_W": 50},
        "inputs": ["inputs/a.csv"],
    }
    request = api.requests[-1]
    body = json.loads(request.content)
    assert request.url.path == "/experiments/e1/runs"
    assert body["params"] == {"rfPower_W": 50} and body["provenance"]["chat"] == "chat-1"
    out, failed = call(api, "finish_run", run="run-2", results={"yield_pct": 90})
    assert not failed and json.loads(out) == {
        "ok": True,
        "run": "run-2",
        "number": 2,
        "experiment": "e1",
        "state": "done",
        "results": {"yield_pct": 90},
        "files": 3,
    }
    assert api.requests[-1].url.path == "/runs/run-2/finish"


def test_file_routes_encode_each_segment():
    assert file_route("/notes/a b#1.md") == "/files/notes/a%20b%231.md"


def test_format_tree():
    nodes = [
        {
            "id": "a",
            "parentId": None,
            "name": "Etch",
            "type": "tech",
            "fileCount": 1,
            "role": "editor",
        },
        {"id": "b", "parentId": "a", "name": "M3", "type": "module", "fileCount": 0, "role": None},
    ]
    assert (
        format_tree(nodes)
        == "- Etch [tech] id=a (1 file, editor)\n  - M3 [module] id=b (no access, shown as a path)"
    )


def test_read_lines_cuts_long_lines():
    out = read_lines("a.txt", "x" * 10, max_chars=4)
    assert (
        out
        == "a.txt (lines 1-1 of 1; line 1 cut before column 5; continue with offset 1 column 5)\n1\txxxx"
    )


def test_apply_edit_keeps_crlf_and_reports_lines():
    edit = apply_edit("a\r\nb\r\nc", "b\nc", "B\nC")
    assert edit.content == "a\r\nB\r\nC" and edit.lines == (2, 3)
    with pytest.raises(EditError, match="line numbers"):
        apply_edit("abc", "1\tabc", "x")


def test_list_experiments_says_what_each_latest_run_ran_as(api):
    def experiment(id: str, execution: dict[str, Any] | None) -> dict[str, Any]:
        base = {
            "id": id,
            "nodeId": "n1",
            "title": id,
            "status": "shared",
            "state": "running",
            "authorName": "Alice",
            "access": "reader",
            "hypothesis": "",
            "params": {},
            "results": {},
            "fileCount": 0,
            "forkedAt": None,
        }
        return {**base, "provenance": {"execution": execution} if execution else {}}

    alice = {"id": "u1", "name": "Alice"}
    api.experiments = [
        experiment(
            "by-pipeline",
            {
                "initiatedBy": alice,
                "ranAs": {"kind": "pipeline", "id": "p1", "name": "Nightly import", "hint": "a1b2"},
                "authorizedBy": {"kind": "pipeline-key"},
            },
        ),
        experiment(
            "by-claude", {"initiatedBy": alice, "ranAs": {"kind": "agent", "via": "remote"}}
        ),
        experiment("by-hand", {"initiatedBy": alice, "ranAs": {"kind": "user"}}),
        experiment("before", None),
    ]
    out, error = call(api, "list_experiments")
    assert not error
    ran = {e["id"]: e["ranAs"] for e in json.loads(out)}
    assert ran == {
        "by-pipeline": "Pipeline Nightly import, key …a1b2, for Alice",
        "by-claude": "Claude, for Alice",
        "by-hand": "Alice",
        "before": None,
    }

    storage = Storage("http://storage.test", "tok", transport=httpx.MockTransport(api.handle))
    nova_tools = {
        t.name: t
        for t in file_tools(
            lambda: storage, {"chat": "chat-1", "model": "claude-x"}, assistant_name="Nova"
        )
    }
    assert "Nova" in nova_tools["list_experiments"].description
    nova_result = asyncio.run(nova_tools["list_experiments"].handler({}))
    nova_ran = {
        e["id"]: e["ranAs"]
        for e in json.loads("\n".join(c["text"] for c in nova_result["content"]))
    }
    assert nova_ran["by-claude"] == "Nova, for Alice"


def _comment(id: str, body: str, **more: Any) -> dict[str, Any]:
    return {
        "id": id,
        "author": {"id": "u2", "name": "Bob", "member": True},
        "body": body,
        "createdAt": "2026-11-26T09:00:00Z",
        "editedAt": None,
        "deleted": False,
        "removedBy": None,
        **more,
    }


def test_list_comments_reads_threads_and_keeps_gone_text_gone(api):
    removed = {"id": "u1", "name": "Alice", "member": True}
    api.threads = [
        {
            **_comment("t1", "Why did the rate drop after run 2?", editedAt="2026-11-26T09:05:00Z"),
            "runNumber": 2,
            "resolvedAt": None,
            "conclusions": [
                {"id": "p1", "node": NODE, "path": "conclusions/Etch.md", "status": "open"}
            ],
            "replies": [
                _comment("c2", "Chamber pressure", runNumber=2),
                _comment("c3", "", deleted=True),
                _comment("c4", "", removedBy=removed),
            ],
        }
    ]
    out, error = call(api, "list_comments", experiment="e/1")
    assert not error
    assert api.requests[-1].url.raw_path == b"/experiments/e%2F1/comments"
    thread = json.loads(out)["threads"][0]
    assert thread["run"] == 2 and thread["edited"] is True and thread["resolved"] is False
    assert thread["conclusions"] == [{"path": "conclusions/Etch.md", "status": "open"}]
    assert [r["text"] for r in thread["replies"]] == ["Chamber pressure", "(deleted)", "(removed)"]
    api.threads = []
    assert call(api, "list_comments", experiment="e1") == ("(no comments)", False)


def test_propose_conclusion_proposes_and_says_it_waits(api):
    out, error = call(
        api, "propose_conclusion", experiment="e1", comment="t1", text="Pressure, not power."
    )
    assert not error
    sent = api.requests[-1]
    assert sent.method == "POST" and sent.url.path == "/comments/t1/conclusion"
    assert json.loads(sent.content) == {"text": "Pressure, not power."}
    answer = json.loads(out)
    assert answer["proposed"] is True and "not written yet" in answer["note"]


def test_a_conclusion_section_names_the_version_it_adds_to(api):
    api.files["notes.md"] = (b"# Notes\n", "text/markdown")
    out, error = call(
        api,
        "propose_conclusion",
        experiment="e1",
        comment="t1",
        text="x",
        path="notes.md",
        mode="section",
    )
    assert not error, out
    read = api.requests[-2]
    assert read.url.path == "/files/notes.md" and read.url.params["node"] == NODE
    assert json.loads(api.requests[-1].content) == {
        "text": "x",
        "path": "notes.md",
        "mode": "section",
        "base": "sha-notes.md",
    }
    out, error = call(
        api,
        "propose_conclusion",
        experiment="e1",
        comment="t1",
        text="x",
        path="gone.md",
        mode="section",
    )
    assert error and "No file at gone.md" in out
