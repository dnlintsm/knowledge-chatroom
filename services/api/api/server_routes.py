"""The routes that need no storage: the public key, MCP tokens and the chat's suggestions.

- `GET /identity/public-key`: the Ed25519 key outside services verify identity
  and storage tokens with (docs/remote-agent.md).
- `POST /identity/mcp-tokens`: a remote backend's tokens for its MCP servers
  (mcp_tokens.py, and token_exchange.py for the login provider's).
- `POST /suggest`: the chat's follow-up chips (suggest.py).

They need no storage, except that an MCP server's token from the login provider
needs the sign-in kept there. Only these exact paths and methods are served; anything
else under them is answered 404.
"""

from __future__ import annotations

import logging
import time
from typing import Any

from fastapi import APIRouter, Request
from fastapi.responses import Response

from . import tokens
from .identity import still_signed_in
from .mcp_tokens import EXCHANGE, MAX_BODY_BYTES, mcp_tokens, parse_request
from .request_body import parse_body, parse_json, read_body
from .run_report import js_json, js_order
from .storage_routes import (
    ALL_METHODS,
    MAX_RUN_BYTES,
    raw_path,
)
from .suggest import AGUI_MEDIA_TYPE, accepts_protobuf, encode_sse, suggest
from .token_exchange import Exchanged, Outcome, every
from .tools import ExternalServer
from .unserved import not_served

logger = logging.getLogger("api")
RUN_OVER = "The run's sign-in has ended, or its storage token has expired"
CANT_CHECK = "The run's sign-in can't be checked right now"
router = APIRouter()


def _send(status: int, body: Any, headers: dict[str, str] | None = None) -> Response:
    return Response(
        js_json(body), status_code=status, media_type="application/json", headers=headers
    )


def _header(request: Request, name: str) -> str | None:
    """A header as Node gives it: repeated ones joined with ", "."""
    values = request.headers.getlist(name)
    return ", ".join(values) if values else None


def _parse(text: str) -> Any:
    """JSON.parse, with objects' keys in JavaScript's order; ValueError when it isn't JSON."""
    return js_order(parse_json(text))


@router.api_route("/identity/public-key", methods=ALL_METHODS, include_in_schema=False)
async def public_key_route(request: Request) -> Response:
    if request.method != "GET" or raw_path(request) != "/identity/public-key":
        return not_served(request)
    secret: str | None = request.app.state.settings.auth_secret
    if not secret:
        return _send(404, {"error": "Login is off: there are no identity tokens."})
    return _send(200, {"alg": "Ed25519", "key": tokens.public_key(secret)})


def _expired_run(token: str | None, secret: str) -> bool:
    """Whether a storage token refused as it is was a chat run's, and has only expired."""
    claims = tokens.verify(token, secret, tokens.STORAGE_AUDIENCE, now=0) if token else None
    return bool(claims) and claims["exp"] <= time.time() and claims.get("via") == tokens.REMOTE_VIA


async def _exchange(request: Request, claims: dict[str, Any] | None, names: list[str]) -> Exchanged:
    """The login provider's tokens for a run with login on."""
    state = request.app.state
    exchanger = state.token_exchange
    if exchanger is None or claims is None:
        return Exchanged(every(names, Outcome.NOT_CONFIGURED))
    try:
        if await state.storage_ready():
            return await exchanger.issue(state.storage.access, claims, names)
    except Exception:
        logger.exception("[token exchange] request failed")
    # The sign-in wasn't checked again, so the run gets nothing at all.
    unavailable = Outcome.TOKEN_SERVICE_UNAVAILABLE
    return Exchanged(every(names, unavailable), unavailable)


async def _signed_in(request: Request, claims: dict[str, Any]) -> bool | None:
    """Whether the run's sign-in lasts; None when the database can't say."""
    try:
        if await still_signed_in(request, claims):
            return True
        return False if await request.app.state.storage_ready() else None
    except Exception:
        logger.exception("[mcp tokens] can't check the sign-in")
        return None


def _allowed(
    server: ExternalServer | None, asked: set[str], made: dict[str, str], outcome: str | None
) -> dict[str, str]:
    """
    The tokens of one server that it may have. One with `tokenExchange` gets
    none without the token it requires, and only those its entry turns on.
    """
    if server is None or not server.exchange:
        # Asked to exchange for a server that doesn't: something is set up wrong.
        return {} if EXCHANGE in asked else made
    if outcome != Outcome.ISSUED:
        return {}
    return {kind: token for kind, token in made.items() if kind in server.access}


