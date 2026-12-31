"""Sign-ins the server keeps, so they can be ended before they expire.

    POST   /identity/sessions   {refreshToken?}: the app, once someone has signed in
                                -> 201 {id, expiresAt}
    GET    /identity/session    the request's own sign-in -> 200 {id, expiresAt}
    DELETE /identity/session    ends it (sign out); ?all=true ends all of the user's -> 200 {ended}

A workspace's Owner ends a member's with DELETE /workspaces/<id>/members/<userId>/sessions
(workspaces.py).

The app puts a sign-in's id in its cookie and signs it into every token it
makes for the user (the `sid` claim). identity.py accepts a token that names a
sign-in only while that sign-in is here, so ending it stops the cookie, the
run's storage and memory tokens, and the tokens made from those, at once.

The app also hands over the login provider's refresh token. It is kept, encrypted
and with the sign-in (refresh_tokens.py), only when a server in MCP_SERVERS has
`tokenExchange`; otherwise it is ignored.

Only the app's X-Knowledge-User token reaches these routes. Without a database
nothing is kept, and the app's cookie lasts until it expires.
"""

from __future__ import annotations

import asyncio
import logging
from datetime import datetime
from typing import Any

from fastapi import APIRouter, Request
from fastapi.responses import JSONResponse, Response
from psycopg import AsyncConnection
from psycopg_pool import AsyncConnectionPool

from . import tokens
from .access import iso
from .identity import identify
from .refresh_tokens import RefreshTokens
from .request_body import parse_json, read_body
from .unserved import ALL_METHODS, not_served

logger = logging.getLogger("api")
router = APIRouter()

# A sign-in ends a week after it began, used or not.
SESSION_DAYS = 7
MAX_BODY_BYTES = 64 * 1024
FORGET_SECONDS = 60 * 60
FORGET_EXPIRED = "DELETE FROM login_sessions WHERE expires_at <= now()"
NOT_KEPT = "Sign-ins are not kept on this server: it has no database, or login is off"


async def forget_expired(pool: AsyncConnectionPool) -> None:
    """
    Deletes expired sign-ins, and their refresh tokens with them, for as long as
    the server runs: nobody may sign in for a while.
    """
    while True:
        try:
            async with pool.connection() as conn:
                await conn.execute(FORGET_EXPIRED)
        except Exception as err:  # Next time, as the database may be down.
            logger.warning("[sessions] can't delete expired sign-ins: %s", err)
        await asyncio.sleep(FORGET_SECONDS)


async def start(
    pool: AsyncConnectionPool,
    user_id: str,
    kept: RefreshTokens | None = None,
    refresh_token: str | None = None,
) -> tuple[str, datetime]:
    """
    Keeps a new sign-in, and its refresh token in `kept`; its id and when it
    expires. Expired ones, anyone's, go.
    """
    async with pool.connection() as conn, conn.transaction():
        await conn.execute(FORGET_EXPIRED)
        cur = await conn.execute(
            """
            INSERT INTO login_sessions (user_id, expires_at)
            VALUES (%s, now() + make_interval(days => %s)) RETURNING id, expires_at""",
            (user_id, SESSION_DAYS),
        )
        session_id, expires_at = await cur.fetchone()  # pyrefly: ignore[not-iterable]
        if kept and refresh_token:
            await kept.keep(conn, str(session_id), refresh_token)
    return str(session_id), expires_at


async def end_all(conn: AsyncConnection, user_id: str) -> int:
    """Ends every sign-in of a user; how many there were."""
    cur = await conn.execute(
        "WITH ended AS (DELETE FROM login_sessions WHERE user_id = %s RETURNING expires_at) "
        "SELECT count(*) FROM ended WHERE expires_at > now()",
        (user_id,),
    )
    (ended,) = await cur.fetchone()  # pyrefly: ignore[not-iterable]
    return ended


async def _refresh_token(request: Request) -> str | None:
    """The refresh token in the body, which may be missing; ValueError when the body isn't {refreshToken?}."""
    body = await read_body(request, MAX_BODY_BYTES)
    if body is None:
        raise ValueError
    given = parse_json(body.decode()) if body else {}
    token = given.get("refreshToken") if isinstance(given, dict) else 0
    if token is not None and not isinstance(token, str):
        raise ValueError
    return token or None


def _send(status: int, body: Any) -> JSONResponse:
    return JSONResponse(body, status_code=status, headers={"Cache-Control": "no-store"})


@router.api_route("/identity/sessions", methods=ALL_METHODS, include_in_schema=False)
@router.api_route("/identity/session", methods=ALL_METHODS, include_in_schema=False)
async def sessions_route(request: Request) -> Response:
    state = request.app.state
    secret = state.settings.auth_secret
    starting = request.url.path == "/identity/sessions"
    if request.method not in (("POST",) if starting else ("GET", "DELETE")):
        return _send(405, {"error": "Method not allowed"})
    if not secret or not state.settings.database_url:
        return _send(404, {"error": NOT_KEPT})
    if not await state.storage_ready():
        # Never 404 here: the app would take it for a server that keeps no sign-ins.
        refused = not_served(request)
        return (
            refused if refused.status_code == 503 else _send(503, {"error": "Storage is not ready"})
        )
    try:
        principal = await identify(request, state.storage.access, secret)
        if principal is None:
            return _send(401, {"error": "Sign in first"})
        pool = state.storage.pool
        if starting:
            exchanger = state.token_exchange
            try:
                token = await _refresh_token(request)
            except ValueError:
                return _send(400, {"error": "Send {refreshToken?: string}"})
            if exchanger and not token:
                logger.warning(
                    "[sessions] the login provider gave the app no refresh token, so MCP servers "
                    "with tokenExchange won't work for this sign-in (docs/integrate/mcp-servers.md)"
                )
            session_id, expires_at = await start(
                pool, principal.user_id, exchanger.refresh if exchanger else None, token
            )
            return _send(201, {"id": session_id, "expiresAt": iso(expires_at)})
        if principal.session is None:
            return _send(401, {"error": "The request names no sign-in"})
        if request.method == "GET":
            claims = tokens.verify(request.headers.get(tokens.IDENTITY_HEADER), secret) or {}
            expires_at = await state.storage.access.session_expiry(
                principal.session, claims.get("sub", "")
            )
            if expires_at is None:  # ended since identify() looked
                return _send(401, {"error": "Sign in first"})
            return _send(200, {"id": principal.session, "expiresAt": iso(expires_at)})
        async with pool.connection() as conn, conn.transaction():
            if request.query_params.get("all") == "true":
                return _send(200, {"ended": await end_all(conn, principal.user_id)})
            cur = await conn.execute(
                "DELETE FROM login_sessions WHERE id = %s", (principal.session,)
            )
            return _send(200, {"ended": cur.rowcount})
    except Exception:
        logger.exception("[sessions] request failed")
        return _send(500, {"error": "Storage error"})
