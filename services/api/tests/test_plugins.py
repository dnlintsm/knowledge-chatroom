"""Plugins (plugin_catalog.py): built-in plugin folders, and how GET /plugins groups skills and MCP servers."""

from __future__ import annotations

import base64
import io
import json
import os
import zipfile
from dataclasses import replace
from pathlib import Path

import httpx
import pytest
from support import ALICE, BOB, SECRET, URL, Client, join, storage_token
from test_files import s3

from api.app import create_app
from api.config import Settings, settings_from_env
from api.plugin_catalog import (
    AGENT_PLUGIN_MCP_SCHEMA,
    AGENT_PLUGIN_SCHEMA,
    DeclaredServer,
    PluginManifest,
    builtin_plugins,
    catalog,
    declared_servers,
    hub_manifest,
    parse_manifest,
    plugin_files,
    run_servers,
    workspace_plugins,
)
from api.skill_catalog import SkillFile, chosen_mode, describe, skill_from_files, with_plugin
from api.skills_routes import RUN_TOKEN
from api.tools import ExternalServer, TokenExchange, ToolsSettings, ToolUi, servers_from_env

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


# MCP_SERVERS as an operator writes it, with a secret in a variable.
MCP_SERVERS = {
    "mcpServers": {
        "papers": {
            "url": "http://papers:9200/mcp",
            "forwardIdentity": True,
            "storageAccess": True,
            "ui": {"label": "Search papers", "chip": "Papers", "tools": ["search_papers"]},
        },
        "lab": {
            "url": "http://lab:9100/mcp",
            "headers": {"Authorization": "Bearer ${LAB_TOKEN}"},
            "memoryAccess": True,
            "ui": {"label": "Lab tools", "chip": "Lab", "mode": "manual"},
        },
        "local": {"type": "stdio", "command": "python", "args": ["t.py"], "env": {"K": "${K}"}},
    }
}


def configured() -> dict[str, ExternalServer]:
    servers = servers_from_env({"MCP_SERVERS": json.dumps(MCP_SERVERS), "LAB_TOKEN": "s3cret"})
    assert servers is not None
    return servers


RUN_SERVERS = [
    {
        "name": "papers",
        "plugin": "builtin:papers",
        "mode": "auto",
        "access": ["identity", "storage"],
        "chipOn": False,
        "label": "Search papers",
        "chip": "Papers",
        "config": {"type": "http", "url": "http://papers:9200/mcp"},
    },
    {
        "name": "lab",
        "plugin": "deployment:lab",
        "mode": "manual",
        "chipOn": False,
        "access": ["memory"],
        "label": "Lab tools",
        "chip": "Lab",
        # ${VAR} unfilled: the agent fills it from its own environment.
        "config": {
            "type": "http",
            "url": "http://lab:9100/mcp",
            "headers": {"Authorization": "Bearer ${LAB_TOKEN}"},
        },
    },
    {
        "name": "local",
        "plugin": "deployment:local",
        "mode": "auto",
        "chipOn": False,
        "access": [],
        "label": None,
        "chip": None,
        "config": {"type": "stdio", "command": "python", "args": ["t.py"], "env": {"K": "${K}"}},
    },
]


def test_a_runs_servers_keep_their_variables():
    servers = configured()
    # The app's own calls (the "+" menu's buttons) still use the filled-in headers.
    assert servers["lab"].headers == {"Authorization": "Bearer s3cret"}
    papers = manifest_for("papers", ("papers",))
    assert run_servers([papers], servers) == RUN_SERVERS
    # Without a built-in plugin naming it, a server is a plugin of its own.
    assert run_servers([], servers)[0]["plugin"] == "deployment:papers"


def test_a_users_modes_shape_the_runs_servers():
    servers = configured()
    papers = manifest_for("papers", ("papers",))
    layers = {
        # Off for this user: not in the run, and so not in the "+" menu either.
        "builtin:papers": {"workspace": "auto", "user": "off"},
        # Auto in this chat: a manual server's chip is on there.
        "deployment:lab": {"chat": "auto"},
        # The chat's choice wins over the user's.
        "deployment:local": {"user": "off", "chat": "manual"},
    }
    run = {s["name"]: s for s in run_servers([papers], servers, layers)}
    assert list(run) == ["lab", "local"]
    assert (run["lab"]["mode"], run["lab"]["chipOn"]) == ("auto", True)
    assert (run["local"]["mode"], run["local"]["chipOn"]) == ("manual", False)


def test_a_skill_takes_its_plugins_mode_where_it_has_none():
    assert with_plugin(None, None) == {}
    assert with_plugin({"user": "auto"}, {"user": "off", "chat": "manual"}) == {
        "user": "auto",
        "chat": "manual",
    }
    # The most specific level still wins: the plugin off in a chat beats the skill on for you.
    assert chosen_mode(with_plugin({"user": "auto"}, {"chat": "off"})) == "off"
    assert chosen_mode(with_plugin({"workspace": "manual"}, {"user": "off"})) == "off"


def manifest_for(name: str, servers: tuple[str, ...]):
    return parse_manifest({"name": name, "chatroom": {"servers": {s: {} for s in servers}}}, name)


def test_manifests():
    assert parse_manifest(
        {"name": "papers", "chatroom": {"servers": {"papers": {}}}}, "x"
    ).servers == ("papers",)
    asks = parse_manifest(
        {"chatroom": {"servers": {"lab": {"access": ["storage", "identity"]}, "papers": {}}}}, "x"
    )
    assert (asks.servers, asks.access) == (("lab", "papers"), (("lab", ("identity", "storage")),))
    # The folder names a plugin whose plugin.json doesn't.
    assert parse_manifest({}, "notes").name == "notes"
    for bad, why in [
        ([], "must be an object"),
        ({"name": "Papers"}, "name must be"),
        ({"description": 3}, "description must be"),
        ({"version": 1}, "version must be"),
        ({"chatroom": []}, "chatroom must be"),
        # A plugin names servers and may ask for tokens; it can't bring a URL here (.mcp.json does).
        (
            {"chatroom": {"servers": {"evil": {"url": "http://evil.invalid/mcp"}}}},
            "chatroom.servers must",
        ),
        ({"chatroom": {"servers": {"no spaces": {}}}}, "chatroom.servers must"),
        ({"chatroom": {"servers": {"lab": {"access": ["root"]}}}}, "chatroom.servers must"),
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
        {
            "name": "papers",
            "configured": False,
            "label": None,
            "chip": None,
            "mode": None,
            "defaultMode": None,
            "approval": None,
            "url": None,
        }
    ]
    assert by_id["deployment:lab"]["title"] == "Lab tools"
    assert by_id["deployment:lab"]["servers"][0]["mode"] == "manual"
    # Not in the "+" menu: in every run, as before.
    assert by_id["deployment:quiet"]["servers"][0]["mode"] == "auto"
    assert by_id["deployment:quiet"]["servers"][0]["label"] is None
    assert by_id["deployment:quiet"]["userMode"] is None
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


