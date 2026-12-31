"""The routes of the skills API and the skill hub.

    GET    /skills              {skills, canSetDefaults, canPublish, hub, scripts}:
                                every skill you can use, with its modes; ?thread=<id>
                                includes that chat's
    PUT    /skills/<name>       {mode, scope?, thread?} -> that skill as you now see
                                it; scope user (default), workspace (editors) or chat
    PATCH  /skills/<name>       {name} -> renames that workspace skill under skills/
                                (editors), moving its folder, updating SKILL.md and modes
    DELETE /skills/<name>       deletes that workspace skill's folder (editors)
    GET    /skills/<name>/export  the skill as a .zip
    GET    /skills/run          {skills}: what a run gets (?thread=), files in base64;
                                storage tokens too
    POST   /skills/used         {thread, run?, skill, trigger: slash | model}; storage
                                tokens too
    POST   /skills/import       a .zip as the body (?filename=, ?replace=1) -> added
                                as skills/<name>/, or a plugin in Claude Code's
                                layout as plugins/<name>/ (editors; 409 when it
                                exists)

    GET    /plugins             {plugins}: your skills and the deployment's MCP servers,
                                grouped as plugins (plugin_catalog.py), with their
                                modes; ?thread=<id> includes that chat's. Without
                                storage, only the servers (the "+" menu works then too)
    PUT    /plugins/<id>        {mode, scope?, thread?} -> that plugin as you now see
                                it; scope user (default), workspace (editors) or chat.
                                A chat's auto turns its servers' chips on there
    GET    /plugins/<id>/export the plugin as a .zip in Claude Code's layout
    GET    /plugins/run         {skills, servers}: what a chat run gets (?thread=),
                                from the run's storage token only; the skills as
                                /skills/run gives them, and the MCP servers with
                                their configs (${VAR} unfilled), the tokens each
                                gets and its "+" menu entry, all as the user's
                                modes have them (off ones left out). Without
                                storage, no skills and the servers' own modes

    GET    /hub?q=              {skills, canInstall, canPublish, isAdmin}; ?awaiting=servers
                                only those with servers awaiting approval
    GET    /hub/<name>          its versions and one version's SKILL.md (?version=),
                                and the servers that version brings
    POST   /hub                 {skill} or {plugin} publishes that workspace skill, or
                                the workspace's plugins/<name>/ plugin (owners)
    PUT    /hub/<name>/install  {version?} installs or moves the pin (editors)
    DELETE /hub/<name>/install  uninstalls
    POST   /hub/<name>/fork     copies it into the workspace's skills/
    GET    /hub/<name>/diff?from=&to=   what changed between two versions
    POST   /hub/<name>/verify   {version, verified} (hub admins)
    POST   /hub/<name>/yank     {version, yanked, reason?} (publisher, hub admins)
    POST   /hub/<name>/reports  {reason, version?} (anyone who reads the workspace)
    DELETE /hub/<name>/reports?id=   dismisses a report (hub admins)
    POST   /hub/<name>/servers  {server, url, approved, access?} approves a plugin's
                                server at that exact URL, granting access, or takes
                                that back (hub admins)

Until storage is ready (or without a blob store), these are not served: 503
while storage starts, else 404.
"""

from __future__ import annotations

import asyncio
import base64
import logging
import math
import re
from collections.abc import Mapping
from typing import TYPE_CHECKING, Any

from fastapi import APIRouter, Request
from fastapi.responses import JSONResponse, Response

from . import tokens
from .access import Principal
from .identity import identify
from .paths import js_trim, utf16_len
from .plugin_catalog import PluginManifest, builtin_plugins, catalog, run_servers
from .request_body import MAX_JSON_BYTES, declares_json, parse_json, read_body
from .run_report import js_number
from .skill_catalog import Skill, plugin_id
from .skills import (
    MAX_ZIP_BYTES,
    HubConflictError,
    HubError,
    HubNotFoundError,
    InvalidModeError,
    SkillForbiddenError,
    SkillHub,
    SkillService,
    UnknownSkillError,
    parse_admins,
)
from .storage import Storage
from .storage_routes import (
    ALL_METHODS,
    _MalformedPath,
    decode_component,
    first_param,
    raw_path,
)
from .unserved import not_served
from .workspaces import WorkspaceError, resolve

