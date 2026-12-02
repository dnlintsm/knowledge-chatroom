"""Plugins (plugin_catalog.py): built-in plugin folders, and how GET /plugins groups skills and MCP servers."""

from __future__ import annotations

import json
import os
from dataclasses import replace
from pathlib import Path

import pytest
from support import ALICE, BOB, SECRET, URL, Client, join, storage_token
from test_files import s3

from api.plugin_catalog import builtin_plugins, catalog, parse_manifest
from api.skill_catalog import SkillFile, describe, skill_from_files
from api.tools import ExternalServer, ToolsSettings, ToolUi

pytestmark = [pytest.mark.anyio]
needs_storage = pytest.mark.skipif(
    not URL or not os.environ.get("S3_ENDPOINT"),
    reason="TEST_DATABASE_URL and S3_ENDPOINT are not set",
)


def md(name: str) -> bytes:
    return f"---\nname: {name}\ndescription: The {name} skill\n---\n\nDo it.\n".encode()


def write_plugin(root: Path, folder: str, manifest: object, skills: list[str]) -> None:
    (root / folder / ".claude-plugin").mkdir(parents=True)
    (root / folder / ".claude-plugin" / "plugin.json").write_text(json.dumps(manifest))
    for name in skills:
        (root / folder / "skills" / name).mkdir(parents=True)
        (root / folder / "skills" / name / "SKILL.md").write_bytes(md(name))


def server(label: str | None = None, mode: str = "auto") -> ExternalServer:
    ui = (
        ToolUi(label=label, chip=label, description=None, icon=None, mode=mode, tools=())
        if label
        else None
    )
    return ExternalServer(type="http", url="http://lab.invalid/mcp", ui=ui)


def test_manifests():
    assert parse_manifest(
        {"name": "papers", "chatroom": {"servers": {"papers": {}}}}, "x"
    ).servers == ("papers",)
    # The folder names a plugin whose plugin.json doesn't.
    assert parse_manifest({}, "notes").name == "notes"
    for bad, why in [
        ([], "must be an object"),
        ({"name": "Papers"}, "name must be"),
        ({"description": 3}, "description must be"),
        ({"version": 1}, "version must be"),
        ({"chatroom": []}, "chatroom must be"),
        # A plugin only names servers; it can't bring a URL (or ask for tokens).
        ({"chatroom": {"servers": {"evil": {"url": "http://evil.invalid/mcp"}}}}, "can't define"),
        ({"chatroom": {"servers": {"no spaces": {}}}}, "can't define"),
    ]:
        with pytest.raises(ValueError, match=why):
            parse_manifest(bad, "x")


def test_built_in_plugin_folders(tmp_path: Path, caplog: pytest.LogCaptureFixture):
    write_plugin(tmp_path, "b-notes", {"name": "notes", "description": "Notes"}, ["tidy", "jot"])
    write_plugin(tmp_path, "a-first", {"name": "first"}, ["tidy"])
    write_plugin(tmp_path, "c-broken", {"name": "Broken"}, ["lost"])
    write_plugin(tmp_path, "d-twin", {"name": "notes"}, ["twin"])
    (tmp_path / "e-no-manifest" / "skills" / "orphan").mkdir(parents=True)
    plugins, skills = builtin_plugins(tmp_path)
    assert [p.name for p in plugins] == ["first", "notes"]
    # The first plugin (by folder) keeps a skill name both ship.
    assert [(s.name, s.plugin, s.source) for s in skills] == [
        ("tidy", "first", "builtin"),
        ("jot", "notes", "builtin"),
    ]
    logged = caplog.text
    assert "c-broken" in logged and "d-twin" in logged and "e-no-manifest" in logged
    assert builtin_plugins(tmp_path / "missing") == ([], [])