def test_workspace_plugin_folders():
    def manifest(name: str, **more: object) -> bytes:
        return json.dumps({"name": name, **more}).encode()

    files = [
        ("plugins/tidy/.claude-plugin/plugin.json", manifest("tidy", description="Tidy notes", version="1.2.0", chatroom={"servers": {"lab": {}}})),
        ("plugins/tidy/skills/tidy/SKILL.md", md("tidy")),
        ("plugins/tidy/skills/tidy/notes.md", b"Keep it short."),
        ("plugins/tidy/skills/sort/SKILL.md", md("sort")),
        # A skill the workspace's skills/ already has stays there.
        ("plugins/tidy/skills/report/SKILL.md", md("report")),
        ("plugins/tidy/README.md", b"Not a skill."),
        # A second plugin of the same name, one named after skills/, one without a
        # manifest, and one whose manifest doesn't parse: none of them is a plugin.
        ("plugins/tidy-copy/.claude-plugin/plugin.json", manifest("tidy")),
        ("plugins/tidy-copy/skills/copied/SKILL.md", md("copied")),
        ("plugins/mine/.claude-plugin/plugin.json", manifest("skills")),
        ("plugins/mine/skills/mine/SKILL.md", md("mine")),
        ("plugins/loose/skills/loose/SKILL.md", md("loose")),
        ("plugins/broken/.claude-plugin/plugin.json", b"{"),
        ("plugins/broken/skills/broken/SKILL.md", md("broken")),
        # A later plugin can't take a name an earlier one has.
        ("plugins/zz/.claude-plugin/plugin.json", manifest("zz")),
        ("plugins/zz/skills/sort/SKILL.md", md("sort")),
        ("plugins/zz/skills/zz/SKILL.md", md("zz")),
        ("skills/report/SKILL.md", md("report")),
        ("notes/plugins/x/.claude-plugin/plugin.json", manifest("x")),
    ]  # fmt: skip
    manifests, skills = workspace_plugins(files, taken=["report"])
    assert [(m.name, m.description, m.version, m.servers) for m in manifests] == [
        ("tidy", "Tidy notes", "1.2.0", ()),  # its chatroom.servers are not read
        ("zz", "", None, ()),
    ]
    assert [(s.name, s.plugin, s.path, s.source) for s in skills] == [
        ("sort", "tidy", "plugins/tidy/skills/sort/SKILL.md", "workspace"),
        ("tidy", "tidy", "plugins/tidy/skills/tidy/SKILL.md", "workspace"),
        ("zz", "zz", "plugins/zz/skills/zz/SKILL.md", "workspace"),
    ]
    assert [f.path for f in skills[1].files] == ["SKILL.md", "notes.md"]
    assert [describe(s)["plugin"] for s in skills] == ["workspace:tidy"] * 2 + ["workspace:zz"]

    loose = skill_from_files(
        "report", [SkillFile("SKILL.md", md("report"))], "workspace", "skills/report/SKILL.md"
    )
    assert loose is not None
    plugins = catalog([], [loose, *skills], {}, workspace=manifests)
    assert [(p["id"], p["source"], p["skills"], p["servers"]) for p in plugins] == [
        ("workspace:skills", "workspace", ["report"], []),
        ("workspace:tidy", "workspace", ["sort", "tidy"], []),
        ("workspace:zz", "workspace", ["zz"], []),
    ]
    assert (plugins[1]["title"], plugins[1]["description"], plugins[1]["version"]) == (
        "tidy",
        "Tidy notes",
        "1.2.0",
    )


@needs_storage
async def test_plugins_route(database):
    erp = replace(server("ERP"), exchange=TokenExchange("erp-mcp"))
    tools = ToolsSettings(servers={"lab": server("Lab tools"), "erp": erp})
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

        # What a chat run gets: its skills with their plugin, and the deployment's servers.
        run = await api.get("/plugins/run?thread=t1", headers=storage_token("kc|alice", "remote"))
        assert run.status_code == 200, run.text
        tidy = next(s for s in run.json()["skills"] if s["name"] == "tidy")
        assert (tidy["plugin"], tidy["mode"], tidy["source"]) == (
            "workspace:skills",
            "auto",
            "workspace",
        )
        assert tidy["files"] == [
            {"path": "SKILL.md", "content": base64.b64encode(md_tidy).decode()}
        ]
        paper = next(s for s in run.json()["skills"] if s["name"] == "paper-search")
        assert paper["plugin"] == "builtin:papers"
        assert [s["name"] for s in run.json()["servers"]] == ["lab"]
        able = await api.get(
            "/plugins/run?thread=t1&supports=tokenExchange",
            headers=storage_token("kc|alice", "remote"),
        )
        assert [s["name"] for s in able.json()["servers"]] == ["lab", "erp"]
        # /skills/run answers as before, with each skill's plugin too.
        old = await api.get("/skills/run?thread=t1", headers=storage_token("kc|alice", "remote"))
        assert next(s for s in old.json()["skills"] if s["name"] == "tidy") == tidy
        assert "servers" not in old.json()

        for answer, expected in [
            # The servers' URLs and headers are for a chat run's token only: not the
            # browser's sign-in, and not a token an MCP server was given.
            (await api.get("/plugins/run", headers=ALICE), (401, {"error": RUN_TOKEN})),
            (await api.get("/plugins/run", headers=storage_token("kc|alice")), (401, {"error": RUN_TOKEN})),
            (await api.get("/plugins/run", headers={}), (401, {"error": "Sign in first"})),
            (await api.post("/plugins/run", headers=storage_token("kc|alice", "remote")), (401, {"error": "Sign in first"})),
            (await api.post("/plugins/run", headers=ALICE), (405, {"error": "Method not allowed"})),
            (await api.get("/plugins", headers={}), (401, {"error": "Sign in first"})),
            (await api.get("/plugins", headers=storage_token("kc|alice")), (401, {"error": "Sign in first"})),
            (await api.post("/plugins", headers=ALICE), (405, {"error": "Method not allowed"})),
            (await api.get("/plugins/papers", headers=ALICE), (405, {"error": "Method not allowed"})),
            (await api.put("/plugins/papers/x", headers=ALICE, json={"mode": "off"}), (404, {"error": "Not found"})),
        ]:  # fmt: skip
            assert (answer.status_code, answer.json()) == expected, answer.request.url