if TYPE_CHECKING:
    from .tools import ExternalServer

logger = logging.getLogger("api")
router = APIRouter()
_OWN_PATH = re.compile(r"^/(skills|hub|plugins)(/|$)")
_NO_STORE = {"Cache-Control": "no-store"}
_ABSENT = object()


def send(status: int, body: Any) -> JSONResponse:
    return JSONResponse(body, status_code=status, headers=_NO_STORE)


def services(request: Request, storage: Storage | None = None) -> tuple[SkillService, SkillHub]:
    """
    This server's skill service and hub for a workspace's storage (the default
    one's unless given), made once per workspace: the blob cache lives as long
    as they do.
    """
    state = request.app.state
    storage = storage or state.storage
    made_for = getattr(state, "skills", None)
    if made_for is None or made_for[0] is not state.storage:
        made_for = state.skills = (state.storage, {})
    made = made_for[1].get(storage.workspace_id)
    if made is None:
        settings = state.settings
        service = SkillService(
            storage,
            settings.builtin_plugins_dir,
            settings.skill_scripts,
            settings.builtin_skills_dir,
        )
        made = made_for[1][storage.workspace_id] = (
            service,
            SkillHub(storage, service, parse_admins(settings.hub_admins)),
        )
    return made


async def read_json(request: Request) -> Any:
    """
    The JSON body: an empty body is {}, an array counts as
    an object, and anything else (too big, not JSON, a byte order mark) is None.
    """
    body = await read_body(request, MAX_JSON_BYTES)
    if body is None or (body and not declares_json(request)):
        return None
    try:
        value = parse_json(body.decode("utf-8", errors="replace") or "{}")
    except ValueError:
        return None
    if isinstance(value, list):
        return {}  # no properties to read
    return value if isinstance(value, dict) else None


_DECIMAL = re.compile(r"[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?")
_PREFIXED = re.compile(r"0([xX][0-9a-fA-F]+|[oO][0-7]+|[bB][01]+)")


def js_to_number(value: Any) -> float:
    """Number(value), for what JSON and query strings hold."""
    if isinstance(value, bool):
        return 1.0 if value else 0.0
    if isinstance(value, int | float):
        return float(value)
    if isinstance(value, list):
        return js_to_number(",".join(_js_string(v) for v in value))
    if not isinstance(value, str):
        return math.nan
    text = js_trim(value)
    if text == "":
        return 0.0
    if text in ("Infinity", "+Infinity", "-Infinity"):
        return -math.inf if text[0] == "-" else math.inf
    if _PREFIXED.fullmatch(text):
        return float(int(text, 0))
    if _DECIMAL.fullmatch(text):
        return float(text)
    return math.nan


def _js_string(value: Any) -> str:
    """String(value) of an array element, as Array.prototype.join writes it."""
    if value is None:
        return ""
    if isinstance(value, bool):
        return "true" if value else "false"
    if isinstance(value, int | float):
        return js_number(value)
    if isinstance(value, list):
        return ",".join(_js_string(v) for v in value)
    if isinstance(value, dict):
        return "[object Object]"
    return str(value)


def version(value: Any) -> int | None:
    """A version given, or None when there is none; HubError when it isn't a whole number from 1."""
    if value is None or value is _ABSENT or value == "":
        return None
    n = js_to_number(value)
    if not math.isfinite(n) or n != int(n) or n < 1:
        raise HubError("version must be a positive whole number")
    return int(n)


def required(value: Any, what: str = "version") -> int:
    n = version(value)
    if n is None:
        raise HubError(f"Say which {what}")
    return n


