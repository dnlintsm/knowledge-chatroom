"""The storage API's routes.

    GET    /access                  {me, rootRole}
    GET    /access/users            the workspace's members: names, and emails for Owners and Admins
    GET    /access/people           the same, with sign-up and last-active times,
                                    workspace role and groups (workspace owners only)
    GET    /access/groups           the org tree, with direct members
    POST   /access/groups           {parentId|null, name}
    PATCH  /access/groups/<id>      {name}
    DELETE /access/groups/<id>      with its sub-groups
    PUT    /access/groups/<id>/members/<userId>    add a member
    DELETE /access/groups/<id>/members/<userId>    remove one
    GET    /access/grants?node=<id> grants on a node (no node = workspace)
    POST   /access/grants           {node|null, principalType, principalId, role}
    DELETE /access/grants/<id>
    GET    /access/audit?limit=&kind=&actor=&before=  {entries, next}: changes, newest
                                    first, a page at a time; next is the before of the
                                    following page

    GET    /nodes                   {types, rootRole, nodes}
    POST   /nodes                   {parentId|null, name} -> the new node (201)
    GET    /nodes/<id>              {node, lineage}, lineage top level first
    PATCH  /nodes/<id>              {name} -> rename
    DELETE /nodes/<id>              soft delete, with everything below it
    GET    /nodes/<id>/access       who can open it, their role and every source of it
    GET    /nodes/<id>/restriction  whether it is restricted, and what switching would change
    PUT    /nodes/<id>/restriction  {restricted, keep?: [{principalType, principalId}]} restrict
                                    it, keeping those users and groups, or lift it
    POST   /nodes/<id>/takeover     an Owner gives themselves Full access on a restricted node

    GET    /files?node=             the files at the root or in a node (?experiment=<id>:
                                    an experiment's)
    GET    /files?watch             change events (server-sent), those this user may see
    GET    /files/<path>?node=      the content (a signed store link for binary files
                                    when S3_PUBLIC_URL is set); ?versions: its history;
                                    ?version=<id>: one of its versions' content
    PUT    /files/<path>?node=      write it (If-None-Match: * only creates; If-Match:
                                    "<sha256>" only replaces that version); ?propose
                                    (&note=): propose it instead (201)
    PATCH  /files/<path>?node=      {path} -> rename
    DELETE /files/<path>?node=      soft delete

    GET    /experiments?node=<id>   {experiments} you can see, on a node (node=root: at
                                    the root) or anywhere
    POST   /experiments             {nodeId|null, title, hypothesis?, params?, results?,
                                    state?} -> a new draft (201), forked from its node
    GET    /experiments/<id>        one experiment
    PATCH  /experiments/<id>        {title?, hypothesis?, params?, results?, status?, state?}
    DELETE /experiments/<id>        soft delete, with its files
    GET    /experiments?deleted=1   {experiments} deleted ones you may restore, with
                                    deletedAt, deletedBy and restorable
    POST   /experiments/<id>/restore undo a delete, with the files deleted with it
    GET    /experiments/<id>/runs   {runs}: its Runs, newest first (?archived, ?deleted)
    POST   /experiments/<id>/runs   {label?, params?, inputs?, provenance?} -> another Run
                                    (201); 409 {running} while one runs
    GET    /runs?node=&descendants=&experiment=&archived  {runs} to compare, with each
                                    one's experiment {id, title, nodeId}
    GET    /runs/<id>               one Run, with its file record
    PATCH  /runs/<id>               {label?, archived?}
    DELETE /runs/<id>               soft delete (not while it runs); POST /runs/<id>/restore
    POST   /runs/<id>/finish        {results, state?: done|failed}; takes its file record
    POST   /runs/<id>/rerun         {experiment?: <its experiment>|null} -> the new Run (201)
    GET    /runs/<id>/reads         {reads}: the Rules versions its agents read
    GET    /runs/<id>/files         {files, taken}; /runs/<id>/files/<path> a recorded file
    Deprecated for a release, acting on the latest Run:
    POST   /experiments/runs        {nodeId?, title?, hypothesis?, params?, inputs?,
                                    rerunOf?, provenance?} -> a new run (201) with a report.md
    POST   /experiments/<id>/finish {results, state?: done|failed, run?} -> the finished run
    POST   /experiments/<id>/inputs {inputs: [{path, node?, experiment?, as?}]}
    GET    /experiments/<id>/reads  {reads}: the Rules versions its agents read while it ran
    PUT    /experiments/<id>/maintainer {userId, keepAsCollaborator?} -> {experiment|null}
    PUT    /experiments/<id>/collaborators/<user>  add one -> {experiment}
    DELETE /experiments/<id>/collaborators/<user>  remove one (or yourself) -> {experiment|null}
    POST   /experiments/import      {node, folder, destination?, title?, hypothesis?, status?,
                                    move?, pointer?} -> a folder as an experiment (201);
                                    ?preview answers what it would do (200)
    POST   /experiments/upload      multipart: a "meta" part {id, path, title, ...} and
                                    one part per file -> {experiment, lineage, created,
                                    files} (201)

    GET    /proposals?node=&experiment=&status=   proposals you can see (status:
                                    open (default), accepted, rejected, withdrawn, all)
    POST   /proposals               {experimentId, paths?, note?} -> promote an
                                    experiment's changes (201)
    GET    /proposals/promotable?experiment=<id>  what promoting would propose
    GET    /proposals/<id>          one proposal
    GET    /proposals/<id>/content  its proposed bytes
    POST   /proposals/<id>/accept|reject|withdraw

    GET    /experiments/<id>/comments  {threads}: its discussion, with what you may
                                    do with each comment (docs/discussion.md)
    POST   /experiments/<id>/comments  {body, runId?, threadId?} -> a comment or a
                                    reply (201); not while it is archived
    PATCH  /comments/<id>           {body}: its author edits it, keeping the old text
    DELETE /comments/<id>           its author deletes it; the maintainer, Owners and
                                    Admins remove someone else's (audited)
    GET    /comments/<id>/versions  {versions}: its earlier texts
    POST   /comments/<id>/resolve|reopen  a thread
    POST   /comments/<id>/conclusion  {text, path?, mode?: new|section} -> a
                                    proposal on the node from the thread (201)

    GET    /search?q=<text>         {results}: files you can read whose text or path
                                    matches, best first (search.py); &scope=<node id>
                                    only there and below, &near=<node id> or
                                    &experiment=<id> ranks files near there first,
                                    &limit= (at most 50)

    GET    /chats                   {threads, nextCursor}: your chats, most recently
                                    active first; ?agent=<id>, &archived (include
                                    archived ones), &limit= (at most 200), &cursor=
    GET    /chats/<id>              {chat, messages}: one of your chats, with its
                                    messages as of its latest run
    GET    /chats/<id>/run-metadata {lastRunId, messageIds}: what the next run needs
    GET    /chats/<id>/runs         {runs}: its runs' AG-UI events, in order
                                    (?limit=&cursor= returns a page and nextCursor)
    POST   /chats/<id>/runs         {agentId, runId, parentRunId?, events, messages,
                                    name?} -> the chat (201): saves a finished run,
                                    starting the chat on its first; 403 when the id
                                    is someone else's
    PATCH  /chats/<id>              {name?, archived?}
    DELETE /chats/<id>              for good, with its runs
    GET    /chats/<id>/share        {share, preview}: who the chat's shared copy is for
                                    (null when it isn't shared), and what sharing it
                                    now would show (chat_shares.py)
    PUT    /chats/<id>/share        {replaces, version?, users, groups} -> the share:
                                    `replaces` is {id, revision} of the share it
                                    changes, null for none; `version` is the
                                    preview's, for a new copy. 400 when someone or a
                                    group it names is gone, which is checked first;
                                    409 when the chat or its share changed since
    DELETE /chats/<id>/share        stops sharing it
    Chats are their user's alone (017_chats.sql): workspace owners don't see
    them, and storage tokens can't reach them.

    GET    /shared-chats            {chats, nextCursor}: copies others share with you
    GET    /shared-chats/<id>       {chat, messages}: one shared copy

Until the database has the migrations this server knows (db.py applies them
as it starts), these answer 503; without a database, 404. Paths are read as
sent: each segment is percent-decoded on its own, so a %2F stays inside its
segment.
"""

from __future__ import annotations

import asyncio
import contextlib
import json
import logging
import re
from datetime import datetime
from email.utils import format_datetime
from typing import Any
from urllib.parse import unquote

from fastapi import APIRouter, Request
from fastapi.responses import JSONResponse, Response, StreamingResponse