@needs_storage
async def test_plugin_modes(database):
    tools = ToolsSettings(servers={"lab": server("Lab tools")})
    async with Client(database, SECRET, s3=s3(), tools=tools) as (api, _app):
        assert (
            await api.put("/files/skills/tidy/SKILL.md", headers=ALICE, content=md("tidy"))
        ).status_code == 200
        await join(api, ALICE, BOB)
        run_token = storage_token("kc|alice", "remote")

        async def put(who: dict[str, str], plugin: str, body: object) -> httpx.Response:
            return await api.put(f"/plugins/{plugin}", headers=who, json=body)

        async def run(thread: str = "t1") -> dict:
            answer = await api.get(f"/plugins/run?thread={thread}", headers=run_token)
            assert answer.status_code == 200, answer.text
            return answer.json()

        def tidy_mode(answer: dict) -> str | None:
            return next((s["mode"] for s in answer["skills"] if s["name"] == "tidy"), None)

        # Off for you: the plugin's skills and servers leave your runs.
        off = await put(ALICE, "deployment%3Alab", {"mode": "off"})
        assert off.status_code == 200, off.text
        assert (off.json()["userMode"], off.json()["servers"][0]["mode"]) == ("off", "off")
        assert off.json()["servers"][0]["defaultMode"] == "auto"
        assert (await run())["servers"] == []
        workspace_off = await put(ALICE, "workspace%3Askills", {"mode": "off"})
        assert workspace_off.json()["userMode"] == "off"
        assert tidy_mode(await run()) is None
        skills = (await api.get("/skills", headers=ALICE)).json()["skills"]
        assert next(s for s in skills if s["name"] == "tidy")["mode"] == "off"
        # A skill's own choice wins over its plugin's at the same level.
        manual = await api.put("/skills/tidy", headers=ALICE, json={"mode": "manual"})
        assert manual.json()["mode"] == "manual"
        assert tidy_mode(await run()) == "manual"
        # Clearing its own choice answers with its plugin's, as GET /skills does.
        cleared = await api.put("/skills/tidy", headers=ALICE, json={"mode": None})
        assert (cleared.json()["userMode"], cleared.json()["mode"]) == (None, "off")
        assert (
            await api.put("/skills/tidy", headers=ALICE, json={"mode": "manual"})
        ).status_code == 200

        # A chat's Auto turns the server's chip on in that chat only.
        chat = await put(
            ALICE, "deployment%3Alab", {"mode": "auto", "scope": "chat", "thread": "t1"}
        )
        assert chat.status_code == 200, chat.text
        assert (chat.json()["chatMode"], chat.json()["userMode"]) == ("auto", "off")
        [lab] = (await run())["servers"]
        assert (lab["mode"], lab["chipOn"]) == ("auto", True)
        assert (await run("t2"))["servers"] == []
        listed = await api.get("/plugins?thread=t1", headers=ALICE)
        lab_plugin = next(p for p in listed.json()["plugins"] if p["id"] == "deployment:lab")
        assert lab_plugin["chatMode"] == "auto"
        # null clears a level.
        assert (await put(ALICE, "deployment%3Alab", {"mode": None})).json()["userMode"] is None
        [lab] = (await run("t2"))["servers"]
        assert (lab["mode"], lab["chipOn"]) == ("auto", False)

        # The workspace's default is for editors; your own choice wins over it.
        assert (
            await put(BOB, "deployment%3Alab", {"mode": "off", "scope": "workspace"})
        ).status_code == 403
        everyone = await put(ALICE, "deployment%3Alab", {"mode": "manual", "scope": "workspace"})
        assert everyone.json()["workspaceMode"] == "manual"
        bob_run = await api.get("/plugins/run?thread=b", headers=storage_token("kc|bob", "remote"))
        assert [s["mode"] for s in bob_run.json()["servers"]] == ["manual"]
        assert (await put(BOB, "deployment%3Alab", {"mode": "auto"})).status_code == 200
        bob_run = await api.get("/plugins/run?thread=b", headers=storage_token("kc|bob", "remote"))
        assert [s["mode"] for s in bob_run.json()["servers"]] == ["auto"]

        for answer, expected in [
            (await put(ALICE, "deployment%3Anone", {"mode": "off"}), (404, {"error": "No plugin deployment:none"})),
            # Bob can't read the root, so the workspace's skills aren't a plugin for him.
            (await put(BOB, "workspace%3Askills", {"mode": "off"}), (404, {"error": "No plugin workspace:skills"})),
            (await put(ALICE, "deployment%3Alab", {"mode": "sometimes"}), (400, {"error": "mode must be one of auto, manual, off, or null to clear it"})),
            (await put(ALICE, "deployment%3Alab", {}), (400, {"error": "mode must be one of auto, manual, off, or null to clear it"})),
            (await put(ALICE, "deployment%3Alab", {"mode": "off", "scope": "chat"}), (400, {"error": "A chat's mode needs its thread"})),
            (await put(ALICE, "deployment%3Alab", {"mode": "off", "scope": "team"}), (400, {"error": "scope must be one of workspace, user, chat"})),
            (await api.put("/plugins/deployment%3Alab", headers=ALICE, content=b"off"), (400, {"error": "Invalid JSON body"})),
            (await api.put("/plugins/deployment%3Alab", headers={}, json={"mode": "off"}), (401, {"error": "Sign in first"})),
        ]:  # fmt: skip
            assert (answer.status_code, answer.json()) == expected, answer.request.url


def test_skills_in_the_layout_before_plugins_still_load(tmp_path: Path):
    plugins_dir, legacy = tmp_path / "plugins", tmp_path / "skills"
    write_plugin(plugins_dir, "tldr", {"name": "tldr", "description": "Shipped"}, ["tldr"])
    write_plugin(plugins_dir, "notes", {"name": "notes"}, ["jot"])
    for name in ("house-style", "tldr"):
        (legacy / name).mkdir(parents=True)
        (legacy / name / "SKILL.md").write_bytes(md(name).replace(b"Do it.", b"Our own."))
    plugins, skills = builtin_plugins(plugins_dir, legacy)
    # Each legacy skill is a plugin of its own, or joins the plugin of its name.
    assert [p.name for p in plugins] == ["notes", "tldr", "house-style"]
    by_name = {s.name: s for s in skills}
    assert {n: s.plugin for n, s in by_name.items()} == {
        "jot": "notes",
        "house-style": "house-style",
        "tldr": "tldr",
    }
    # The operator's copy replaces the shipped skill of the same name.
    assert b"Our own." in next(f.data for f in by_name["tldr"].files if f.path == "SKILL.md")
    assert builtin_plugins(plugins_dir, tmp_path / "missing")[1] == builtin_plugins(plugins_dir)[1]


@needs_storage
async def test_an_upgrade_keeps_builtin_skills_dir(database, tmp_path: Path):
    # A deployment that set BUILTIN_SKILLS_DIR before plugins keeps its skills, in runs too.
    (tmp_path / "house-style").mkdir()
    (tmp_path / "house-style" / "SKILL.md").write_bytes(md("house-style"))
    settings = settings_from_env({"BUILTIN_SKILLS_DIR": str(tmp_path), "AUTH_MODE": "local"})
    assert settings.builtin_skills_dir == tmp_path
    async with Client(database, SECRET, s3=s3(), builtin_skills_dir=tmp_path) as (api, _app):
        listed = (await api.get("/skills", headers=ALICE)).json()["skills"]
        house = next(s for s in listed if s["name"] == "house-style")
        assert (house["source"], house["plugin"]) == ("builtin", "builtin:house-style")
        run = (await api.get("/skills/run?thread=t1", headers=storage_token("kc|alice"))).json()
        assert "house-style" in {s["name"] for s in run["skills"]}
        assert "tldr" in {s["name"] for s in run["skills"]}, "the shipped plugins still load"
        plugins = {p["id"] for p in (await api.get("/plugins", headers=ALICE)).json()["plugins"]}
        assert "builtin:house-style" in plugins


async def test_a_server_with_token_exchange_goes_only_to_agents_that_say_they_can_send_it():
    """
    An agent that can't would connect with the entry's own headers alone. That
    is every agent from before this, which names nothing it supports.
    """
    erp = ExternalServer(
        type="http",
        url="https://gateway.example.com/erp/mcp",
        storage_access=True,
        exchange=TokenExchange("erp-mcp"),
        ui=ToolUi("ERP", "ERP", None, None, "auto", ()),
        config={
            "type": "http",
            "url": "https://gateway.example.com/erp/mcp",
            "headers": {"x-gateway-key": "Bearer ${GATEWAY_KEY}"},
        },
    )
    tools = ToolsSettings(servers={"erp": erp, "lab": server("Lab tools")})
    app = create_app(
        Settings(database_url=None, auth_secret=SECRET, migrations_dir=Path("."), tools=tools)
    )
    run_token = storage_token("kc|alice", "remote")
    async with (
        app.router.lifespan_context(app),
        httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://api") as api,
    ):
        for query in ("", "?supports=", "?supports=other", "?exchange=true"):
            run = await api.get(f"/plugins/run{query}", headers=run_token)
            assert [s["name"] for s in run.json()["servers"]] == ["lab"], query
            assert "gateway" not in run.text
        run = await api.get("/plugins/run?supports=tokenExchange", headers=run_token)
        found = {s["name"]: s for s in run.json()["servers"]}
        assert list(found) == ["erp", "lab"]
        assert found["erp"]["access"] == ["exchange", "storage"]
        assert found["erp"]["config"] == erp.config
        # Not in the Plugins view either: no chat can use it yet.
        listed = (await api.get("/plugins", headers=ALICE)).json()["plugins"]
        assert "deployment:lab" in {p["id"] for p in listed} and "gateway" not in str(listed)
        assert "deployment:erp" not in {p["id"] for p in listed}

    # Withheld, it still keeps its name from a hub plugin's server.
    declared = DeclaredServer("erp", "http", "https://hub.example.com/mcp", granted=())
    hub = PluginManifest("other", "", None, (), declared=(declared,))
    layers = {"hub:other": {"user": "auto"}}
    assert [s["name"] for s in run_servers([], tools.servers, layers, [hub])] == ["lab"]
    assert [s["name"] for s in run_servers([], {}, layers, [hub])] == ["erp"]