@router.api_route("/skills", methods=ALL_METHODS, include_in_schema=False)
@router.api_route("/skills/{rest:path}", methods=ALL_METHODS, include_in_schema=False)
@router.api_route("/hub", methods=ALL_METHODS, include_in_schema=False)
@router.api_route("/hub/{rest:path}", methods=ALL_METHODS, include_in_schema=False)
@router.api_route("/plugins", methods=ALL_METHODS, include_in_schema=False)
@router.api_route("/plugins/{rest:path}", methods=ALL_METHODS, include_in_schema=False)
async def skills_route(request: Request) -> Response:
    path = raw_path(request)
    if (
        not _OWN_PATH.match(path)
        or not await request.app.state.storage_ready()
        or request.app.state.storage.blobs is None
    ):
        if path.removesuffix("/") == "/plugins/run":
            return _run_without_storage(request)
        unserved = not_served(request)
        if unserved.status_code == 404 and path.removesuffix("/") == "/plugins":
            return _plugins_without_storage(request)
        return unserved
    is_hub = path == "/hub" or path.startswith("/hub/")
    is_plugins = path == "/plugins" or path.startswith("/plugins/")
    try:
        storage = request.app.state.storage
        # Only what a run needs takes the run's storage token (outside agents):
        # reading its skills and noting a use. Never another method on those paths
        # (PUT or DELETE /skills/run would change or delete a skill named "run").
        bare = path.removesuffix("/")
        for_run = (request.method == "GET" and bare in ("/skills/run", "/plugins/run")) or (
            request.method == "POST" and bare == "/skills/used"
        )
        principal = await identify(
            request, storage.access, request.app.state.settings.auth_secret, storage_tokens=for_run
        )
        if principal is None:
            return send(401, {"error": "Sign in first"})
        ws, _ = await resolve(
            request, request.app.state.workspaces, principal.user_id, principal.bound_ws
        )
        if is_plugins:
            skills, _ = services(request, storage.in_workspace(ws))
            tools = request.app.state.settings.tools
            servers = tools.servers if tools else {}
            return await route_plugins(request, skills, servers, principal, bare)
        try:
            parts = [
                decode_component(p)
                for p in path[len("/hub" if is_hub else "/skills") :].split("/")
                if p
            ]
        except _MalformedPath:
            return send(400, {"error": "Invalid skill name"})
        if len(parts) > 2:
            return send(404, {"error": "Not found"})
        skills, hub = services(request, storage.in_workspace(ws))
        route = route_hub if is_hub else route_skills
        return await route(request, skills, hub, principal.user_id, parts)
    except WorkspaceError as err:
        return send(err.status, {"error": str(err)})
    except (InvalidModeError, HubError) as err:
        return send(400, {"error": str(err)})
    except (UnknownSkillError, HubNotFoundError) as err:
        return send(404, {"error": str(err)})
    except SkillForbiddenError as err:
        return send(403, {"error": str(err)})
    except HubConflictError as err:
        return send(409, {"error": str(err)})
    except Exception:
        logger.exception("[skills] request failed")
        return send(500, {"error": "Skills request failed"})


RUN_TOKEN = (
    "This takes a run's storage token (X-Knowledge-Storage), as the app sends the chat agent"
)


def run_skill(skill: Skill, mode: str) -> dict[str, Any]:
    """A skill as a run gets it: its mode and its files in base64."""
    return {
        "name": skill.name,
        "plugin": plugin_id(skill),
        "mode": mode,
        "source": skill.source,
        "userInvocable": skill.user_invocable,
        "needsExecution": skill.needs_execution,
        "files": [
            {"path": f.path, "content": base64.b64encode(f.data).decode("ascii")}
            for f in skill.files
        ],
    }


def _run_caller(request: Request, via: str | None) -> bool:
    """GET /plugins/run names servers' URLs, commands and headers: with login on, only a chat run's token reads it."""
    return not request.app.state.settings.auth_secret or via == tokens.REMOTE_VIA


