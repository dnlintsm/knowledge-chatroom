"""Plugins (plugin_catalog.py): built-in plugin folders, and how GET /plugins groups skills and MCP servers."""

from __future__ import annotations

import base64
import json
import os
from dataclasses import replace
from pathlib import Path

import httpx
import pytest
from support import ALICE, BOB, SECRET, URL, Client, join, storage_token
from test_files import s3

from api.app import create_app
from api.config import Settings, settings_from_env
from api.plugin_catalog import builtin_plugins, catalog, parse_manifest, run_servers
from api.skill_catalog import SkillFile, chosen_mode, describe, skill_from_files, with_plugin
from api.skills_routes import RUN_TOKEN
from api.tools import ExternalServer, ToolsSettings, ToolUi, servers_from_env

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
        {
            "name": "papers",
            "configured": False,
            "label": None,
            "chip": None,
            "mode": None,
            "defaultMode": None,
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