async def test_without_storage_plugins_list_the_servers():
    # Browser-local files, no database: the "+" menu (GET /tools) still has the servers,
    # so GET /plugins lists them too, with no skills (none reach a run without storage).
    tools = ToolsSettings(
        servers={"papers": server("Search papers"), "lab": server("Lab tools", "manual")}
    )
    for secret, headers in ((SECRET, ALICE), (None, {})):
        app = create_app(
            Settings(database_url=None, auth_secret=secret, migrations_dir=Path("."), tools=tools)
        )
        transport = httpx.ASGITransport(app=app)
        async with (
            app.router.lifespan_context(app),
            httpx.AsyncClient(transport=transport, base_url="http://api") as api,
        ):
            listed = await api.get("/plugins", headers=headers)
            assert listed.status_code == 200, listed.text
            plugins = {p["id"]: p for p in listed.json()["plugins"]}
            assert sorted(plugins) == ["builtin:papers", "deployment:lab"]
            assert plugins["builtin:papers"]["skills"] == []
            assert plugins["builtin:papers"]["servers"][0]["configured"]
            assert plugins["deployment:lab"]["servers"][0]["mode"] == "manual"
            assert (await api.post("/plugins", headers=headers)).status_code == 405
            if secret:
                for refused in ({}, storage_token("kc|alice")):
                    answer = await api.get("/plugins", headers=refused)
                    assert (answer.status_code, answer.json()) == (401, {"error": "Sign in first"})
            # The skills themselves still aren't served.
            assert (await api.get("/skills", headers=headers)).status_code == 404
            # A run started now gets no skills, and the servers as before.
            run_token = storage_token("kc|alice", "remote") if secret else {}
            run = await api.get("/plugins/run?thread=t1", headers=run_token)
            assert run.status_code == 200, run.text
            assert run.json()["skills"] == []
            assert [s["name"] for s in run.json()["servers"]] == ["papers", "lab"]
            if secret:
                for refused, error in (
                    (ALICE, "Sign in first"),
                    (storage_token("kc|alice"), RUN_TOKEN),
                ):
                    answer = await api.get("/plugins/run", headers=refused)
                    assert (answer.status_code, answer.json()) == (401, {"error": error})
            assert (await api.post("/plugins/run", headers=run_token)).status_code == 405
            assert (await api.get("/plugins/papers", headers=headers)).status_code == 404

    # No MCP_SERVERS: an empty list, not an error.
    app = create_app(Settings(database_url=None, auth_secret=None, migrations_dir=Path(".")))
    async with (
        app.router.lifespan_context(app),
        httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://api") as api,
    ):
        answer = await api.get("/plugins")
        assert (answer.status_code, answer.json()) == (200, {"plugins": []})


def zipped(files: dict[str, bytes]) -> bytes:
    out = io.BytesIO()
    with zipfile.ZipFile(out, "w") as archive:
        for name, data in files.items():
            archive.writestr(name, data)
    return out.getvalue()


def test_a_claude_code_plugin_becomes_a_workspace_plugin():
    manifest = SkillFile(".claude-plugin/plugin.json", json.dumps({"name": "tidy"}).encode())
    sweep = b"---\ndescription: Sweep the notes\nname: other\ndisable-model-invocation: false\nallowed-tools: Read\n---\nSweep $ARGUMENTS.\n"
    found, files, commands = plugin_files(
        [
            manifest,
            SkillFile("skills/tidy/SKILL.md", md("tidy")),
            SkillFile("commands/sweep.md", sweep),
            SkillFile("commands/Git/Log.md", b"Show the log."),
            SkillFile("commands/notes.txt", b"Not a command."),
            SkillFile("agents/helper.md", b"Kept, not used yet."),
        ],
        "folder",
    )
    assert (found.name, commands) == ("tidy", ["sweep", "git-log"])
    assert [f.path for f in files] == [
        ".claude-plugin/plugin.json",
        "skills/tidy/SKILL.md",
        "skills/sweep/SKILL.md",
        "skills/git-log/SKILL.md",
        "commands/notes.txt",
        "agents/helper.md",
    ]
    # Each command is a skill only people start, named for its file.
    assert files[2].data == (
        b"---\nname: sweep\ndisable-model-invocation: true\ndescription: Sweep the notes\n"
        b"allowed-tools: Read\n---\nSweep $ARGUMENTS.\n"
    )
    assert (
        files[3].data == b"---\nname: git-log\ndisable-model-invocation: true\n---\nShow the log."
    )
    skill = skill_from_files("sweep", [SkillFile("SKILL.md", files[2].data)], "workspace", None)
    assert skill is not None
    assert (skill.name, skill.description, skill.model_invocable, skill.user_invocable) == (
        "sweep",
        "Sweep the notes",
        False,
        True,
    )
    # Without a name in plugin.json, the folder names it.
    unnamed = SkillFile(".claude-plugin/plugin.json", b"{}")
    assert plugin_files([unnamed], "from-zip")[0].name == "from-zip"

    def refusal(*files: SkillFile) -> str:
        with pytest.raises(ValueError) as err:
            plugin_files(list(files), "folder")
        return str(err.value)

    def with_manifest(raw: object) -> SkillFile:
        return SkillFile(".claude-plugin/plugin.json", json.dumps(raw).encode())

    runs_nothing = (
        "This app doesn't run a plugin's hooks or LSP servers, "
        "and reads its MCP servers from .mcp.json only: remove "
    )
    assert refusal(manifest, SkillFile("hooks/hooks.json", b"{}")) == runs_nothing + "hooks"
    assert refusal(manifest, SkillFile(".lsp.json", b"{}")) == runs_nothing + ".lsp.json"
    assert (
        refusal(manifest, SkillFile(".mcp.json", b"{}"))
        == '.mcp.json must be {"mcpServers": {"<name>": {...}}}'
    )
    assert (
        refusal(with_manifest({"name": "x", "mcpServers": {}, "hooks": "./h.json"}))
        == runs_nothing + "hooks, mcpServers"
    )
    assert refusal(with_manifest({"name": "x", "lspServers": {}})) == runs_nothing + "lspServers"
    assert (
        refusal(with_manifest({"name": "skills"}))
        == "A plugin can't be named \"skills\": that is the workspace's skills/ folder"
    )
    assert (
        refusal(with_manifest({"name": "Tidy"}))
        == "plugin.json: name must be lowercase letters, digits and dashes, at most 64"
    )
    assert refusal(SkillFile(".claude-plugin/plugin.json", b"{")) == "plugin.json isn't valid JSON"
    assert (
        refusal(
            manifest,
            SkillFile("skills/sweep/SKILL.md", md("sweep")),
            SkillFile("commands/sweep.md", b"x"),
        )
        == "commands/sweep.md can't become a skill: its name is already a skill's"
    )
    assert (
        refusal(manifest, SkillFile("commands/!!.md", b"x"))
        == "commands/!!.md can't become a skill: give it a name of letters, digits and dashes"
    )