from . import tokens, uploads
from .access import ROLES, AccessError, ForbiddenError, LastOwnerError, PipelineScope, is_uuid
from .blobs import attachment_disposition
from .chat_shares import ChatShareChangedError, ChatShareError
from .chats import MAX_RUN_PAGE, ChatError, ChatTakenError
from .comments import CommentChangedError, CommentError, CommentGoneError
from .experiments import (
    ANYWHERE,
    ExperimentError,
    ExperimentExistsError,
    ExperimentPlaceGoneError,
    clean_input,
)
from .files import ANY_VERSION, FileChangedError, FileExistsError_
from .identity import identify
from .nodes import NodeError, NodeNotFoundError
from .paths import (
    InvalidPathError,
    clean_mime,
    is_text_file,
    js_trim,
    kind_for_path,
    normalize_path,
    utf16_len,
)
from .pipelines import PIPELINE_HEADER, PipelineRefused
from .proposals import (
    EVERYWHERE,
    ProposalBaseChangedError,
    ProposalChangedError,
    ProposalError,
    ProposalHeldError,
)
from .request_body import MAX_JSON_BYTES, json_object, parse_body, parse_json, read_body, read_json
from .run_report import js_json
from .runs import RunError, RunNotYoursError, RunRunningError, RunStillRunningError
from .search import SearchError
from .session import NOT_SEEN, Session
from .unserved import ALL_METHODS, not_served
from .workspaces import WorkspaceError, resolve

logger = logging.getLogger("api")
router = APIRouter()
_BAD_ESCAPE = re.compile(r"%(?![0-9a-fA-F]{2})")
# The prefixes as sent. Starlette routes on the decoded path, so /%61ccess or
# /access%2Fusers reach these routes too. They are not served (404), so a
# storage token's limits (agent_refusal) always see the section the handlers
# act on.
_OWN_PATH = re.compile(
    r"^/(access|nodes|files|experiments|runs|proposals|search|chats|shared-chats|comments)(/|$)"
)
# A file watch's keep-alive comment, so idle connections are not cut.
HEARTBEAT_SECONDS = 25.0
# Stored bytes are served from the app's origin, so a file opened as a page (an
# HTML file, an SVG with a script) must not run as the app: no scripts, no
# same-origin access, and no sniffing past the declared type.
STORED_CONTENT_HEADERS = {"Content-Security-Policy": "sandbox", "X-Content-Type-Options": "nosniff"}


class _MalformedPath(Exception):
    """A path decodeURIComponent would refuse (a stray % or bytes that aren't UTF-8)."""


def decode_component(segment: str) -> str:
    """decodeURIComponent: percent escapes as UTF-8, failing where JavaScript fails."""
    if _BAD_ESCAPE.search(segment):
        raise _MalformedPath(segment)
    try:
        return unquote(segment, errors="strict")
    except UnicodeDecodeError as err:
        raise _MalformedPath(segment) from err


def json_response(status: int, body: Any) -> JSONResponse:
    return JSONResponse(body, status_code=status)


def error(status: int, message: str, **extra: Any) -> JSONResponse:
    return JSONResponse({"error": message, **extra}, status_code=status)


def versions_named(header: str | None) -> list[str] | None:
    """
    The versions an If-Match header names: each a file's sha256 (its ETag, with
    or without the quotes) or `*` for any. None without the header.
    """
    if header is None:
        return None
    names = [js_trim(part).removeprefix("W/").strip('"') for part in header.split(",")]
    return [ANY_VERSION if name == "*" else name for name in names if name]


def raw_path(request: Request) -> str:
    return (request.scope.get("raw_path") or request.scope["path"].encode()).decode("latin-1")


def first_param(request: Request, name: str) -> str | None:
    """URLSearchParams.get: the first value, not Starlette's last."""
    values = request.query_params.getlist(name)
    return values[0] if values else None


def parse_int(value: str) -> int | None:
    """Number.parseInt: leading digits after optional spaces and sign; None for NaN."""
    match = re.match(r"\s*([+-]?\d+)", value)
    return int(match.group(1)) if match else None


def optional_id(value: Any) -> str | bool | None:
    """A string, None for null or missing, or False when it is something else."""
    if value is None:
        return None
    return value if isinstance(value, str) else False


# Claude never deletes experiments, so it doesn't see or undo deletes either.
DELETED_REFUSED = "Claude doesn't list or restore deleted experiments"
RUNS_DELETED_REFUSED = "Claude doesn't list or restore deleted runs"


def agent_refusal(request: Request) -> str | None:
    """Why Claude, through a storage token, may not make this request."""
    method = request.method
    section, *rest = raw_path(request).split("/")[1:]
    sub = "/".join(rest)
    if section in ("chats", "shared-chats"):
        return "Chat history stays with its user: storage tokens can't reach it"
    if section == "experiments" and sub == "" and "deleted" in request.query_params:
        return DELETED_REFUSED
    if (
        section == "experiments"
        and "deleted" in request.query_params
        and re.fullmatch(r"[^/]+/runs", sub)
    ):
        return RUNS_DELETED_REFUSED
    if section == "nodes" and re.fullmatch(r"[^/]+/similarity", sub):
        return "Process rankings are available only to signed-in users"
    if section == "nodes" and re.fullmatch(r"[^/]+/(access|restriction|takeover)", sub):
        return "Claude doesn't manage access"
    if method in ("GET", "HEAD"):
        return "Claude doesn't manage access" if section == "access" and sub != "" else None
    # Claude reads discussion and proposes conclusions; it doesn't take part (docs/discussion.md).
    if section == "comments":
        return (
            None
            if method == "POST" and re.fullmatch(r"[^/]+/conclusion", sub)
            else "Claude doesn't write comments"
        )
    if section == "experiments" and re.fullmatch(r"[^/]+/comments", sub):
        return "Claude doesn't write comments"
    if section == "files":
        if method != "PUT":
            return "Claude doesn't rename or delete files"
        if "propose" in request.query_params or first_param(request, "experiment"):
            return None
        if first_param(request, "node"):
            return "Claude's writes in a knowledge node are proposals: add ?propose"
        try:
            skill = (
                kind_for_path(normalize_path("/".join(decode_component(p) for p in sub.split("/"))))
                == "skill"
            )
        except _MalformedPath, InvalidPathError:
            return None  # the file route answers bad paths itself
        return "Claude's changes to skills are proposals: add ?propose" if skill else None
    if section == "nodes":
        return None if method == "POST" and sub == "" else "Claude doesn't rename or delete nodes"
    if section == "experiments":
        if method == "POST" and sub == "upload":
            return "Uploading an experiment adds nodes and is its user's own: storage tokens can't use /experiments/upload"
        if method == "POST" and sub == "import":
            return "Importing a folder as an experiment is its user's own: storage tokens can't use /experiments/import"
        if method == "POST" and sub in ("", "runs"):
            return None
        if method == "PATCH" and sub != "" and "/" not in sub:
            return None
        if method == "POST" and re.fullmatch(r"[^/]+/(inputs|finish|runs)", sub):
            return None
        if re.fullmatch(r"[^/]+/(maintainer|collaborators/[^/]+)", sub):
            return "Claude doesn't hand experiments over or choose who works on them"
        if re.fullmatch(r"[^/]+/restore", sub):
            return DELETED_REFUSED
        return "Claude doesn't delete experiments or move folders into them"
    if section == "runs":
        # Starting, finishing, rerunning and labelling; archiving is refused by the route.
        if method == "POST" and re.fullmatch(r"[^/]+/(finish|rerun)", sub):
            return None
        if method == "PATCH" and sub != "" and "/" not in sub:
            return None
        return RUNS_DELETED_REFUSED if sub.endswith("/restore") else "Claude doesn't delete runs"
    if section == "proposals":
        return (
            None
            if method == "POST" and sub == ""
            else "Claude doesn't accept, reject or withdraw proposals"
        )
    if section == "access":
        return "Claude doesn't manage access"
    return "Claude can't do that with a storage token"


# What each operation lets a pipeline do, for its refusals (docs/pipeline-identities.md, decision 3).
OPERATION_VERBS = {
    "read": "read here",
    "write": "write files or propose changes",
    "runs": "create experiments or start and finish runs",
    "upload": "upload experiments or add nodes",
}


def operation_for(request: Request) -> str:
    """The operation a request needs from a pipeline."""
    method = request.method
    section, *rest = raw_path(request).split("/")[1:]
    sub = "/".join(rest)
    if method in ("GET", "HEAD") or section in ("search", "access"):
        return "read"
    if section in ("files", "proposals"):
        return "write"
    if section == "nodes" or (section == "experiments" and sub == "upload"):
        return "upload"
    return "runs"


def _as_pipeline(refusal: str) -> str:
    """Claude's refusal, worded for a pipeline: it has the same limits."""
    return (
        refusal.replace("Claude's", "A pipeline's")
        .replace("Claude doesn't", "A pipeline doesn't")
        .replace("Claude can't", "A pipeline can't")
        .replace("Claude never", "A pipeline never")
        .replace("storage tokens can't", "pipeline keys can't")
        .replace("with a storage token", "with its key")
    )


def pipeline_refusal(request: Request, scope: PipelineScope) -> str | None:
    """
    Why a pipeline may not make this request: Claude's limits (agent_refusal),
    except an upload when it has that operation, then the operation it needs.
    """
    section, *rest = raw_path(request).split("/")[1:]
    if section == "comments" or (
        section == "experiments" and re.fullmatch(r"[^/]+/comments", "/".join(rest))
    ):
        return "A pipeline can't reach comments"
    # A change stream delivers without another request, so a key revoked while
    # it is open would keep reading. Pipelines list again instead.
    if section == "files" and "watch" in request.query_params:
        return "A pipeline can't watch for changes: list the files again instead"
    upload = request.method == "POST" and section == "experiments" and "/".join(rest) == "upload"
    if not upload:
        refusal = agent_refusal(request)
        if refusal:
            return _as_pipeline(refusal)
    needed = operation_for(request)
    if needed not in scope.operations:
        return (
            f"This pipeline can't {OPERATION_VERBS[needed]}: it doesn't have the {needed} operation"
        )
    return None