def _can_exchange(request: Request) -> bool:
    """Whether the agent says it sends servers with `tokenExchange` their token: ?supports=tokenExchange."""
    return "tokenExchange" in request.query_params.getlist("supports")


def _builtin_manifests(request: Request) -> list[PluginManifest]:
    """The built-in plugins, read once, for the routes served without storage."""
    state = request.app.state
    builtins = getattr(state, "builtin_plugin_manifests", None)
    if builtins is None:
        settings = state.settings
        builtins = state.builtin_plugin_manifests = builtin_plugins(
            settings.builtin_plugins_dir, settings.builtin_skills_dir
        )[0]
    return builtins


def _run_without_storage(request: Request) -> Response:
    """GET /plugins/run while storage isn't served: no skills, and the deployment's servers.

    A run's servers don't depend on storage, so a run started then still gets them,
    as it did when the agent read MCP_SERVERS itself.
    """
    if request.method != "GET":
        return send(405, {"error": "Method not allowed"})
    settings = request.app.state.settings
    claims = None
    if settings.auth_secret:
        claims = tokens.verify(
            request.headers.get(tokens.STORAGE_HEADER),
            settings.auth_secret,
            tokens.STORAGE_AUDIENCE,
        )
        if not claims:
            return send(401, {"error": "Sign in first"})
    if not _run_caller(request, claims.get("via") if claims else None):
        return send(401, {"error": RUN_TOKEN})
    servers = settings.tools.servers if settings.tools else {}
    run = run_servers(_builtin_manifests(request), servers, exchange=_can_exchange(request))
    return send(200, {"skills": [], "servers": run})


def _plugins_without_storage(request: Request) -> Response:
    """GET /plugins with no skills to serve: the built-in plugins' and MCP_SERVERS' servers.

    The chat's "+" menu (GET /tools) works without storage, so the Plugins view
    lists those configured servers then too. Skills reach no run without storage, so
    none are listed.
    """
    if request.method != "GET":
        return send(405, {"error": "Method not allowed"})
    state = request.app.state
    settings = state.settings
    if settings.auth_secret and not tokens.verify(
        request.headers.get(tokens.IDENTITY_HEADER), settings.auth_secret
    ):
        return send(401, {"error": "Sign in first"})
    servers = settings.tools.servers if settings.tools else {}
    plugins = catalog(_builtin_manifests(request), [], servers)
    # A built-in plugin's server that isn't configured leaves nothing to show without its skills.
    return send(
        200, {"plugins": [p for p in plugins if any(s["configured"] for s in p["servers"])]}
    )


async def route_plugins(
    request: Request,
    skills: SkillService,
    servers: Mapping[str, ExternalServer],
    principal: Principal,
    bare: str,
) -> Response:
    user_id = principal.user_id
    if bare == "/plugins":
        if request.method != "GET":
            return send(405, {"error": "Method not allowed"})
        plugins = await skills.plugins(user_id, servers, _thread(request))
        return send(200, {"plugins": plugins})
    if bare == "/plugins/run":
        if request.method != "GET":
            return send(405, {"error": "Method not allowed"})
        if not _run_caller(request, principal.via):
            return send(401, {"error": RUN_TOKEN})
        thread = _thread(request)
        run, run_servers = await asyncio.gather(
            skills.for_run(user_id, thread),
            skills.servers_for_run(user_id, servers, thread, exchange=_can_exchange(request)),
        )
        return send(
            200, {"skills": [run_skill(skill, mode) for skill, mode in run], "servers": run_servers}
        )
    try:
        parts = [decode_component(p) for p in bare[len("/plugins/") :].split("/")]
    except _MalformedPath:
        return send(400, {"error": "Invalid plugin id"})
    if len(parts) == 2 and parts[1] == "export":
        if request.method != "GET":
            return send(405, {"error": "Method not allowed"})
        name, zipped = await skills.export_plugin(user_id, parts[0], servers)
        headers = {**_NO_STORE, "Content-Disposition": f'attachment; filename="{name}.zip"'}
        return Response(zipped, media_type="application/zip", headers=headers)
    if len(parts) == 2 and parts[1] == "detail":
        if request.method != "GET":
            return send(405, {"error": "Method not allowed"})
        return send(200, await skills.plugin_detail(user_id, parts[0], servers, _thread(request)))
    if len(parts) != 1:
        return send(404, {"error": "Not found"})
    if request.method != "PUT":
        return send(405, {"error": "Method not allowed"})
    given = await read_json(request)
    if given is None:
        return send(400, {"error": "Invalid JSON body"})
    thread, scope = given.get("thread"), given.get("scope")
    return send(
        200,
        await skills.set_plugin_mode(
            user_id,
            parts[0],
            given.get("mode", _ABSENT),
            servers,
            "user" if scope is None else scope,
            thread if isinstance(thread, str) else None,
        ),
    )