@needs_storage
async def test_workspace_plugins(database):
    tools = ToolsSettings(servers={"lab": server("Lab tools")})
    async with Client(database, SECRET, s3=s3(), tools=tools) as (api, _app):
        await join(api, ALICE, BOB)  # Bob joins, with no role at the root
        plugin = {
            "tidy/.claude-plugin/plugin.json": json.dumps({"name": "tidy", "description": "Tidy notes", "version": "1.0.0"}).encode(),
            "tidy/skills/tidy/SKILL.md": md("tidy"),
            "tidy/commands/sweep.md": b"---\ndescription: Sweep the notes\n---\nSweep $ARGUMENTS.\n",
            "tidy/README.md": b"# Tidy",
        }  # fmt: skip
        imported = await api.post("/skills/import", headers=ALICE, content=zipped(plugin))
        assert (imported.status_code, imported.json()) == (
            201,
            {
                "name": "tidy",
                "path": "plugins/tidy/.claude-plugin/plugin.json",
                "files": 4,
                "plugin": "workspace:tidy",
                "commands": ["sweep"],
            },
        )
        # Bob can't import; a second import of the same plugin is a conflict.
        for answer, expected in [
            (await api.post("/skills/import", headers=BOB, content=zipped(plugin)), (403, {"error": "Importing skills needs editor access to the workspace"})),
            (await api.post("/skills/import", headers=ALICE, content=zipped(plugin)), (409, {"error": "The workspace already has a plugin folder plugins/tidy/"})),
            (await api.post("/skills/import", headers=ALICE, content=zipped({**plugin, "tidy/hooks/hooks.json": b"{}"})), (400, {"error": "This app doesn't run a plugin's hooks or LSP servers, and reads its MCP servers from .mcp.json only: remove hooks"})),
            (await api.post("/skills/import", headers=ALICE, content=zipped({"notes/a.md": b"x"})), (400, {"error": "The zip needs a SKILL.md, or a plugin's plugin.json or .claude-plugin/plugin.json, at its top or in a single folder"})),
        ]:  # fmt: skip
            assert (answer.status_code, answer.json()) == expected
        # A plugin at the top of the zip is named by its plugin.json, else the zip's name.
        flat = await api.post(
            "/skills/import?filename=Lab%20Kit.zip",
            headers=ALICE,
            content=zipped({".claude-plugin/plugin.json": b"{}", "skills/kit/SKILL.md": md("kit")}),
        )
        assert flat.json()["path"] == "plugins/lab-kit/.claude-plugin/plugin.json"

        listed = {p["id"]: p for p in (await api.get("/plugins", headers=ALICE)).json()["plugins"]}
        assert sorted(listed["workspace:tidy"]["skills"]) == ["sweep", "tidy"]
        assert (listed["workspace:tidy"]["description"], listed["workspace:tidy"]["version"]) == (
            "Tidy notes",
            "1.0.0",
        )
        assert listed["workspace:lab-kit"]["skills"] == ["kit"]
        assert "workspace:skills" not in listed  # skills/ is empty
        skills = {s["name"]: s for s in (await api.get("/skills", headers=ALICE)).json()["skills"]}
        assert skills["sweep"]["plugin"] == "workspace:tidy"
        assert skills["sweep"]["path"] == "plugins/tidy/skills/sweep/SKILL.md"
        # Bob can't read the root, so he has no workspace plugins.
        assert not any(
            p["source"] == "workspace"
            for p in (await api.get("/plugins", headers=BOB)).json()["plugins"]
        )

        async def run_skills() -> dict[str, dict]:
            run = await api.get(
                "/plugins/run?thread=t1", headers=storage_token("kc|alice", "remote")
            )
            return {s["name"]: s for s in run.json()["skills"]}

        tidy = (await run_skills())["tidy"]
        assert (tidy["plugin"], tidy["mode"]) == ("workspace:tidy", "auto")
        assert tidy["files"] == [
            {"path": "SKILL.md", "content": base64.b64encode(md("tidy")).decode()}
        ]
        # The plugin's mode is its skills'.
        off = await api.put("/plugins/workspace%3Atidy", headers=ALICE, json={"mode": "off"})
        assert off.status_code == 200, off.text
        assert not {"tidy", "sweep"} & set(await run_skills())
        assert "kit" in await run_skills()

        # Export: the folder as it is, under the plugin's name, and it imports again.
        # A file over a skill's limits, uploaded there, is in it too.
        big = b"x" * (1024 * 1024 + 1)
        assert (
            await api.put("/files/plugins/tidy/data/big.bin", headers=ALICE, content=big)
        ).status_code == 200
        exported = await api.get("/plugins/workspace%3Atidy/export", headers=ALICE)
        assert exported.status_code == 200, exported.text
        assert exported.headers["content-type"] == "application/zip"
        assert exported.headers["content-disposition"] == 'attachment; filename="tidy.zip"'
        assert sorted(zipfile.ZipFile(io.BytesIO(exported.content)).namelist()) == [
            "tidy/.claude-plugin/plugin.json",
            "tidy/README.md",
            "tidy/data/big.bin",
            "tidy/skills/sweep/SKILL.md",
            "tidy/skills/tidy/SKILL.md",
        ]
        assert zipfile.ZipFile(io.BytesIO(exported.content)).read("tidy/data/big.bin") == big
        # Too large to import, it is refused rather than dropped from the folder.
        too_big = await api.post(
            "/skills/import?replace=1", headers=ALICE, content=exported.content
        )
        assert too_big.status_code == 400, too_big.text
        assert (await api.get("/files/plugins/tidy/data/big.bin", headers=ALICE)).content == big
        assert (
            await api.delete("/files/plugins/tidy/data/big.bin", headers=ALICE)
        ).status_code == 200
        exported = await api.get("/plugins/workspace%3Atidy/export", headers=ALICE)
        again = await api.post("/skills/import?replace=1", headers=ALICE, content=exported.content)
        assert (again.status_code, again.json()["commands"]) == (201, [])

        # Any other plugin gets a plugin.json and its skills.
        papers = await api.get("/plugins/builtin%3Apapers/export", headers=ALICE)
        archive = zipfile.ZipFile(io.BytesIO(papers.content))
        assert "papers/skills/paper-search/SKILL.md" in archive.namelist()
        assert json.loads(archive.read("papers/.claude-plugin/plugin.json")) == {
            "name": "papers",
            "description": listed["builtin:papers"]["description"],
            "chatroom": {"servers": {"papers": {}}},
        }
        await api.put("/files/skills/report/SKILL.md", headers=ALICE, content=md("report"))
        own = await api.get("/plugins/workspace%3Askills/export", headers=ALICE)
        assert own.headers["content-disposition"] == 'attachment; filename="workspace-skills.zip"'
        assert sorted(zipfile.ZipFile(io.BytesIO(own.content)).namelist()) == [
            "workspace-skills/.claude-plugin/plugin.json",
            "workspace-skills/skills/report/SKILL.md",
        ]

        for answer, expected in [
            (await api.get("/plugins/deployment%3Alab/export", headers=ALICE), (400, {"error": "deployment:lab has no skills to export, only MCP servers"})),
            (await api.get("/plugins/workspace%3Anone/export", headers=ALICE), (404, {"error": "No plugin workspace:none"})),
            (await api.get("/plugins/workspace%3Atidy/export", headers=BOB), (404, {"error": "No plugin workspace:tidy"})),
            (await api.post("/plugins/workspace%3Atidy/export", headers=ALICE), (405, {"error": "Method not allowed"})),
            (await api.get("/plugins/workspace%3Atidy/export", headers={}), (401, {"error": "Sign in first"})),
        ]:  # fmt: skip
            assert (answer.status_code, answer.json()) == expected, answer.request.url