async def _session(request: Request) -> Session | Response:
    """This request's Session, in its workspace (workspaces.resolve), or the answer when it is refused."""
    state = request.app.state
    storage = state.storage
    key = request.headers.get(PIPELINE_HEADER)
    if key is not None:
        if not state.settings.pipelines:
            return error(401, "Pipelines are off on this server (PIPELINES)")
        if request.headers.get(tokens.IDENTITY_HEADER) or request.headers.get(
            tokens.STORAGE_HEADER
        ):
            return error(400, "Send a pipeline key or sign in, not both")
        try:
            principal, _ = await state.pipelines.authenticate(key)
        except PipelineRefused as err:
            return error(401, str(err), reason=err.reason)
    else:
        principal = await identify(
            request, storage.access, state.settings.auth_secret, storage_tokens=True
        )
    if principal is None:
        return error(401, "Sign in to use the workspace")
    if principal.pipeline is not None:
        refusal = pipeline_refusal(request, principal.pipeline)
        if refusal:
            return error(403, refusal)
    elif principal.via:
        refusal = agent_refusal(request)
        if refusal:
            return error(403, refusal)
    try:
        ws, membership = await resolve(
            request, state.workspaces, principal.user_id, principal.bound_ws
        )
    except WorkspaceError as err:
        return error(err.status, str(err))
    here = storage.in_workspace(ws)
    return Session(here, here.access, principal, membership)


async def _serve(request: Request, handler, unserved=None) -> Response:
    """
    Serves a request with `handler`. Not served (unserved.not_served): another
    spelling of the path, storage that isn't open yet, and what `unserved` says.
    """
    if (
        not _OWN_PATH.match(raw_path(request))
        or not await request.app.state.storage_ready()
        or (unserved and unserved(request))
    ):
        return not_served(request)
    try:
        session = await _session(request)
        if isinstance(session, Response):
            return session
        return await handler(request, session)
    except _MalformedPath:
        # A percent-escape that isn't one (%zz, a lone %), wherever a handler decodes an id.
        return error(400, "Malformed path encoding")
    except NodeNotFoundError as err:
        return error(404, str(err))
    except (ForbiddenError, ChatTakenError) as err:
        return error(403, str(err))
    except ExperimentExistsError as err:
        return error(409, str(err), exists=True)
    except ExperimentPlaceGoneError as err:
        return error(409, str(err))
    except FileExistsError_ as err:
        return error(412, str(err), exists=True)
    except FileChangedError as err:
        return error(412, str(err), changed=True, sha256=err.sha256)
    except ProposalBaseChangedError as err:
        return error(409, str(err), changed=True, sha256=err.sha256)
    except ProposalChangedError as err:
        return error(409, str(err), changed=True)
    except ProposalHeldError as err:
        return error(409, str(err), openProposal=err.proposal_id)
    except CommentGoneError as err:
        return error(409, str(err), gone=True)
    except (CommentChangedError, ChatShareChangedError) as err:
        return error(409, str(err), changed=True)
    except LastOwnerError as err:
        return error(409, str(err))
    except RunRunningError as err:
        return error(409, str(err), running=err.number)
    except RunStillRunningError as err:
        return error(409, str(err))
    except RunNotYoursError as err:
        return error(409, str(err), running=err.number)
    except (
        NodeError,
        AccessError,
        InvalidPathError,
        ExperimentError,
        RunError,
        ProposalError,
        SearchError,
        ChatError,
        ChatShareError,
        CommentError,
    ) as err:
        return error(400, str(err))
    except Exception:
        logger.exception("[storage] request failed")
        return error(500, "Storage error")


@router.api_route("/nodes", methods=ALL_METHODS, include_in_schema=False)
@router.api_route("/nodes/{rest:path}", methods=ALL_METHODS, include_in_schema=False)
async def nodes_route(request: Request) -> Response:
    return await _serve(request, handle_nodes)


@router.api_route("/access", methods=ALL_METHODS, include_in_schema=False)
@router.api_route("/access/{rest:path}", methods=ALL_METHODS, include_in_schema=False)
async def access_route(request: Request) -> Response:
    return await _serve(request, handle_access)


def _no_blob_store(request: Request) -> bool:
    """File content needs the blob store; without one the route is not served."""
    return request.app.state.storage.blobs is None


@router.api_route("/files", methods=ALL_METHODS, include_in_schema=False)
@router.api_route("/files/{rest:path}", methods=ALL_METHODS, include_in_schema=False)
async def files_route(request: Request) -> Response:
    return await _serve(request, handle_files, _no_blob_store)


def _experiment_path(request: Request) -> str:
    """What follows /experiments/, decoded as a whole (as JavaScript's decodeURIComponent would)."""
    return decode_component(re.sub(r"^/experiments/?", "", raw_path(request)))


@router.api_route("/experiments", methods=ALL_METHODS, include_in_schema=False)
@router.api_route("/experiments/{rest:path}", methods=ALL_METHODS, include_in_schema=False)
async def experiments_route(request: Request) -> Response:
    return await _serve(request, handle_experiments, _no_blob_store)


@router.api_route("/runs", methods=ALL_METHODS, include_in_schema=False)
@router.api_route("/runs/{rest:path}", methods=ALL_METHODS, include_in_schema=False)
async def runs_route(request: Request) -> Response:
    return await _serve(request, handle_runs, _no_blob_store)


@router.api_route("/search", methods=ALL_METHODS, include_in_schema=False)
@router.api_route("/search/{rest:path}", methods=ALL_METHODS, include_in_schema=False)
async def search_route(request: Request) -> Response:
    return await _serve(request, handle_search)


async def handle_search(request: Request, session: Session) -> Response:
    if not re.fullmatch(r"/search/?", raw_path(request)):
        return error(404, "Not found")
    if request.method != "GET":
        return error(405, "Method not allowed")
    limit = parse_int(first_param(request, "limit") or "")
    results = await session.search(
        first_param(request, "q") or "",
        scope=first_param(request, "scope") or None,
        near=first_param(request, "near") or None,
        near_experiment=first_param(request, "experiment") or None,
        limit=limit,
    )
    return json_response(200, {"results": results})


# Chat runs carry tool results and attachments, so they may be large.
MAX_RUN_BYTES = 32 * 1024 * 1024
RUN_SHAPE = "Expected {agentId, runId: string, parentRunId?: string, events, messages: array, name?: string}"


@router.api_route("/chats", methods=ALL_METHODS, include_in_schema=False)
@router.api_route("/chats/{rest:path}", methods=ALL_METHODS, include_in_schema=False)
async def chats_route(request: Request) -> Response:
    return await _serve(request, handle_chats)


def _absent_null_or_string(body: dict[str, Any], key: str) -> bool:
    return body.get(key) is None or isinstance(body[key], str)


async def read_run(request: Request) -> dict[str, Any] | Response:
    """A POST /chats/<id>/runs body, or the answer refusing it."""
    data = await read_body(request, MAX_RUN_BYTES)
    if data is None:
        return error(413, f"A run may be at most {MAX_RUN_BYTES} bytes")
    try:
        body = await parse_body(data)
    except ValueError, RecursionError:
        body = None
    if (
        not isinstance(body, dict)
        or not isinstance(body.get("agentId"), str)
        or not isinstance(body.get("runId"), str)
        or not isinstance(body.get("events"), list)
        or not isinstance(body.get("messages"), list)
        or not _absent_null_or_string(body, "parentRunId")
        or not _absent_null_or_string(body, "name")
    ):
        return error(400, RUN_SHAPE)
    return body