async def _run_tokens(
    request: Request, headers: dict[str, str], given: Any
) -> tuple[int, dict[str, Any]]:
    """The tokens `given` asks for; with an outcome for each the login provider makes, also in a 401."""
    state = request.app.state
    secret: str | None = state.settings.auth_secret
    wanted = parse_request(given) or {}
    asked = [name for name, kinds in wanted.items() if EXCHANGE in kinds]

    def refused(status: int, error: str, outcome: Outcome) -> tuple[int, dict[str, Any]]:
        exchanged = {"exchanged": every(asked, outcome)} if asked else {}
        return status, {"error": error, **exchanged}

    run = headers.get(tokens.STORAGE_HEADER)
    claims = tokens.verify(run, secret, tokens.STORAGE_AUDIENCE) if secret and run else None
    # Identity tokens go to servers that can't ask whether the sign-in lasts.
    signed_in = await _signed_in(request, claims) if claims else True
    if signed_in is None:
        return refused(503, CANT_CHECK, Outcome.TOKEN_SERVICE_UNAVAILABLE)
    if not signed_in:
        return refused(401, "Sign in first", Outcome.REAUTH_REQUIRED)
    status, body = mcp_tokens(headers, given, secret)
    if status == 401 and secret and _expired_run(run, secret):
        return refused(401, body["error"], Outcome.RUN_EXPIRED)
    if status != 200:
        return status, body
    exchanged = await _exchange(request, claims, asked) if asked else Exchanged({})
    if exchanged.stopped is Outcome.TOKEN_SERVICE_UNAVAILABLE:
        return 503, {"error": CANT_CHECK, "exchanged": exchanged.servers}
    if exchanged.stopped:
        return 401, {"error": RUN_OVER, "exchanged": exchanged.servers}
    servers = state.settings.tools.servers if state.settings.tools else {}
    made = {
        name: _allowed(
            servers.get(name), wanted[name], kinds, exchanged.servers.get(name, {}).get("outcome")
        )
        for name, kinds in body["tokens"].items()
    }
    return 200, {"tokens": made, **({"exchanged": exchanged.servers} if asked else {})}


@router.api_route("/identity/mcp-tokens", methods=ALL_METHODS, include_in_schema=False)
async def mcp_tokens_route(request: Request) -> Response:
    if raw_path(request) != "/identity/mcp-tokens":
        return not_served(request)
    status, body = 405, {"error": "Method not allowed"}
    if request.method == "POST":
        # The whole body is read, but over 16 KiB it is no request at all.
        chunks: list[bytes] = []
        size = 0
        async for chunk in request.stream():
            size += len(chunk)
            if size <= MAX_BODY_BYTES:
                chunks.append(chunk)
        given: Any = None
        if size <= MAX_BODY_BYTES:
            try:
                given = _parse(b"".join(chunks).decode("utf-8", errors="replace") or "null")
            except ValueError:
                given = None
        headers = {
            name: value
            for name in (tokens.STORAGE_HEADER, tokens.MEMORY_HEADER)
            if (value := _header(request, name)) is not None
        }
        status, body = await _run_tokens(request, headers, given)
    return _send(status, body, {"Cache-Control": "no-store"})


@router.api_route("/suggest", methods=ALL_METHODS, include_in_schema=False)
async def suggest_route(request: Request) -> Response:
    if request.method != "POST" or raw_path(request) != "/suggest":
        return not_served(request)
    secret: str | None = request.app.state.settings.auth_secret
    if secret:
        claims = tokens.verify(_header(request, tokens.IDENTITY_HEADER), secret)
        if not claims or not await still_signed_in(request, claims):
            return _send(401, {"error": "Sign in first"})
    # A run's input, so as large as a saved run may be and no larger.
    data = await read_body(request, MAX_RUN_BYTES)
    if data is None:
        return _send(413, {"error": f"A run may be at most {MAX_RUN_BYTES} bytes"})
    try:
        given = js_order(await parse_body(data))
    except ValueError, RecursionError:
        given = None
    if given is None:
        # Reject null as well as malformed JSON: a run payload must be an object.
        return _send(400, {"error": "Invalid JSON body"})
    events = await suggest(
        given if isinstance(given, dict) else {}, request.app.state.create_message
    )
    accept = _header(request, "accept")
    kind = AGUI_MEDIA_TYPE if accepts_protobuf(accept) else "text/event-stream"
    return Response(
        "".join(encode_sse(e) for e in events),
        status_code=200,
        headers={"Content-Type": kind, "Cache-Control": "no-cache"},
    )