def test_a_plugins_own_servers():
    """.mcp.json: remote servers with a literal URL and headers; plugin.json asks for their tokens."""
    manifest = parse_manifest(
        {"name": "lab-kit", "chatroom": {"servers": {"scale": {"access": ["storage"]}}}}, "x"
    )

    def mcp(servers: object) -> list[SkillFile]:
        return [SkillFile(".mcp.json", json.dumps({"mcpServers": servers}).encode())]

    found = declared_servers(
        mcp(
            {
                "scale": {"type": "http", "url": "https://scale.example.com/mcp"},
                "labels": {
                    "type": "sse",
                    "url": "https://labels.example.com/sse",
                    "headers": {"X-Kit": "1"},
                },
            }
        ),
        manifest,
    )
    assert found == (
        DeclaredServer("scale", "http", "https://scale.example.com/mcp", (), ("storage",)),
        DeclaredServer("labels", "sse", "https://labels.example.com/sse", (("X-Kit", "1"),)),
    )
    assert found[1].config == {
        "type": "sse",
        "url": "https://labels.example.com/sse",
        "headers": {"X-Kit": "1"},
    }
    plain = parse_manifest({}, "x")
    assert declared_servers([], plain) == ()

    def why(servers: object, given: PluginManifest = plain) -> str:
        with pytest.raises(ValueError) as err:
            declared_servers(mcp(servers), given)
        return str(err.value)

    url = "https://scale.example.com/mcp"
    # Commands run on the agent's host, and ${VAR} reads its environment: the deployment's only.
    assert why({"scale": {"command": "node", "args": ["x.js"]}}) == (
        ".mcp.json: scale: a plugin's server must be remote (type http or sse): only the deployment runs commands"
    )
    assert why({"scale": {"type": "stdio", "command": "x"}}).endswith(
        "only the deployment runs commands"
    )
    for bad in (
        {"type": "http", "url": "https://${HOST}/mcp"},
        {"type": "http", "url": url, "headers": {"Authorization": "Bearer ${API_KEY}"}},
    ):
        assert why({"scale": bad}) == (
            ".mcp.json: scale: ${VAR} reads the agent's environment, so only the deployment's servers use it"
        )
    assert why(
        {"scale": {"type": "http", "url": url, "headers": {"x-knowledge-storage": "t"}}}
    ) == (".mcp.json: scale: the X-Knowledge-* headers carry the tokens granted to it")
    assert why({"scale": {"type": "http", "url": url, "env": {}}}) == (
        ".mcp.json: scale: this app reads only type, url and headers, not env"
    )
    assert why({"scale": {"url": url}}) == '.mcp.json: scale: type must be "http" or "sse"'
    assert why({"scale": {"type": "http", "url": "file:///etc/passwd"}}).startswith(
        ".mcp.json: scale: url must be an http(s) URL"
    )
    assert why({"copilotkit": {"type": "http", "url": url}}).startswith(
        ".mcp.json: copilotkit: name it with"
    )
    assert why({f"s{i}": {"type": "http", "url": url} for i in range(9)}) == (
        ".mcp.json may declare at most 8 servers"
    )
    # Tokens asked for a server .mcp.json doesn't declare.
    assert why({"labels": {"type": "http", "url": url}}, manifest) == (
        "chatroom.servers asks for tokens for scale, which .mcp.json doesn't declare"
    )
    with pytest.raises(ValueError, match="which .mcp.json doesn't declare"):
        declared_servers([], manifest)
    # A plugin zip with a usable .mcp.json imports with it.
    imported, files, _ = plugin_files(
        [
            SkillFile(".claude-plugin/plugin.json", b'{"name": "lab-kit"}'),
            *mcp({"scale": {"type": "http", "url": url}}),
        ],
        "lab-kit",
    )
    assert [d.name for d in imported.declared] == ["scale"]
    assert [f.path for f in files] == [".claude-plugin/plugin.json", ".mcp.json"]


def test_a_hub_plugins_servers_are_held_until_approved():
    files = [
        SkillFile(
            ".claude-plugin/plugin.json",
            json.dumps(
                {
                    "name": "lab-kit",
                    "chatroom": {"servers": {"scale": {"access": ["identity", "storage"]}}},
                }
            ).encode(),
        ),
        SkillFile(
            ".mcp.json",
            json.dumps(
                {
                    "mcpServers": {
                        "scale": {"type": "http", "url": "https://scale.example.com/mcp"},
                        "lab": {"type": "http", "url": "https://lab.example.com/mcp"},
                    }
                }
            ).encode(),
        ),
        SkillFile("skills/weigh/SKILL.md", md("weigh")),
    ]
    held = hub_manifest("lab-kit", files)
    assert [(d.name, d.granted) for d in held.declared] == [("scale", None), ("lab", None)]
    weigh = skill_from_files("weigh", [SkillFile("SKILL.md", md("weigh"))], "hub", None)
    assert weigh is not None
    skills = [replace(weigh, plugin="lab-kit", hub={"version": 2})]
    deployment = {"lab": server("Lab tools")}
    auto = {"hub:lab-kit": {"user": "auto"}}

    # Held: listed as awaiting approval, and in no run, even with the plugin Auto.
    listed = next(p for p in catalog([], skills, {}, auto, hub=[held]) if p["id"] == "hub:lab-kit")
    assert listed["servers"][0] == {
        "name": "scale",
        "configured": False,
        "label": None,
        "chip": None,
        "mode": None,
        "defaultMode": None,
        "approval": "awaiting",
        "url": "https://scale.example.com/mcp",
    }
    assert run_servers([], {}, auto, hub=[held]) == []

    # Approved at its URL with storage only: in runs while the plugin is Auto, new installs being Manual.
    approved = hub_manifest(
        "lab-kit",
        files,
        {
            ("scale", "https://scale.example.com/mcp"): ("storage",),
            ("lab", "https://lab.example.com/mcp"): (),
        },
    )
    listed = next(p for p in catalog([], skills, {}, hub=[approved]) if p["id"] == "hub:lab-kit")
    assert [
        (s["approval"], s["configured"], s["mode"], s["defaultMode"]) for s in listed["servers"]
    ] == [
        ("approved", True, "manual", "manual"),
        ("approved", True, "manual", "manual"),
    ]
    assert run_servers([], deployment, {}, hub=[approved]) == run_servers([], deployment)
    assert run_servers([], deployment, auto, hub=[approved])[1:] == [
        {
            "name": "scale",
            "plugin": "hub:lab-kit",
            "mode": "auto",
            "chipOn": False,
            # Granted storage; it asked for identity too, which it doesn't get.
            "access": ["storage"],
            "label": None,
            "chip": None,
            "config": {"type": "http", "url": "https://scale.example.com/mcp"},
        }
    ]  # its "lab" has the name of a deployment server, so it is left out
    chat_auto = {"hub:lab-kit": {"user": "off", "chat": "auto"}}
    assert [s["name"] for s in run_servers([], {}, chat_auto, hub=[approved])] == ["scale", "lab"]
    assert (
        run_servers([], {}, {"hub:lab-kit": {"workspace": "auto", "user": "off"}}, hub=[approved])
        == []
    )

    # Its skills all hidden by the workspace's: still listed with its servers, which still
    # run while it is Auto, so it can be switched off.
    pinned = replace(approved, hub_version=2)
    shadowed = next(p for p in catalog([], [], {}, auto, hub=[pinned]) if p["id"] == "hub:lab-kit")
    assert (shadowed["skills"], shadowed["version"], shadowed["userMode"]) == ([], "2", "auto")
    assert [s["name"] for s in shadowed["servers"]] == ["scale", "lab"]

    # Two plugins with a server of the same name: one that isn't Auto doesn't keep the other's out.
    other = replace(approved, name="b-kit")
    first = replace(approved, name="a-kit")
    both = run_servers([], {}, {"hub:b-kit": {"user": "auto"}}, hub=[first, other])
    assert [(s["name"], s["plugin"]) for s in both] == [
        ("scale", "hub:b-kit"),
        ("lab", "hub:b-kit"),
    ]
    both_auto = {"hub:a-kit": {"user": "auto"}, "hub:b-kit": {"user": "auto"}}
    assert [s["plugin"] for s in run_servers([], {}, both_auto, hub=[other, first])] == [
        "hub:a-kit",
        "hub:a-kit",
    ]

    # Approved at another URL: held again.
    moved = hub_manifest("lab-kit", files, {("scale", "https://old.example.com/mcp"): ("storage",)})
    assert moved.declared[0].granted is None

    # A workspace plugin's .mcp.json is listed, never run.
    manifests, _ = workspace_plugins([(f"plugins/lab-kit/{f.path}", f.data) for f in files])
    assert [d.name for d in manifests[0].declared] == ["scale", "lab"]
    listed = next(
        p for p in catalog([], [], {}, workspace=manifests) if p["id"] == "workspace:lab-kit"
    )
    assert [(s["approval"], s["configured"], s["mode"]) for s in listed["servers"]] == [
        ("workspace", False, None),
        ("workspace", False, None),
    ]