async def handle_chats(request: Request, session: Session) -> Response:
    parts = raw_path(request).split("/")[2:]  # after /chats
    try:
        chat_id = decode_component(parts[0]) if parts and parts[0] else None
    except _MalformedPath:
        return error(400, "Malformed chat id")
    sub = "/".join(parts[1:])
    method = request.method

    if not chat_id:
        if method != "GET":
            return error(405, "Method not allowed")
        return json_response(
            200,
            await session.chats(
                agent_id=first_param(request, "agent") or None,
                include_archived="archived" in request.query_params,
                limit=parse_int(first_param(request, "limit") or ""),
                cursor=first_param(request, "cursor") or None,
            ),
        )

    if sub == "run-metadata":
        if method != "GET":
            return error(405, "Method not allowed")
        metadata = await session.chat_run_metadata(chat_id)
        return json_response(200, metadata) if metadata else error(404, "Chat not found")

    if sub == "runs":
        if method == "GET":
            raw_limit = first_param(request, "limit")
            cursor = first_param(request, "cursor")
            if raw_limit is not None:
                if not re.fullmatch(r"[1-9][0-9]?", raw_limit) or int(raw_limit) > MAX_RUN_PAGE:
                    return error(400, f"Expected a run page limit from 1 to {MAX_RUN_PAGE}")
                page = await session.chat_run_page(chat_id, int(raw_limit), cursor)
                return (
                    json_response(200, page) if page is not None else error(404, "Chat not found")
                )
            if cursor is not None:
                return error(400, "A run cursor requires a limit")
            runs = await session.chat_runs(chat_id)
            return (
                json_response(200, {"runs": runs})
                if runs is not None
                else error(404, "Chat not found")
            )
        if method != "POST":
            return error(405, "Method not allowed")
        body = await read_run(request)
        if isinstance(body, Response):
            return body
        run = {
            key: body.get(key)
            for key in ("agentId", "runId", "parentRunId", "events", "messages", "name")
        }
        return json_response(201, await session.append_chat_run(chat_id, run))
    if sub == "share":
        return await _chat_share(request, session, chat_id)
    if sub:
        return error(404, "Not found")

    if method == "GET":
        chat = await session.chat(chat_id)
        return json_response(200, chat) if chat else error(404, "Chat not found")
    if method == "PATCH":
        body = await read_json(request)
        if (
            body is None
            or not _absent_null_or_string(body, "name")
            or ("archived" in body and not isinstance(body["archived"], bool))
        ):
            return error(400, "Expected {name?: string, archived?: boolean}")
        changes = {key: body[key] for key in ("name", "archived") if key in body}
        found = await session.update_chat(chat_id, **changes)
        return json_response(200, found) if found else error(404, "Chat not found")
    if method == "DELETE":
        deleted = await session.remove_chat(chat_id)
        return json_response(200, {"deleted": chat_id}) if deleted else error(404, "Chat not found")
    return error(405, "Method not allowed")


SHARE_EXPECTED = (
    "Expected {replaces: {id, revision} or null, version?: string, "
    "users: user ids, groups: group ids}"
)


def _ids(value: Any) -> bool:
    return isinstance(value, list) and all(isinstance(item, str) for item in value)


def _share_named(value: Any) -> bool:
    return (
        isinstance(value, dict)
        and isinstance(value.get("id"), str)
        and type(value.get("revision")) is int
    )


async def _chat_share(request: Request, session: Session, chat_id: str) -> Response:
    """The shared copy of one of the user's chats: see it, set it, stop sharing."""
    if request.method == "GET":
        found = await session.chat_share(chat_id)
        return json_response(200, found) if found else error(404, "Chat not found")
    if request.method == "PUT":
        body = await read_json(request)
        if (
            body is None
            or "replaces" not in body
            or not (body["replaces"] is None or _share_named(body["replaces"]))
            or not _absent_null_or_string(body, "version")
            or not _ids(body.get("users"))
            or not _ids(body.get("groups"))
        ):
            return error(400, SHARE_EXPECTED)
        replaces = body["replaces"]
        share = await session.share_chat(
            chat_id,
            replaces=(replaces["id"], replaces["revision"]) if replaces else None,
            version=body.get("version"),
            users=body["users"],
            groups=body["groups"],
        )
        return json_response(200, share) if share else error(404, "Chat not found")
    if request.method == "DELETE":
        share_id = await session.unshare_chat(chat_id)
        return (
            json_response(200, {"deleted": share_id})
            if share_id
            else error(404, "This chat isn't shared")
        )
    return error(405, "Method not allowed")


@router.api_route("/shared-chats", methods=ALL_METHODS, include_in_schema=False)
@router.api_route("/shared-chats/{rest:path}", methods=ALL_METHODS, include_in_schema=False)
async def shared_chats_route(request: Request) -> Response:
    return await _serve(request, handle_shared_chats)


async def handle_shared_chats(request: Request, session: Session) -> Response:
    share_id = "/".join(decode_component(p) for p in raw_path(request).split("/")[2:])
    if request.method != "GET":
        return error(405, "Method not allowed")
    if share_id:
        found = await session.shared_chat(share_id)
        return json_response(200, found) if found else error(404, "Shared chat not found")
    return json_response(
        200,
        await session.shared_chats(
            limit=parse_int(first_param(request, "limit") or ""),
            cursor=first_param(request, "cursor") or None,
        ),
    )


@router.api_route("/proposals", methods=ALL_METHODS, include_in_schema=False)
@router.api_route("/proposals/{rest:path}", methods=ALL_METHODS, include_in_schema=False)
async def proposals_route(request: Request) -> Response:
    return await _serve(request, handle_proposals, _no_blob_store)


@router.api_route("/comments", methods=ALL_METHODS, include_in_schema=False)
@router.api_route("/comments/{rest:path}", methods=ALL_METHODS, include_in_schema=False)
async def comments_route(request: Request) -> Response:
    return await _serve(request, handle_comments)


EDIT_EXPECTED = (
    "Expected {body: string, editedAt: the comment's editedAt you edited, or null if it had none}"
)
COMMENT_EXPECTED = "Expected {body: string, runId?: run id, threadId?: comment id}"
CONCLUSION_EXPECTED = (
    'Expected {text: string, path?: string, mode?: "new"|"section", base?: sha256 or null}'
)


async def handle_comments(request: Request, session: Session) -> Response:
    """One comment: edit, delete or remove, its earlier texts, resolving and concluding a thread."""
    parts = [decode_component(p) for p in raw_path(request).split("/")[2:]]  # after /comments
    comment_id = parts[0] if parts else ""
    action = "/".join(parts[1:])
    method = request.method
    if not comment_id:
        return error(404, "Comment not found")
    if action == "":
        if method == "PATCH":
            body = await read_json(request)
            if (
                body is None
                or not isinstance(body.get("body"), str)
                or "editedAt" not in body
                or not (body["editedAt"] is None or isinstance(body["editedAt"], str))
            ):
                return error(400, EDIT_EXPECTED)
            return json_response(
                200, await session.edit_comment(comment_id, body["body"], body["editedAt"])
            )
        if method == "DELETE":
            return json_response(200, await session.delete_comment(comment_id))
        return error(405, "Method not allowed")
    if action == "versions":
        if method != "GET":
            return error(405, "Method not allowed")
        return json_response(200, {"versions": await session.comment_versions(comment_id)})
    if action in ("resolve", "reopen"):
        if method != "POST":
            return error(405, "Method not allowed")
        return json_response(
            200, await session.set_thread_resolved(comment_id, action == "resolve")
        )
    if action == "conclusion":
        if method != "POST":
            return error(405, "Method not allowed")
        body = await read_json(request)
        if (
            body is None
            or not isinstance(body.get("text"), str)
            or not (body.get("path") is None or isinstance(body.get("path"), str))
            or body.get("mode", "new") not in ("new", "section")
            or not (body.get("base") is None or isinstance(body.get("base"), str))
        ):
            return error(400, CONCLUSION_EXPECTED)
        return json_response(
            201,
            await session.propose_conclusion(
                comment_id,
                body["text"],
                body.get("path"),
                body.get("mode", "new"),
                body.get("base"),
            ),
        )
    return error(404, "Not found")


async def handle_nodes(request: Request, session: Session) -> Response:
    # The id is decoded on its own, so a %2F stays part of it.
    raw_id, _, sub = re.sub(r"^/nodes/?", "", raw_path(request)).partition("/")
    node_id = decode_component(raw_id)
    method = request.method
    if not node_id:
        if method == "GET":
            return json_response(200, await session.tree())
        if method == "POST":
            body = await read_json(request)
            parent_id = optional_id(body.get("parentId")) if body else None
            if not body or not isinstance(body.get("name"), str) or parent_id is False:
                return error(400, "Expected {parentId: string | null, name: string}")
            return json_response(201, await session.create_node(parent_id, body["name"]))  # pyrefly: ignore[bad-argument-type]
        return error(405, "Method not allowed")

    if sub == "similarity":
        service = request.app.state.similarity
        if not service:
            return error(404, "Not found")
        if method not in ("GET", "POST"):
            return error(405, "Method not allowed")
        params = request.query_params
        result = await service.query(
            session,
            node_id,
            params.get("dimensions", "1100"),
            params.get("topN", "10"),
            method == "POST",
            params.get("refresh") == "true",
        )
        return JSONResponse(result, headers={"Cache-Control": "private, no-store"})
    if sub == "access":
        if method != "GET":
            return error(405, "Method not allowed")
        return json_response(200, await session.node_access(node_id))
    if sub == "restriction":
        if method == "GET":
            return json_response(200, await session.restriction(node_id))
        if method == "PUT":
            body = await read_json(request)
            keep = body.get("keep", []) if body else None
            if (
                not body
                or not isinstance(body.get("restricted"), bool)
                or not isinstance(keep, list)
                or not all(
                    isinstance(k, dict)
                    and k.get("principalType") in ("user", "group")
                    and isinstance(k.get("principalId"), str)
                    for k in keep
                )
            ):
                return error(
                    400,
                    "Expected {restricted: boolean, keep?: [{principalType: user|group, principalId}]}",
                )
            keep = [(k["principalType"], k["principalId"]) for k in keep]
            return json_response(
                200, await session.set_restricted(node_id, body["restricted"], keep)
            )
        return error(405, "Method not allowed")
    if sub == "takeover":
        if method != "POST":
            return error(405, "Method not allowed")
        return json_response(200, await session.take_over(node_id))
    if sub:
        return error(404, "Not found")
    if method == "GET":
        lineage = await session.lineage(node_id)
        return json_response(200, {"node": lineage[-1], "lineage": lineage})
    if method == "PATCH":
        body = await read_json(request)
        if not body or not isinstance(body.get("name"), str):
            return error(400, "Expected {name: string}")
        node = await session.rename_node(node_id, body["name"])
        return json_response(200, node) if node else error(404, "Node not found")
    if method == "DELETE":
        if await session.delete_node(node_id):
            return json_response(200, {"deleted": node_id})
        return error(404, "Node not found")
    return error(405, "Method not allowed")


