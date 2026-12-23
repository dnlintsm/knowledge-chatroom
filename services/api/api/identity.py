"""Who a request is from.

Without login (AUTH_MODE=local) every request is the built-in local user,
except one that carries a signed identity: that caller has login on, so it is
refused rather than made the local user (RefuseSignedWithoutLogin).
With AUTH_SECRET, the app signs the user into X-Knowledge-User, and a request
without a valid one is refused. On the storage API a valid X-Knowledge-Storage
token wins: Claude acting for its user through the outside service it names
(`via`). The port must stay private either way; the header is only as
trustworthy as the network in front of it.

A token may name the sign-in it came from (`sid`, login_sessions.py). It is
then good only while that sign-in lasts, whatever its own expiry says.
"""

from __future__ import annotations

import base64
import json
import logging
import re
from dataclasses import dataclass
from typing import Any

from fastapi import Request
from starlette.responses import JSONResponse
from starlette.types import ASGIApp, Receive, Scope, Send

from . import tokens
from .access import LEGACY_TOKEN, AccessService, Principal

_UUID = re.compile(r"[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}")
logger = logging.getLogger("api")

LOGIN_MISMATCH = (
    "This API server runs without login (AUTH_MODE=local), but the request is signed for a "
    "user: the app has login on. Set AUTH_MODE=oidc and the app's AUTH_SECRET on the API server."
)
_SIGNED_HEADERS = (tokens.IDENTITY_HEADER.encode(), tokens.STORAGE_HEADER.encode())


class RefuseSignedWithoutLogin:
    """Without login, answers 401 to any request carrying X-Knowledge-User or X-Knowledge-Storage.

    The app and the chat agent send those only with login on. Treating such a
    request as the local user would give every signed-in person the built-in
    owner's access, which is what a secret missing from this server used to do.
    The unsigned `local.` memory token is not one of them.
    """

    def __init__(self, app: ASGIApp) -> None:
        self.app = app
        self.warned = False

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] == "http" and any(name in _SIGNED_HEADERS for name, _ in scope["headers"]):
            if not self.warned:
                self.warned = True
                logger.error(LOGIN_MISMATCH)
            await JSONResponse({"error": LOGIN_MISMATCH}, status_code=401)(scope, receive, send)
            return
        await self.app(scope, receive, send)


async def identify(
    request: Request, access: AccessService, secret: str | None, *, storage_tokens: bool = False
) -> Principal | None:
    """The principal for a request, or None when login is on and it carries no valid identity."""
    if not secret:
        return Principal(user_id=await access.local_user_id())
    storage_header = request.headers.get(tokens.STORAGE_HEADER) if storage_tokens else None
    if storage_header is not None:
        claims = tokens.verify(storage_header, secret, tokens.STORAGE_AUDIENCE)
        via = claims.get("via") if claims else None
        if not claims or not isinstance(via, str) or not via or await ended(access, claims):
            return None
        return Principal(
            user_id=await _user_for(access, claims),
            actor="agent",
            via=via,
            bound_ws=token_ws(claims),
        )
    header = request.headers.get(tokens.IDENTITY_HEADER)
    claims = tokens.verify(header, secret) if header is not None else None
    if not claims or await ended(access, claims):
        return None
    # The app's own token: its email (or the lack of one) is the provider's word.
    return Principal(
        user_id=await _user_for(access, claims, from_app=True), session=claims.get("sid")
    )


async def ended(access: AccessService, claims: dict[str, Any]) -> bool:
    """
    Whether the sign-in a token names is over. One that names none is good
    until it expires: the app checked the sign-in itself (saving a run that
    outlasts it).
    """
    if "sid" not in claims:
        return False
    return await access.session_expiry(claims["sid"], claims["sub"]) is None


async def still_signed_in(request: Request, claims: dict[str, Any]) -> bool:
    """
    `ended`, for the routes that work without storage: whether the sign-in
    behind a verified token lasts. While the database can't be asked, no.
    """
    state = request.app.state
    if "sid" not in claims or not state.settings.database_url:
        return True
    return await state.storage_ready() and not await ended(state.storage.access, claims)


def token_ws(claims: dict[str, Any]) -> str:
    """The workspace a token is bound to: its `ws` claim, or LEGACY_TOKEN (refused) for a token without one."""
    ws = claims.get("ws")
    return ws if isinstance(ws, str) else LEGACY_TOKEN


async def _user_for(access: AccessService, claims: dict, *, from_app: bool = False) -> str:
    email = claims.get("email")
    name = claims.get("name")
    return await access.user_for_subject(
        claims["sub"],
        email if isinstance(email, str) else None,
        name if isinstance(name, str) else None,
        from_app=from_app,
    )


def memory_claims(request: Request, secret: str | None) -> dict[str, Any] | None:
    """
    The claims of the X-Knowledge-Memory token (a run's: `via` and `thread`
    set), or None. Without login, the app's unsigned local.<base64url JSON>.
    """
    header = request.headers.get(tokens.MEMORY_HEADER)
    if header is None:
        return None
    claims: Any = None
    if secret:
        claims = tokens.verify(header, secret, tokens.MEMORY_AUDIENCE)
    elif header.startswith("local."):
        data = header[len("local.") :]
        try:
            raw = base64.urlsafe_b64decode(data + "=" * (-len(data) % 4))
            claims = json.loads(raw.decode("utf-8", errors="replace"))
        except ValueError:
            return None
    if not isinstance(claims, dict):
        return None
    via, thread = claims.get("via"), claims.get("thread")
    if not isinstance(via, str) or not via or not isinstance(thread, str) or not thread:
        return None
    return claims


@dataclass
class MemoryGrant:
    """What an X-Knowledge-Memory token lets its holder do: the user's memory in one chat."""

    user_id: str
    via: str
    thread: str
    node: str | None
    # As Principal.bound_ws: the token's workspace (LEGACY_TOKEN without a `ws` claim).
    bound_ws: str = LEGACY_TOKEN


async def memory_grant(
    access: AccessService, secret: str | None, claims: dict[str, Any]
) -> MemoryGrant | None:
    """The grant for claims memory_claims read; None when their sign-in has ended."""
    if secret and await ended(access, claims):
        return None
    node = claims.get("node")
    user = await _user_for(access, claims) if secret else await access.local_user_id()
    return MemoryGrant(
        user_id=user,
        via=claims["via"],
        thread=claims["thread"],
        node=node if isinstance(node, str) and _UUID.fullmatch(node) else None,
        bound_ws=token_ws(claims),
    )