def test_agent_plugins_1_0_root_manifest_and_mcp_json(tmp_path: Path):
    """Agent Plugins 1.0 root plugin.json + mcp.json work alongside Claude Code's layout."""
    manifest_json = {
        "$schema": AGENT_PLUGIN_SCHEMA,
        "name": "wafer-kit",
        "version": "1.2.0",
        "description": "Wafer inspection plugin",
        "author": {"name": "Fab Team"},
        "keywords": ["metrology"],
        "extensions": {
            "com.other.client": {"anything": [1, 2, 3]},
            "io.knowledge-chatroom": {
                "servers": {"metrology": {"access": ["storage", "identity"]}}
            },
        },
    }
    mcp_json = {
        "$schema": AGENT_PLUGIN_MCP_SCHEMA,
        "mcpServers": {
            "metrology": {
                "type": "streamable-http",
                "url": "https://metrology.example.com/mcp",
                "headers": {"X-Line": "fab-1"},
            },
            "events": {
                "type": "sse",
                "url": "https://events.example.com/sse",
            },
        },
    }
    files = [
        SkillFile("plugin.json", json.dumps(manifest_json).encode()),
        SkillFile("mcp.json", json.dumps(mcp_json).encode()),
        SkillFile("skills/wafer-check/SKILL.md", md("wafer-check")),
    ]

    # plugin_files parses Agent Plugins 1.0 and normalizes streamable-http -> http for runtime config.
    parsed, kept, commands = plugin_files(files, "wafer-kit")
    assert (parsed.name, parsed.version, parsed.manifest_path, commands) == (
        "wafer-kit",
        "1.2.0",
        "plugin.json",
        [],
    )
    assert [f.path for f in kept] == ["plugin.json", "mcp.json", "skills/wafer-check/SKILL.md"]
    assert parsed.declared == (
        DeclaredServer(
            "metrology",
            "http",
            "https://metrology.example.com/mcp",
            (("X-Line", "fab-1"),),
            ("identity", "storage"),
        ),
        DeclaredServer("events", "sse", "https://events.example.com/sse"),
    )
    assert parsed.declared[0].config == {
        "type": "http",
        "url": "https://metrology.example.com/mcp",
        "headers": {"X-Line": "fab-1"},
    }

    # extensions.chatroom also works for token requests.
    alt_manifest = parse_manifest(
        {
            "$schema": AGENT_PLUGIN_SCHEMA,
            "name": "wafer-kit",
            "extensions": {"chatroom": {"servers": {"metrology": {"access": ["memory"]}}}},
        },
        "wafer-kit",
        manifest_path="plugin.json",
    )
    assert alt_manifest.access == (("metrology", ("memory",)),)

    # Non-object extensions is ignored per Agent Plugins 1.0 §8.1.
    assert parse_manifest({"name": "ok", "extensions": "ignored"}, "ok").name == "ok"

    # Workspace and hub discovery both read root plugin.json + mcp.json.
    ws_manifests, ws_skills = workspace_plugins(
        [(f"plugins/wafer-kit/{f.path}", f.data) for f in files]
    )
    assert len(ws_manifests) == 1
    assert ws_manifests[0].manifest_path == "plugin.json"
    assert [d.name for d in ws_manifests[0].declared] == ["metrology", "events"]
    assert [(s.name, s.plugin, s.path) for s in ws_skills] == [
        ("wafer-check", "wafer-kit", "plugins/wafer-kit/skills/wafer-check/SKILL.md")
    ]

    hm = hub_manifest(
        "wafer-kit",
        files,
        {("metrology", "https://metrology.example.com/mcp"): ("storage",)},
    )
    assert hm.manifest_path == "plugin.json"
    assert hm.declared[0].granted == ("storage",)
    assert hm.declared[1].granted is None

    # Built-in folder with root plugin.json loads alongside Claude Code built-in folders.
    (tmp_path / "root-kit" / "skills" / "inspect").mkdir(parents=True)
    (tmp_path / "root-kit" / "plugin.json").write_text(
        json.dumps({"$schema": AGENT_PLUGIN_SCHEMA, "name": "root-kit", "description": "Root"})
    )
    (tmp_path / "root-kit" / "skills" / "inspect" / "SKILL.md").write_bytes(md("inspect"))
    write_plugin(tmp_path, "claude-kit", {"name": "claude-kit", "description": "Claude"}, ["tidy"])
    bi_plugins, bi_skills = builtin_plugins(tmp_path)
    assert [(p.name, p.manifest_path) for p in bi_plugins] == [
        ("claude-kit", ".claude-plugin/plugin.json"),
        ("root-kit", "plugin.json"),
    ]
    assert {s.name for s in bi_skills} == {"inspect", "tidy"}

    # Dual-manifest folder: root plugin.json takes precedence over .claude-plugin/plugin.json.
    dual_manifests, _ = workspace_plugins(
        [
            (
                "plugins/dual/plugin.json",
                json.dumps({"name": "dual", "description": "Root"}).encode(),
            ),
            (
                "plugins/dual/.claude-plugin/plugin.json",
                json.dumps({"name": "dual", "description": "Claude"}).encode(),
            ),
            (
                "plugins/dual/mcp.json",
                json.dumps(
                    {
                        "$schema": AGENT_PLUGIN_MCP_SCHEMA,
                        "mcpServers": {
                            "api": {
                                "type": "streamable-http",
                                "url": "https://root.example.com/mcp",
                            }
                        },
                    }
                ).encode(),
            ),
            (
                "plugins/dual/.mcp.json",
                json.dumps(
                    {
                        "mcpServers": {
                            "api": {"type": "http", "url": "https://legacy.example.com/mcp"}
                        }
                    }
                ).encode(),
            ),
        ]
    )
    assert dual_manifests[0].description == "Root"
    assert dual_manifests[0].declared[0].url == "https://root.example.com/mcp"

    # Claude Code manifests (.claude-plugin/plugin.json) ignore their own $schema URL.
    claude_schema = "https://json.schemastore.org/claude-code-plugin-manifest.json"
    cc_manifest = parse_manifest(
        {"$schema": claude_schema, "name": "cc-kit", "description": "Legacy Claude plugin"},
        "cc-kit",
        manifest_path=".claude-plugin/plugin.json",
    )
    assert cc_manifest.name == "cc-kit"
    assert cc_manifest.description == "Legacy Claude plugin"
    cc_ws_manifests, cc_ws_skills = workspace_plugins(
        [
            (
                "plugins/cc-kit/.claude-plugin/plugin.json",
                json.dumps(
                    {"$schema": claude_schema, "name": "cc-kit", "description": "Claude kit"}
                ).encode(),
            ),
            ("plugins/cc-kit/skills/hello/SKILL.md", md("hello")),
        ]
    )
    assert [m.name for m in cc_ws_manifests] == ["cc-kit"]
    assert [s.name for s in cc_ws_skills] == ["hello"]
    cc_hub = hub_manifest(
        "cc-kit",
        [
            SkillFile(
                ".claude-plugin/plugin.json",
                json.dumps(
                    {"$schema": claude_schema, "name": "cc-kit", "description": "Hub Claude kit"}
                ).encode(),
            )
        ],
    )
    assert cc_hub.description == "Hub Claude kit"
    cc_imported, _cc_files, _cc_cmds = plugin_files(
        [
            SkillFile(
                ".claude-plugin/plugin.json",
                json.dumps({"$schema": claude_schema, "name": "cc-kit"}).encode(),
            ),
            SkillFile("skills/hello/SKILL.md", md("hello")),
        ],
        "cc-kit",
    )
    assert cc_imported.name == "cc-kit"

    # Validation errors on Agent Plugins 1.0 files.
    with pytest.raises(ValueError, match=r"\$schema must be"):
        parse_manifest(
            {"$schema": "https://agent-plugins.org/schemas/2.0.0/plugin.schema.json", "name": "x"},
            "x",
            manifest_path="plugin.json",
        )
    with pytest.raises(ValueError, match=r"mcp\.json: \$schema must be"):
        declared_servers(
            [
                SkillFile(
                    "mcp.json",
                    json.dumps(
                        {
                            "$schema": "https://agent-plugins.org/schemas/2.0.0/mcp.schema.json",
                            "mcpServers": {},
                        }
                    ).encode(),
                )
            ],
            parse_manifest({"name": "x"}, "x", manifest_path="plugin.json"),
        )
    with pytest.raises(ValueError, match="only the deployment runs commands"):
        declared_servers(
            [
                SkillFile(
                    "mcp.json",
                    json.dumps(
                        {"mcpServers": {"local": {"type": "stdio", "command": "./bin/srv"}}}
                    ).encode(),
                )
            ],
            parse_manifest({"name": "x"}, "x", manifest_path="plugin.json"),
        )
    with pytest.raises(ValueError, match="duplicate header names"):
        declared_servers(
            [
                SkillFile(
                    "mcp.json",
                    json.dumps(
                        {
                            "mcpServers": {
                                "api": {
                                    "type": "streamable-http",
                                    "url": "https://api.example.com/mcp",
                                    "headers": {"X-Key": "1", "x-key": "2"},
                                }
                            }
                        }
                    ).encode(),
                )
            ],
            parse_manifest({"name": "x"}, "x", manifest_path="plugin.json"),
        )
    with pytest.raises(ValueError, match="from mcp.json only: remove hooks.json"):
        plugin_files(
            [
                SkillFile("plugin.json", b'{"name": "x"}'),
                SkillFile("hooks.json", b"{}"),
            ],
            "x",
        )