async def handle_access(request: Request, session: Session) -> Response:
    parts = [decode_component(p) for p in raw_path(request).split("/")[2:]]  # after /access
    section, ident, sub, sub_id = (parts + [""] * 4)[:4]
    method = request.method

    def not_found() -> Response:
        return error(404, "Not found")

    def done(ok: bool) -> Response:
        return json_response(200, {"ok": True}) if ok else not_found()

    if not section:
        if method != "GET":
            return error(405, "Method not allowed")
        return json_response(200, {"me": await session.me(), "rootRole": await session.role(None)})

    if section == "users" and not ident and method == "GET":
        return json_response(200, {"users": await session.users()})

    if section == "people" and not ident and method == "GET":
        return json_response(200, {"people": await session.people()})

    if section == "groups":
        if not ident:
            if method == "GET":
                return json_response(200, {"groups": await session.groups()})
            if method == "POST":
                body = await read_json(request)
                parent_id = optional_id(body.get("parentId")) if body else None
                if not body or not isinstance(body.get("name"), str) or parent_id is False:
                    return error(400, "Expected {parentId: string | null, name: string}")
                return json_response(
                    201,
                    {"id": await session.create_group(parent_id, body["name"])},  # pyrefly: ignore[bad-argument-type]
                )
        elif not sub:
            if method == "PATCH":
                body = await read_json(request)
                if not body or not isinstance(body.get("name"), str):
                    return error(400, "Expected {name: string}")
                return done(await session.rename_group(ident, body["name"]))
            if method == "DELETE":
                return done(await session.delete_group(ident))
        elif sub == "members" and sub_id and method in ("PUT", "DELETE"):
            return done(await session.set_member(ident, sub_id, method == "PUT"))

    if section == "grants":
        if not ident and method == "GET":
            return json_response(
                200, {"grants": await session.grants(first_param(request, "node") or None)}
            )
        if not ident and method == "POST":
            body = await read_json(request)
            node = optional_id(body.get("node")) if body else None
            if (
                not body
                or node is False
                or body.get("principalType") not in ("user", "group")
                or not isinstance(body.get("principalId"), str)
                or body.get("role") not in ROLES
            ):
                return error(
                    400,
                    'Expected {node: string | null, principalType: "user" | "group", principalId, role}',
                )
            grant_id = await session.set_grant(
                node,  # pyrefly: ignore[bad-argument-type]
                body["principalType"],
                body["principalId"],
                body["role"],
            )
            return json_response(200, {"id": grant_id})
        if ident and method == "DELETE":
            return done(await session.revoke(ident))

    if section == "audit" and not ident and method == "GET":
        limit = parse_int(first_param(request, "limit") or "100")
        kinds = [k for k in request.query_params.getlist("kind") if k]
        actor = first_param(request, "actor")
        if actor is not None and not is_uuid(actor):
            return error(400, "actor is a user's id")
        before = first_param(request, "before")
        if before is not None and not re.fullmatch(r"[0-9]{1,18}", before):
            return error(400, "before is the next of the page before")
        entries, following = await session.audit_log(
            100 if limit is None else limit, kinds, actor, None if before is None else int(before)
        )
        return json_response(200, {"entries": entries, "next": following})

    return not_found()


async def handle_files(request: Request, session: Session) -> Response:
    try:
        path = "/".join(
            decode_component(p) for p in re.sub(r"^/files/?", "", raw_path(request)).split("/")
        )
    except _MalformedPath:
        return error(400, "Malformed path encoding")
    method = request.method

    if path == "" and method == "GET" and "watch" in request.query_params:
        return await watch(session)

    experiment = first_param(request, "experiment")
    files = (
        await session.experiment_files(experiment)
        if experiment
        else await session.files(first_param(request, "node") or None)
    )

    if path == "":
        if method != "GET":
            return error(405, "Method not allowed")
        return json_response(200, {"files": await files.list()})

    if method == "GET":
        version = first_param(request, "version") if "version" in request.query_params else None
        if "versions" in request.query_params:
            if version is not None:
                return error(400, "Ask for ?versions or for one ?version, not both")
            versions = await files.history(path)
            return (
                error(404, "Not found")
                if versions is None
                else json_response(200, {"versions": versions})
            )
        # Binary files come straight from the object store when it is reachable
        # from browsers: a short-lived link, made after the access check above.
        # Text stays here, since the UI fetches it from this origin.
        # ?version= reads one of the file's own past versions the same way; any
        # other id is a missing file.
        download = "download" in request.query_params
        info = await (files.stat(path) if version is None else files.stat_version(path, version))
        if info and not is_text_file(info["path"], info["mime"]):
            link = await session.storage.require_blobs().download_url(
                info["sha256"],
                info["mime"],
                info["path"].split("/")[-1],
                attachment=download,
            )
            if link:
                return Response(
                    status_code=302, headers={"Location": link, "Cache-Control": "no-store"}
                )
        found = await files.read(path, version) if info else None
        if not found:
            return error(404, "Not found")
        info, content = found
        etag = f'"{info["sha256"]}"'
        if request.headers.get("if-none-match") == etag:
            return Response(status_code=304, headers={"ETag": etag})
        modified = datetime.fromisoformat(info["updatedAt"])
        headers = {
            # As given, without the charset Starlette would add to text/*.
            "Content-Type": info["mime"],
            "ETag": etag,
            "Last-Modified": format_datetime(modified.replace(microsecond=0), usegmt=True),
            "X-File-Author": info["author"],
            "Cache-Control": "no-cache",
            **STORED_CONTENT_HEADERS,
        }
        if download:
            headers["Content-Disposition"] = attachment_disposition(info["path"].split("/")[-1])
        return Response(content, headers=headers)

    if method == "PUT":
        limit = request.app.state.settings.max_upload_bytes
        content = await read_body(request, limit)
        if content is None:
            return error(413, f"File exceeds {limit} bytes")
        # Lowercase type/subtype only; anything else and the path decides (paths.clean_mime).
        mime = clean_mime(request.headers.get("content-type"))
        if "propose" in request.query_params:
            if experiment:
                return error(
                    400, "An experiment's files change directly; promote it to propose them"
                )
            note = first_param(request, "note")
            return json_response(
                201, await session.propose(files.node_id, path, content, mime=mime, note=note)
            )
        create_only = js_trim(request.headers.get("if-none-match", "")) == "*"
        return json_response(
            200,
            await files.write(
                path,
                content,
                mime=mime,
                create_only=create_only,
                if_match=versions_named(request.headers.get("if-match")),
            ),
        )

    if method == "PATCH":
        body = await read_json(request)
        if not body or not isinstance(body.get("path"), str):
            return error(400, "Expected {path: string}")
        info = await files.rename(path, body["path"])
        return json_response(200, info) if info else error(404, "Not found")

    if method == "DELETE":
        if await files.remove(path):
            return json_response(200, {"deleted": path})
        return error(404, "Not found")

    return error(405, "Method not allowed")


EXPERIMENT_EXPECTED = (
    "Expected {title?, hypothesis?: string, params?, results?: object, status?: draft|shared|archived, "
    "state?: ready|running|done|failed}"
)
# Sharing or archiving an experiment changes who sees it: the user's call, not
# an outside service's, so storage tokens (principal.via) leave status alone.
STATUS_REFUSED = (
    "Claude doesn't share or archive experiments with a storage token: leave out status"
)
INPUTS_EXPECTED = (
    "Expected {inputs: [{path: string, node?: string|null, experiment?: string|null, as?: string}]}"
)
# Most a run's caller-given provenance may hold, as JSON.
MAX_PROVENANCE_BYTES = 16 * 1024
RUN_EXPECTED = (
    "Expected {nodeId?: string|null, title?: string, hypothesis?: string, params?: object, "
    "inputs?: [{path, node?, experiment?, as?}], rerunOf?: string, provenance?: {chat?: string, model?: string, "
    "skill?: {name, source?, version?: number, sha256?}, tools?: {[name]: version}, ...}}"
)
# Provenance only the server writes: who started it and when, its inputs, its source run, when it finished.
SERVER_PROVENANCE = (
    "startedBy",
    "startedAt",
    "finishedAt",
    "inputs",
    "rerunOf",
    "files",
    "reads",
    "execution",
)
# A run request with no nodeId: rerun in the earlier run's place.
_NOT_GIVEN = object()