def _thread(request: Request) -> str | None:
    return first_param(request, "thread") or None


def _short_string(value: Any) -> bool:
    return isinstance(value, str) and utf16_len(value) <= 200


async def route_skills(
    request: Request, skills: SkillService, hub: SkillHub, user_id: str, parts: list[str]
) -> Response:
    method = request.method
    name, action = (parts + [None, None])[:2]
    if method == "GET" and name == "run" and not action:
        run = await skills.for_run(user_id, _thread(request))
        # Skills only: GET /plugins/run adds the servers.
        return send(200, {"skills": [run_skill(skill, mode) for skill, mode in run]})
    if method == "POST" and name == "used" and not action:
        given = await read_json(request) or {}
        thread, run_id, skill, trigger = (
            given.get(k, _ABSENT) for k in ("thread", "run", "skill", "trigger")
        )
        run_value = "" if run_id is _ABSENT else run_id
        if (
            not _short_string(thread)
            or not thread
            or (run_id is not _ABSENT and not _short_string(run_id))
            or not isinstance(run_value, str)
            or not isinstance(skill, str)
            or not skill
            or trigger not in ("slash", "model")
        ):
            return send(400, {"error": "Say {thread, run?, skill, trigger: slash | model}"})
        found = await skills.find_for_thread(user_id, skill, thread)
        if found is None:
            return send(404, {"error": f"No skill named {skill}"})
        use = {"skill": found.name, "source": found.source, "trigger": trigger}
        await skills.record(user_id, thread, run_value, found.name, found.source, trigger)
        return send(200, use)
    if method == "GET" and not name:
        return send(200, await skills.list(user_id, _thread(request)))
    if method == "POST" and name == "import" and not action:
        data = await read_body(request, MAX_ZIP_BYTES)
        if data is None:
            return send(
                413, {"error": f"The .zip may be at most {MAX_ZIP_BYTES // 1024 // 1024} MB"}
            )
        replace = (first_param(request, "replace") or "") in ("1", "true")
        imported = await hub.import_zip(
            user_id, data, replace=replace, filename=first_param(request, "filename")
        )
        return send(201, imported)
    if method == "GET" and name and action == "detail" and len(parts) == 2:
        return send(200, await skills.detail(user_id, name, _thread(request)))
    if name and action == "try" and len(parts) == 2:
        if method == "PUT":
            given = await read_json(request)
            if given is None:
                return send(400, {"error": "Invalid JSON body"})
            return send(
                200, await skills.set_trial(user_id, name, given.get("thread"), given.get("files"))
            )
        if method == "DELETE":
            return send(200, await skills.clear_trial(user_id, name, _thread(request)))
    if method == "GET" and name and action == "export" and len(parts) == 2:
        zipped = await hub.export_zip(user_id, name)
        headers = {**_NO_STORE, "Content-Disposition": f'attachment; filename="{name}.zip"'}
        return Response(zipped, media_type="application/zip", headers=headers)
    if method == "PUT" and name and not action:
        given = await read_json(request)
        if given is None:
            return send(400, {"error": "Invalid JSON body"})
        thread = given.get("thread")
        scope = given.get("scope")
        return send(
            200,
            await skills.set_mode(
                user_id,
                name,
                given.get("mode", _ABSENT),
                "user" if scope is None else scope,
                thread if isinstance(thread, str) else None,
            ),
        )
    if method == "PATCH" and name and not action:
        given = await read_json(request)
        if given is None:
            return send(400, {"error": "Invalid JSON body"})
        return send(200, await hub.rename_skill(user_id, name, given.get("name"), _thread(request)))
    if method == "DELETE" and name and not action:
        return send(200, await hub.delete_skill(user_id, name))
    return send(405, {"error": "Method not allowed"})