def test_the_catalog_groups_skills_and_servers():
    def skill(name: str, source: str, plugin: str | None = None, hub: dict | None = None):
        found = skill_from_files(name, [SkillFile("SKILL.md", md(name))], source, None)
        assert found is not None
        found = found.with_hub(name, hub) if hub else found
        return found if plugin is None else replace(found, plugin=plugin)

    manifests = [
        parse_manifest({"name": "papers", "description": "Find papers", "chatroom": {"servers": {"papers": {}}}}, "papers"),
        parse_manifest({"name": "tldr", "description": "Summaries"}, "tldr"),
        parse_manifest({"name": "shadowed"}, "shadowed"),
    ]  # fmt: skip
    skills = [
        skill("paper-search", "builtin", "papers"),
        skill("tldr", "builtin", "tldr"),
        # A workspace skill of the same name hid "shadowed"'s only skill (merge_skills).
        skill("shadowed", "workspace"),
        skill("tidy", "workspace"),
        skill("report", "hub", hub={"version": 3}),
    ]
    plugins = catalog(manifests, skills, {"lab": server("Lab tools", "manual"), "quiet": server()})
    assert [(p["id"], p["skills"]) for p in plugins] == [
        ("builtin:papers", ["paper-search"]),
        ("builtin:tldr", ["tldr"]),
        ("deployment:lab", []),
        ("deployment:quiet", []),
        ("hub:report", ["report"]),
        ("workspace:skills", ["shadowed", "tidy"]),
    ]
    by_id = {p["id"]: p for p in plugins}
    # MCP_SERVERS has no "papers": the plugin says its server isn't there.
    assert by_id["builtin:papers"]["servers"] == [
        {"name": "papers", "configured": False, "label": None, "chip": None, "mode": None}
    ]
    assert by_id["deployment:lab"]["title"] == "Lab tools"
    assert by_id["deployment:lab"]["servers"][0]["mode"] == "manual"
    assert by_id["deployment:quiet"]["servers"][0]["mode"] is None  # not in the "+" menu
    assert (by_id["hub:report"]["version"], by_id["hub:report"]["source"]) == ("3", "hub")
    assert by_id["workspace:skills"]["title"] == "Workspace skills"

    # A server a built-in plugin names belongs to that plugin, not one of its own.
    with_papers = catalog(manifests, skills, {"papers": server("Search papers")})
    papers = next(p for p in with_papers if p["id"] == "builtin:papers")
    assert papers["servers"][0]["configured"] and papers["servers"][0]["chip"] == "Search papers"
    assert not any(p["id"] == "deployment:papers" for p in with_papers)

    # Each skill names its plugin.
    assert [describe(s)["plugin"] for s in skills] == [
        "builtin:papers",
        "builtin:tldr",
        "workspace:skills",
        "workspace:skills",
        "hub:report",
    ]


@needs_storage
async def test_plugins_route(database):
    tools = ToolsSettings(servers={"lab": server("Lab tools")})
    async with Client(database, SECRET, s3=s3(), tools=tools) as (api, _app):
        md_tidy = md("tidy")
        assert (
            await api.put("/files/skills/tidy/SKILL.md", headers=ALICE, content=md_tidy)
        ).status_code == 200
        await join(api, ALICE, BOB)  # Bob joins, with no role at the root
        listed = await api.get("/plugins", headers=ALICE)
        assert listed.status_code == 200, listed.text
        assert listed.headers["cache-control"] == "no-store"
        plugins = {p["id"]: p for p in listed.json()["plugins"]}
        assert plugins["builtin:papers"]["skills"] == ["paper-search"]
        assert not plugins["builtin:papers"]["servers"][0]["configured"]
        assert plugins["deployment:lab"]["servers"][0]["configured"]
        assert plugins["workspace:skills"]["skills"] == ["tidy"]
        skills = (await api.get("/skills", headers=ALICE)).json()["skills"]
        assert next(s for s in skills if s["name"] == "tidy")["plugin"] == "workspace:skills"
        # Bob can't read the root, so he has no workspace skills.
        assert "workspace:skills" not in {
            p["id"] for p in (await api.get("/plugins", headers=BOB)).json()["plugins"]
        }

        for answer, expected in [
            (await api.get("/plugins", headers={}), (401, {"error": "Sign in first"})),
            (await api.get("/plugins", headers=storage_token("kc|alice")), (401, {"error": "Sign in first"})),
            (await api.post("/plugins", headers=ALICE), (405, {"error": "Method not allowed"})),
            (await api.get("/plugins/papers", headers=ALICE), (404, {"error": "Not found"})),
        ]:  # fmt: skip
            assert (answer.status_code, answer.json()) == expected, answer.request.url