def experiment_input(body: dict[str, Any]) -> dict[str, Any] | None:
    """The experiment fields in a request body, in the order they are checked; None when one has the wrong type."""
    given: dict[str, Any] = {}
    for key in ("title", "hypothesis", "status", "state"):
        if key not in body:
            continue
        if not isinstance(body[key], str):
            return None
        given[key] = body[key]
    for key in ("params", "results"):
        if key in body:
            given[key] = body[key]
    return given


def refuses_status(session: Session, given: dict[str, Any]) -> bool:
    return bool(session.principal.via) and "status" in given and given["status"] != "draft"


def _string_or_null(value: Any) -> bool:
    return value is None or isinstance(value, str)


def run_inputs(value: Any) -> list[dict[str, Any]] | None:
    """A list of run inputs from a request body, or None when it isn't one."""
    if not isinstance(value, list):
        return None
    out = []
    for item in value:
        if not isinstance(item, dict):
            return None
        path, node, experiment = item.get("path"), item.get("node"), item.get("experiment")
        if (
            not isinstance(path, str)
            or not _string_or_null(node)
            or not _string_or_null(experiment)
            or ("as" in item and not isinstance(item["as"], str))
        ):
            return None
        entry = {"path": path, "node": node, "experiment": experiment}
        if "as" in item:
            entry["as"] = item["as"]
        out.append(entry)
    return out


def _absent_or(value: dict[str, Any], key: str, kind: type | tuple[type, ...]) -> bool:
    """Absent, or of `kind` (null isn't; a boolean isn't a number)."""
    if key not in value:
        return True
    found = value[key]
    return isinstance(found, kind) and not (kind is not str and isinstance(found, bool))


def caller_provenance(provenance: dict[str, Any]) -> dict[str, Any] | None:
    """
    What a caller says about its run, without the server's own keys, or None
    when a field the run panel shows (chat, model, skill, tools) has another
    shape than it reads. Other keys are kept as they are.
    """
    kept = {key: value for key, value in provenance.items() if key not in SERVER_PROVENANCE}
    chat, model, skill, tools = (kept.get(key) for key in ("chat", "model", "skill", "tools"))
    if not _string_or_null(chat) or not _string_or_null(model):
        return None
    if skill is not None and not (
        isinstance(skill, dict)
        and isinstance(skill.get("name"), str)
        and _absent_or(skill, "source", str)
        and _absent_or(skill, "version", (int, float))
        and _absent_or(skill, "sha256", str)
    ):
        return None
    if tools is not None and not (
        isinstance(tools, dict) and all(isinstance(v, str) for v in tools.values())
    ):
        return None
    return kept


def run_request(body: dict[str, Any]) -> dict[str, Any] | None:
    """A POST /experiments/runs body, or None when it isn't one."""
    rest = {k: v for k, v in body.items() if k not in ("nodeId", "inputs", "rerunOf", "provenance")}
    node_id = body.get("nodeId", _NOT_GIVEN)
    if node_id is not _NOT_GIVEN and not _string_or_null(node_id):
        return None
    rerun_of = body.get("rerunOf")
    if "rerunOf" in body and not isinstance(rerun_of, str):
        return None
    provenance = body.get("provenance", {})
    if not isinstance(provenance, dict) or utf16_len(js_json(provenance)) > MAX_PROVENANCE_BYTES:
        return None
    given = caller_provenance(provenance)
    if given is None:
        return None
    inputs = None
    if "inputs" in body:
        inputs = run_inputs(body["inputs"])
        if inputs is None:
            return None
    # A run starts running, as a draft; finish it with /finish, share it in the app.
    if any(key in rest for key in ("results", "status", "state")):
        return None
    if "params" in rest and not isinstance(rest["params"], dict):
        return None
    fields = experiment_input(rest)
    if fields is None:
        return None
    return {
        "nodeId": node_id,
        "inputs": inputs,
        "rerunOf": rerun_of,
        "provenance": given,
        "input": fields,
    }


UPLOAD_META = (
    'Expected a "meta" part with {id: uuid, path: "Tech/Module/Loop/Process" | string[], title: string, '
    "hypothesis?: string, params?, results?: object, state?: ready|running|done|failed}"
)


async def read_upload(request: Request) -> dict[str, Any]:
    """
    The parts of a POST /experiments/upload: its "meta"
    JSON and its files, each named by its field. The form is read whole before
    anything is written, so a broken upload changes nothing.
    """
    content_type = request.headers.get("content-type", "")
    if not re.match(r"multipart/form-data\s*;", content_type, re.IGNORECASE):
        raise uploads.UploadError(
            415, 'Send the experiment as multipart/form-data: a "meta" part and one part per file'
        )
    found = await uploads.read_parts(
        content_type, request.stream(), request.app.state.settings.max_upload_bytes
    )
    meta: Any = None
    if found.meta is not None:
        try:
            meta = parse_json(found.meta)
        except ValueError as err:
            raise uploads.UploadError(400, f'The "meta" part isn\'t JSON. {UPLOAD_META}') from err
    if not isinstance(meta, dict):
        raise uploads.UploadError(400, UPLOAD_META)
    path = meta.get("path")
    if isinstance(path, str):
        names: list[str] | None = path.split("/")
    elif isinstance(path, list) and all(p is None or isinstance(p, str) for p in path):
        names = ["" if p is None else p for p in path]
    else:
        names = None
    given = experiment_input(meta)
    if (
        not isinstance(meta.get("id"), str)
        or names is None
        or given is None
        or not isinstance(meta.get("title"), str)
    ):
        raise uploads.UploadError(400, UPLOAD_META)
    return {"id": meta["id"], "path": names, "input": given, "files": found.files}