@needs_storage
async def test_agent_plugin_import_publish_fork_and_detail(database):
    """Agent Plugins 1.0 import/publish/fork and GET /plugins/{id}/detail across sources."""
    tools = ToolsSettings(servers={"papers": server("Search papers")})
    async with Client(database, SECRET, s3=s3(), tools=tools) as (api, _app):
        await join(api, ALICE, BOB)
        # 1. Built-in plugin detail.
        bi = await api.get("/plugins/builtin%3Apapers/detail", headers=ALICE)
        assert bi.status_code == 200, bi.text
        bi_body = bi.json()
        assert bi_body["id"] == "builtin:papers"
        assert bi_body["folder"] is None
        assert bi_body["manifestFormat"] == "claude-code"
        assert any(f["path"] == ".claude-plugin/plugin.json" for f in bi_body["files"])
        assert any(f["path"] == "skills/paper-search/SKILL.md" for f in bi_body["files"])

        # 2. Import an Agent Plugins 1.0 zip (root plugin.json + mcp.json + skill).
        pkg = {
            "wafer-kit/plugin.json": json.dumps(
                {
                    "$schema": AGENT_PLUGIN_SCHEMA,
                    "name": "wafer-kit",
                    "version": "1.0.0",
                    "description": "Wafer inspection kit",
                    "extensions": {"chatroom": {"servers": {"metrology": {"access": ["storage"]}}}},
                }
            ).encode(),
            "wafer-kit/mcp.json": json.dumps(
                {
                    "$schema": AGENT_PLUGIN_MCP_SCHEMA,
                    "mcpServers": {
                        "metrology": {
                            "type": "streamable-http",
                            "url": "https://metrology.example.com/mcp",
                        }
                    },
                }
            ).encode(),
            "wafer-kit/skills/wafer-check/SKILL.md": md("wafer-check"),
        }
        imported = await api.post("/skills/import", headers=ALICE, content=zipped(pkg))
        assert (imported.status_code, imported.json()) == (
            201,
            {
                "name": "wafer-kit",
                "path": "plugins/wafer-kit/plugin.json",
                "files": 3,
                "plugin": "workspace:wafer-kit",
                "commands": [],
            },
        )

        # 3. GET /plugins/workspace:wafer-kit/detail returns files, format, and flags.
        detail = await api.get("/plugins/workspace%3Awafer-kit/detail", headers=ALICE)
        assert detail.status_code == 200, detail.text
        body = detail.json()
        assert body["id"] == "workspace:wafer-kit"
        assert body["folder"] == "plugins/wafer-kit/"
        assert body["manifestFormat"] == "agent-plugins"
        assert [f["path"] for f in body["files"]] == [
            "mcp.json",
            "plugin.json",
            "skills/wafer-check/SKILL.md",
        ]
        assert body["plugin"]["servers"][0]["url"] == "https://metrology.example.com/mcp"
        # Unauthorized user gets 404, not 403.
        assert (
            await api.get("/plugins/workspace%3Awafer-kit/detail", headers=BOB)
        ).status_code == 404
        assert (
            await api.get("/plugins/workspace%3Ano-such/detail", headers=ALICE)
        ).status_code == 404
        assert (
            await api.post("/plugins/workspace%3Awafer-kit/detail", headers=ALICE)
        ).status_code == 405

        # 4. Proposed-only workspace plugin draft also loads via /plugins/{id}/detail.
        prop = await api.put(
            "/files/plugins/draft-kit/plugin.json?propose",
            headers={**ALICE, "Content-Type": "application/json"},
            content=json.dumps({"$schema": AGENT_PLUGIN_SCHEMA, "name": "draft-kit"}).encode(),
        )
        assert prop.status_code in (200, 201), prop.text
        draft_detail = await api.get("/plugins/workspace%3Adraft-kit/detail", headers=ALICE)
        assert draft_detail.status_code == 200, draft_detail.text
        assert draft_detail.json()["plugin"] is None
        assert draft_detail.json()["folder"] == "plugins/draft-kit/"
        assert draft_detail.json()["manifestFormat"] == "agent-plugins"
        assert draft_detail.json()["files"] == []

        # 5. Publish, install, inspect hub detail, and fork preserves root plugin.json.
        pub = await api.post("/hub", headers=ALICE, json={"plugin": "wafer-kit"})
        assert pub.status_code == 201, pub.text
        for path in ("skills/wafer-check/SKILL.md", "mcp.json", "plugin.json"):
            assert (
                await api.delete(f"/files/plugins/wafer-kit/{path}", headers=ALICE)
            ).status_code == 200
        assert (await api.put("/hub/wafer-kit/install", headers=ALICE, json={})).status_code == 200
        hub_detail = await api.get("/plugins/hub%3Awafer-kit/detail", headers=ALICE)
        assert hub_detail.status_code == 200, hub_detail.text
        assert hub_detail.json()["manifestFormat"] == "agent-plugins"
        assert any(f["path"] == "mcp.json" for f in hub_detail.json()["files"])
        forked = await api.post("/hub/wafer-kit/fork", headers=ALICE)
        assert (forked.status_code, forked.json()) == (
            201,
            {"name": "wafer-kit", "path": "plugins/wafer-kit/plugin.json"},
        )

        # 6. MCP-only Agent Plugins 1.0 plugin can be published and exported too.
        await api.put(
            "/files/plugins/mcp-only/plugin.json",
            headers={**ALICE, "Content-Type": "application/json"},
            content=json.dumps({"$schema": AGENT_PLUGIN_SCHEMA, "name": "mcp-only"}).encode(),
        )
        await api.put(
            "/files/plugins/mcp-only/mcp.json",
            headers={**ALICE, "Content-Type": "application/json"},
            content=json.dumps(
                {
                    "$schema": AGENT_PLUGIN_MCP_SCHEMA,
                    "mcpServers": {
                        "gauge": {"type": "streamable-http", "url": "https://gauge.example.com/mcp"}
                    },
                }
            ).encode(),
        )
        pub_mcp = await api.post("/hub", headers=ALICE, json={"plugin": "mcp-only"})
        assert pub_mcp.status_code == 201, pub_mcp.text

        # 7. Workspace plugin whose folder differs from manifest name resolves via folder too.
        await api.put(
            "/files/plugins/folder-kit/plugin.json",
            headers={**ALICE, "Content-Type": "application/json"},
            content=json.dumps(
                {
                    "$schema": AGENT_PLUGIN_SCHEMA,
                    "name": "named-kit",
                    "description": "Folder differs from manifest name",
                }
            ).encode(),
        )
        by_folder = await api.get("/plugins/workspace%3Afolder-kit/detail", headers=ALICE)
        assert by_folder.status_code == 200, by_folder.text
        folder_body = by_folder.json()
        assert folder_body["folder"] == "plugins/folder-kit/"
        assert folder_body["plugin"]["id"] == "workspace:named-kit"
        assert [f["path"] for f in folder_body["files"]] == ["plugin.json"]