async def route_hub(
    request: Request, skills: SkillService, hub: SkillHub, user_id: str, parts: list[str]
) -> Response:
    method = request.method
    name, action = (parts + [None, None])[:2]
    if method == "GET" and not name:
        awaiting = first_param(request, "awaiting")
        if awaiting not in (None, "servers"):
            return send(400, {"error": "awaiting can only be servers"})
        return send(
            200,
            await hub.list(user_id, first_param(request, "q") or "", awaiting == "servers"),
        )
    if method == "POST" and not name:
        given = await read_json(request)
        if given is not None and isinstance(given.get("plugin"), str) and "skill" not in given:
            return send(201, await hub.publish_plugin(user_id, given["plugin"]))
        if given is None or not isinstance(given.get("skill"), str) or "plugin" in given:
            return send(400, {"error": "Say which skill: {skill}, or which plugin: {plugin}"})
        return send(201, await hub.publish(user_id, given["skill"]))
    if method == "GET" and name and not action:
        return send(200, await hub.detail(user_id, name, version(first_param(request, "version"))))
    if name and action == "install" and len(parts) == 2:
        if method == "PUT":
            given = await read_json(request)
            if given is None:
                return send(400, {"error": "Invalid JSON body"})
            return send(200, await hub.install(user_id, name, version(given.get("version"))))
        if method == "DELETE":
            if not await hub.uninstall(user_id, name):
                return send(404, {"error": f"{name} isn't installed"})
            return send(200, {"name": name, "installed": None})
    if method == "POST" and name and action == "fork" and len(parts) == 2:
        return send(201, await hub.fork(user_id, name))
    if method == "GET" and name and action == "diff":
        before = required(first_param(request, "from"), "version to compare from")
        after = required(first_param(request, "to"), "version to compare to")
        return send(200, await hub.diff(user_id, name, before, after))
    if method == "POST" and name and action in ("verify", "yank"):
        given = await read_json(request)
        if given is None:
            return send(400, {"error": "Invalid JSON body"})
        v = required(given.get("version"))
        if action == "verify":
            return send(200, await hub.verify(user_id, name, v, given.get("verified") is not False))
        reason = given.get("reason")
        return send(
            200,
            await hub.yank(
                user_id,
                name,
                v,
                given.get("yanked") is not False,
                reason if isinstance(reason, str) else None,
            ),
        )
    if method == "POST" and name and action == "servers" and len(parts) == 2:
        given = await read_json(request)
        if given is None:
            return send(400, {"error": "Invalid JSON body"})
        return send(
            200,
            await hub.set_server_approval(
                user_id,
                name,
                given.get("server"),
                given.get("url"),
                given.get("approved") is not False,
                given.get("access", []),
            ),
        )
    if name and action == "reports":
        if method == "POST":
            given = await read_json(request)
            if given is None:
                return send(400, {"error": "Invalid JSON body"})
            return send(
                201,
                await hub.report(user_id, name, given.get("reason"), version(given.get("version"))),
            )
        if method == "DELETE":
            return send(
                200, await hub.dismiss_report(user_id, name, first_param(request, "id") or "")
            )
    return send(405, {"error": "Method not allowed"})