async def handle_experiments(request: Request, session: Session) -> Response:
    experiment_id = _experiment_path(request)
    method = request.method
    if not experiment_id:
        if method == "GET":
            node = first_param(request, "node")
            if "deleted" in request.query_params:
                if first_param(request, "deleted") not in ("", "1", "true"):
                    return error(400, "deleted is 1 (or true), or leave it out")
                if node is not None:
                    return error(400, "Ask for ?deleted or for one ?node, not both")
                return json_response(200, {"experiments": await session.deleted_experiments()})
            where = None if node == "root" else node or ANYWHERE
            return json_response(200, {"experiments": await session.experiments(where)})
        if method == "POST":
            body = await read_json(request)
            given = experiment_input(body) if body is not None else None
            if (
                body is None
                or "nodeId" not in body
                or not _string_or_null(body["nodeId"])
                or given is None
            ):
                return error(
                    400,
                    f"Expected {{nodeId: string|null, title: string, …}}; {EXPERIMENT_EXPECTED}",
                )
            if refuses_status(session, given):
                return error(403, STATUS_REFUSED)
            return json_response(201, await session.create_experiment(body["nodeId"], given))
        return error(405, "Method not allowed")

    if experiment_id == "upload":
        if method != "POST":
            return error(405, "Method not allowed")
        try:
            upload = await read_upload(request)
        except uploads.UploadError as err:
            return error(err.status, str(err))
        # Like POST /experiments: a new experiment is a draft whatever status says.
        return json_response(
            201,
            await session.upload_experiment(
                upload["id"], upload["path"], upload["input"], upload["files"]
            ),
        )

    if experiment_id == "import":
        if method != "POST":
            return error(405, "Method not allowed")
        flags = flag_params(request, "preview")
        if isinstance(flags, Response):
            return flags
        body = await read_json(request)
        found = import_request(body) if body is not None else None
        if found is None:
            return error(400, IMPORT_EXPECTED)
        made = await session.import_folder(
            found["node"],
            found["folder"],
            destination=found["destination"],
            given=found["given"],
            shared=found["shared"],
            move=found["move"],
            pointer=found["pointer"],
            preview=flags["preview"],
            max_bytes=request.app.state.settings.max_upload_bytes,
        )
        return json_response(200 if flags["preview"] else 201, made)

    if experiment_id == "runs":
        if method != "POST":
            return error(405, "Method not allowed")
        body = await read_json(request)
        run = run_request(body) if body is not None else None
        if run is None:
            return error(400, RUN_EXPECTED)
        if run["rerunOf"]:
            place = {} if run["nodeId"] is _NOT_GIVEN else {"node_id": run["nodeId"]}
            rerun = await session.rerun(
                run["rerunOf"], run["input"], run["inputs"], provenance=run["provenance"], **place
            )
            return json_response(201, rerun)
        if not run["input"].get("title"):
            return error(400, "A new run needs a title (or rerunOf)")
        node_id = None if run["nodeId"] is _NOT_GIVEN else run["nodeId"]
        return json_response(
            201, await session.start_run(node_id, run["input"], run["inputs"], run["provenance"])
        )

    comments_of = re.fullmatch(r"([^/]+)/comments", experiment_id)
    if comments_of:
        if method == "GET":
            return json_response(200, await session.comments(comments_of.group(1)))
        if method == "POST":
            body = await read_json(request)
            run_id = body.get("runId") if body else None
            thread_id = body.get("threadId") if body else None
            if (
                body is None
                or not isinstance(body.get("body"), str)
                or not (run_id is None or isinstance(run_id, str))
                or not (thread_id is None or isinstance(thread_id, str))
            ):
                return error(400, COMMENT_EXPECTED)
            return json_response(
                201,
                await session.add_comment(
                    comments_of.group(1), body["body"], run_id=run_id, thread_id=thread_id
                ),
            )
        return error(405, "Method not allowed")

    finish_of = re.fullmatch(r"([^/]+)/finish", experiment_id)
    if finish_of:
        if method != "POST":
            return error(405, "Method not allowed")
        body = await read_json(request)
        results = body.get("results") if body else None
        state = body.get("state") if body else None
        state = "done" if state is None else state
        run = body.get("run") if body else None
        if (
            not isinstance(results, dict)
            or state not in ("done", "failed")
            or not (run is None or (isinstance(run, str) and is_uuid(run)))
        ):
            return error(400, "Expected {results: object, state?: done|failed, run?: run id}")
        return json_response(
            200, await session.finish_run(finish_of.group(1), results, state, run=run)
        )

    runs_of = re.fullmatch(r"([^/]+)/runs", experiment_id)
    if runs_of:
        if method == "GET":
            flags = flag_params(request, "archived", "deleted")
            if isinstance(flags, Response):
                return flags
            found = await session.runs(runs_of.group(1), **flags)
            return json_response(200, {"runs": found})
        if method != "POST":
            return error(405, "Method not allowed")
        body = await read_json(request)
        start = new_run_request(body) if body is not None else None
        if start is None:
            return error(400, NEW_RUN_EXPECTED)
        return json_response(201, await session.start_run_in(runs_of.group(1), **start))

    reads_of = re.fullmatch(r"([^/]+)/reads", experiment_id)
    if reads_of:
        if method != "GET":
            return error(405, "Method not allowed")
        return json_response(200, {"reads": await session.run_reads(reads_of.group(1))})

    restore_of = re.fullmatch(r"([^/]+)/restore", experiment_id)
    if restore_of:
        if method != "POST":
            return error(405, "Method not allowed")
        return json_response(200, await session.restore_experiment(restore_of.group(1)))

    maintainer_of = re.fullmatch(r"([^/]+)/maintainer", experiment_id)
    if maintainer_of:
        if method != "PUT":
            return error(405, "Method not allowed")
        body = await read_json(request)
        user_id = body.get("userId") if body else None
        keep = body.get("keepAsCollaborator", True) if body else None
        if not isinstance(user_id, str) or not isinstance(keep, bool):
            return error(400, "Expected {userId: string, keepAsCollaborator?: boolean}")
        handed = await session.hand_over(maintainer_of.group(1), user_id, keep)
        return json_response(200, {"experiment": handed})

    collaborator_of = re.fullmatch(r"([^/]+)/collaborators/([^/]+)", experiment_id)
    if collaborator_of:
        if method not in ("PUT", "DELETE"):
            return error(405, "Method not allowed")
        exp, user_id = collaborator_of.groups()
        await session.set_collaborator(exp, user_id, method == "PUT")
        return json_response(200, {"experiment": await session.experiment_if_visible(exp)})

    inputs_of = re.fullmatch(r"([^/]+)/inputs", experiment_id)
    if inputs_of:
        if method != "POST":
            return error(405, "Method not allowed")
        body = await read_json(request)
        inputs = run_inputs(body.get("inputs")) if body is not None else None
        if inputs is None:
            return error(400, INPUTS_EXPECTED)
        return json_response(200, await session.add_run_inputs(inputs_of.group(1), inputs))

    if method == "GET":
        return json_response(200, await session.experiment(experiment_id))
    if method == "PATCH":
        body = await read_json(request)
        given = experiment_input(body) if body is not None else None
        if given is None:
            return error(400, EXPERIMENT_EXPECTED)
        # Any status change: back to draft from archived would make it writable again.
        if session.principal.via and "status" in given:
            return error(403, STATUS_REFUSED)
        return json_response(200, await session.update_experiment(experiment_id, given))
    if method == "DELETE":
        if await session.delete_experiment(experiment_id):
            return json_response(200, {"deleted": experiment_id})
        return error(404, "Experiment not found")
    return error(405, "Method not allowed")


IMPORT_EXPECTED = (
    "Expected {node: string|null, folder: string, destination?: string|null, title?: string, "
    "hypothesis?: string, status?: draft|shared, move?: boolean, pointer?: boolean}"
)


def import_request(body: dict[str, Any]) -> dict[str, Any] | None:
    """A POST /experiments/import body, or None when it isn't one."""
    allowed = {"node", "folder", "destination", "title", "hypothesis", "status", "move", "pointer"}
    if set(body) - allowed or "node" not in body or not _string_or_null(body["node"]):
        return None
    folder = body.get("folder")
    if not isinstance(folder, str) or not folder.strip("/ "):
        return None
    destination = body.get("destination", body["node"])
    if not _string_or_null(destination):
        return None
    given: dict[str, Any] = {}
    for key in ("title", "hypothesis"):
        if key in body:
            if not isinstance(body[key], str):
                return None
            given[key] = body[key]
    status = body.get("status", "draft")
    if status not in ("draft", "shared"):
        return None
    flags = {key: body.get(key, False) for key in ("move", "pointer")}
    if not all(isinstance(v, bool) for v in flags.values()):
        return None
    return {
        "node": body["node"],
        "folder": folder,
        "destination": destination,
        "given": given,
        "shared": status == "shared",
        **flags,
    }


NEW_RUN_EXPECTED = (
    "Expected {label?: string, params?: object, inputs?: [{path, node?, experiment?, as?}], "
    "provenance?: {chat?: string, model?: string, skill?: {name, source?, version?, sha256?}, tools?: {[name]: version}}}"
)
RUN_FIELDS_EXPECTED = "Expected {label?: string, archived?: boolean}"
FINISH_EXPECTED = "Expected {results: object, state?: done|failed}"
RERUN_EXPECTED = (
    "Expected {experiment?: string|null}: this run's experiment for another run of it, "
    "or null (or nothing) for a new experiment of yours"
)
MAX_LABEL = 200


def flag_params(request: Request, *names: str) -> dict[str, bool] | Response:
    """Flags such as ?archived and ?deleted: present (empty, 1 or true) or absent."""
    flags: dict[str, bool] = {}
    for name in names:
        if name not in request.query_params:
            flags[name] = False
        elif first_param(request, name) in ("", "1", "true"):
            flags[name] = True
        else:
            return error(400, f"{name} is 1 (or true), or leave it out")
    if all(flags.get(n) for n in ("archived", "deleted")):
        return error(400, "Ask for ?archived or for ?deleted, not both")
    return flags


def run_label(value: Any) -> str | None:
    """A Run's label, tidied; None when it isn't one."""
    if not isinstance(value, str):
        return None
    label = re.sub(r"\s+", " ", value).strip()
    return label if utf16_len(label) <= MAX_LABEL else None


def new_run_request(body: dict[str, Any]) -> dict[str, Any] | None:
    """A POST /experiments/<id>/runs body as start_run_in's arguments, or None when it isn't one."""
    if set(body) - {"label", "params", "inputs", "provenance"}:
        return None
    out: dict[str, Any] = {}
    if "label" in body:
        label = run_label(body["label"])
        if label is None:
            return None
        out["label"] = label
    if "params" in body:
        if not isinstance(body["params"], dict):
            return None
        out["params"] = clean_params(body["params"])
    if "inputs" in body:
        inputs = run_inputs(body["inputs"])
        if inputs is None:
            return None
        out["inputs"] = inputs
    provenance = body.get("provenance", {})
    if not isinstance(provenance, dict) or utf16_len(js_json(provenance)) > MAX_PROVENANCE_BYTES:
        return None
    given = caller_provenance(provenance)
    if given is None:
        return None
    out["provenance"] = given
    return out


def clean_params(params: dict[str, Any]) -> dict[str, Any]:
    """Parameters checked as an Experiment's are (size); ExperimentError when too large."""
    return clean_input({"params": params})["params"]


async def handle_runs(request: Request, session: Session) -> Response:
    parts = [decode_component(p) for p in raw_path(request).split("/")[2:]]  # after /runs
    run_id = parts[0] if parts else ""
    action = parts[1] if len(parts) > 1 else ""
    method = request.method

    if not run_id:
        if method != "GET":
            return error(405, "Method not allowed")
        flags = flag_params(request, "archived")
        if isinstance(flags, Response):
            return flags
        node = first_param(request, "node")
        experiment = first_param(request, "experiment") or None
        descendants = "descendants" in request.query_params and first_param(
            request, "descendants"
        ) in ("", "1", "true")
        where = ANYWHERE if node is None else None if node in ("root", "") else node
        found = await session.compare_runs(
            where, descendants=descendants, experiment_id=experiment, archived=flags["archived"]
        )
        return json_response(200, {"runs": found})

    if not action:
        if method == "GET":
            return json_response(200, await session.run(run_id))
        if method == "PATCH":
            body = await read_json(request)
            if body is None or not body or set(body) - {"label", "archived"}:
                return error(400, RUN_FIELDS_EXPECTED)
            fields: dict[str, Any] = {}
            if "label" in body:
                label = run_label(body["label"])
                if label is None:
                    return error(400, RUN_FIELDS_EXPECTED)
                fields["label"] = label
            if "archived" in body:
                if not isinstance(body["archived"], bool):
                    return error(400, RUN_FIELDS_EXPECTED)
                fields["archived"] = body["archived"]
            return json_response(200, await session.update_run(run_id, fields))
        if method == "DELETE":
            if await session.delete_run(run_id):
                return json_response(200, {"deleted": run_id})
            return error(404, "Run not found")
        return error(405, "Method not allowed")

    if action == "finish" and len(parts) == 2:
        if method != "POST":
            return error(405, "Method not allowed")
        body = await read_json(request)
        results = body.get("results") if body else None
        state = body.get("state") if body else None
        state = "done" if state is None else state
        if not isinstance(results, dict) or state not in ("done", "failed"):
            return error(400, FINISH_EXPECTED)
        return json_response(200, await session.finish_run_by_id(run_id, results, state))

    if action == "rerun" and len(parts) == 2:
        if method != "POST":
            return error(405, "Method not allowed")
        raw = await read_body(request, MAX_JSON_BYTES)
        body = {} if raw == b"" else json_object(request, raw)
        if body is None or set(body) - {"experiment"}:
            return error(400, RERUN_EXPECTED)
        target = body.get("experiment")
        if target is not None and not isinstance(target, str):
            return error(400, RERUN_EXPECTED)
        if target is not None:
            found = await session.run(run_id)
            if target.lower() != found["experimentId"]:
                return error(400, RERUN_EXPECTED)
        return json_response(201, await session.rerun_run(run_id, into_same=target is not None))

    if action == "restore" and len(parts) == 2:
        if method != "POST":
            return error(405, "Method not allowed")
        return json_response(200, await session.restore_run(run_id))

    if action == "reads" and len(parts) == 2:
        if method != "GET":
            return error(405, "Method not allowed")
        return json_response(200, {"reads": await session.reads_of_run(run_id)})

    if action == "files":
        if method != "GET":
            return error(405, "Method not allowed")
        if len(parts) == 2:
            found = await session.run(run_id)
            return json_response(
                200, {"files": found.get("record") or [], "taken": found["recordTaken"]}
            )
        info, content = await session.run_file(run_id, "/".join(parts[2:]))
        etag = f'"{info["sha256"]}"'
        if request.headers.get("if-none-match") == etag:
            return Response(status_code=304, headers={"ETag": etag})
        return Response(
            content,
            headers={
                "Content-Type": info["mime"],
                "ETag": etag,
                "X-File-Author": info["author"],
                # A recorded version never changes.
                "Cache-Control": "private, max-age=31536000, immutable",
                **STORED_CONTENT_HEADERS,
            },
        )
    return error(404, "Not found")


PROPOSAL_STATUSES = ("open", "accepted", "rejected", "withdrawn", "all")
DECISIONS = ("accept", "reject", "withdraw")
# What the reviewer looked at, for an accept (Session.decide).
DECISION_EXPECTED = "Expected no body, or {sha256?: string, base?: string|null}"


async def handle_proposals(request: Request, session: Session) -> Response:
    parts = [decode_component(p) for p in raw_path(request).split("/")[2:]]  # after /proposals
    proposal_id = parts[0] if parts else ""
    action = parts[1] if len(parts) > 1 else ""
    method = request.method

    if not proposal_id:
        if method == "GET":
            node = first_param(request, "node")
            status = first_param(request, "status")
            status = "open" if status is None else status
            if status not in PROPOSAL_STATUSES:
                return error(400, f"status must be one of {', '.join(PROPOSAL_STATUSES)}")
            where = EVERYWHERE if node is None else None if node in ("root", "") else node
            experiment = first_param(request, "experiment") or None
            found = await session.proposals(node=where, experiment=experiment, status=status)
            return json_response(200, {"proposals": found})
        if method == "POST":
            body = await read_json(request)
            paths = body.get("paths") if body else None
            if (
                body is None
                or not isinstance(body.get("experimentId"), str)
                or (
                    "paths" in body
                    and not (isinstance(paths, list) and all(isinstance(p, str) for p in paths))
                )
                or ("note" in body and not isinstance(body["note"], str))
            ):
                return error(
                    400, "Expected {experimentId: string, paths?: string[], note?: string}"
                )
            promoted = await session.promote(body["experimentId"], paths, body.get("note"))
            return json_response(201, {"proposals": promoted})
        return error(405, "Method not allowed")

    if proposal_id == "promotable" and not action:
        if method != "GET":
            return error(405, "Method not allowed")
        experiment = first_param(request, "experiment")
        if not experiment:
            return error(400, "Expected ?experiment=<id>")
        return json_response(200, {"files": await session.promotable(experiment)})

    if not action:
        if method != "GET":
            return error(405, "Method not allowed")
        return json_response(200, await session.proposal(proposal_id))
    if action == "content":
        if method != "GET":
            return error(405, "Method not allowed")
        proposal, content = await session.proposal_content(proposal_id)
        return Response(
            content,
            headers={
                "Content-Type": proposal["mime"],
                "Cache-Control": "no-cache",
                # Which content this is: what an accept names as `sha256`.
                "ETag": f'"{proposal["sha256"]}"',
                **STORED_CONTENT_HEADERS,
            },
        )
    if action in DECISIONS:
        if method != "POST":
            return error(405, "Method not allowed")
        # No body decides as before; one that can't be read is refused rather than
        # taken as "nothing to check".
        raw = await read_body(request, MAX_JSON_BYTES)
        body = {} if raw == b"" else json_object(request, raw)
        if body is None:
            return error(400, DECISION_EXPECTED)
        seen, base = body.get("sha256"), body.get("base", NOT_SEEN)
        if not (seen is None or isinstance(seen, str)) or not (
            base is None or base is NOT_SEEN or isinstance(base, str)
        ):
            return error(400, DECISION_EXPECTED)
        return json_response(200, await session.decide(proposal_id, action, seen=seen, base=base))
    return error(404, "Not found")


# Changes a watch stream may have waiting before it counts as having fallen behind.
MAX_WATCH_BACKLOG = 1000
# Queued to wake a waiting stream; never sent.
_WAKE: dict[str, Any] = {}


async def watch(session: Session) -> Response:
    """
    The changes this principal may see in the session's workspace, as server-sent
    events, in order: each is checked before the next, membership first. Subscribes before answering, so a failure still
    gets a normal error answer.

    A stream never skips a change it may show. When it can't tell whether this
    principal may see one (the check failed: no database connection in time,
    say), fell more than MAX_WATCH_BACKLOG changes behind, or the server lost
    its own events connection, the stream ends instead: the browser connects
    again and lists what it has missed.
    """
    queue: asyncio.Queue[dict[str, Any]] = asyncio.Queue(maxsize=MAX_WATCH_BACKLOG)
    # Set once a change could not be queued, or may never have arrived.
    missed = asyncio.Event()

    def deliver(event: dict[str, Any]) -> None:
        try:
            queue.put_nowait(event)
        except asyncio.QueueFull:
            missed.set()

    def lost() -> None:
        missed.set()
        # Wake a stream that is waiting for the next change.
        with contextlib.suppress(asyncio.QueueFull):
            queue.put_nowait(_WAKE)

    principal = session.principal
    unsubscribe = await session.storage.require_events().subscribe(
        session.ws,
        deliver,
        lost,
        # What concerns the person goes to their own app, not to Claude or a pipeline.
        user_id=None if principal.via else principal.user_id,
    )

    async def stream():
        loop = asyncio.get_running_loop()
        next_ping = loop.time() + HEARTBEAT_SECONDS
        waiting: asyncio.Task[dict[str, Any]] | None = None
        try:
            # A comment line first so proxies flush the headers.
            yield b": watching\n\n"
            while True:
                waiting = waiting or asyncio.ensure_future(queue.get())
                done, _ = await asyncio.wait({waiting}, timeout=max(0.0, next_ping - loop.time()))
                if not done:
                    # A quiet stream rechecks too, so it doesn't outlive the membership.
                    if not await session.still_member():
                        return
                    yield b": ping\n\n"
                    next_ping += HEARTBEAT_SECONDS
                    continue
                event, waiting = waiting.result(), None
                if missed.is_set():
                    logger.warning("[storage] a watch stream missed changes; closing it")
                    return
                try:
                    # Membership first: once it's gone, so is the stream (docs/workspaces.md).
                    if not await session.still_member():
                        return
                    visible = await session.can_see(event)
                except Exception:
                    logger.exception(
                        "[storage] watch: could not check a change; closing the stream"
                    )
                    return
                if visible:
                    data = json.dumps(event, separators=(",", ":"), ensure_ascii=False)
                    yield f"data: {data}\n\n".encode()
        finally:
            if waiting:
                waiting.cancel()
            unsubscribe()

    return StreamingResponse(
        stream(),
        headers={
            "Content-Type": "text/event-stream",
            "Cache-Control": "no-cache",
            "Connection": "keep-alive",
            "X-Accel-Buffering": "no",
        },
    )
