"""Who is calling an MCP server: the chatroom's token, or a Keycloak access token.

The chatroom proves its user with X-Knowledge-User (identity.py), which only it can sign.
Other MCP clients can't get one, so a server may also accept an OAuth access token from
the provider people sign in with. MCP_CALLER_TOKENS says which it takes:

    chatroom   X-Knowledge-User only (the default)
    oidc       an access token only
    either     an access token when the call has an Authorization header, else X-Knowledge-User

An access token proves who is calling and that it was issued for this server (`aud`). It
says nothing of what they may do: a tool that needs a permission checks it itself
(Caller.scopes, Caller.roles). It also opens no workspace: files and memory still need the
chatroom's storage and memory tokens.

Only MCP servers use this module. `api` and `agent` take the chatroom's tokens alone.
Checking a token can fetch the provider's keys, so call require() off the event loop.
"""

from __future__ import annotations

import http.client
import json
import logging
import threading
import time
import urllib.request
from collections.abc import Callable, Mapping
from dataclasses import dataclass
from typing import Any
from urllib.parse import urlsplit

import jwt

from . import identity
from .memory import MEMORY_HEADER
from .storage import STORAGE_HEADER

logger = logging.getLogger("knowledge_chatroom")

# Public-key signatures only: with a shared-key one (HS256), whoever can check a token can make one.
ALGORITHMS = (
    "RS256",
    "RS384",
    "RS512",
    "PS256",
    "PS384",
    "PS512",
    "ES256",
    "ES384",
    "ES512",
    "EdDSA",
)
# How Keycloak names the user behind a client's service account.
SERVICE_ACCOUNT_PREFIX = "service-account-"
# How far this server's clock and the provider's may differ.
LEEWAY_SECONDS = 30
# The provider's keys are fetched again after this long, so a key it withdrew stops working,
KEYS_FRESH_SECONDS = 10 * 60
# still used this long while it can't be reached,
KEYS_USABLE_SECONDS = 60 * 60
# and never fetched more often than this, whatever key ids callers send.
KEYS_RETRY_SECONDS = 30
FETCH_TIMEOUT_SECONDS = 5
# How long a call waits for the fetch another call started: both documents, at the timeout each.
KEYS_WAIT_SECONDS = 2 * FETCH_TIMEOUT_SECONDS
MAX_FETCH_BYTES = 1024 * 1024

_LOOPBACK = ("localhost", "127.0.0.1", "::1")

NO_CHATROOM_USER = (
    "Unknown caller: the chatroom must forward the user (forwardIdentity), "
    "and this server needs the chatroom's KNOWLEDGE_PUBLIC_KEY."
)
NO_ACCESS_TOKEN = "Unknown caller: this server needs an access token issued for it."
BAD_ACCESS_TOKEN = "Unknown caller: the access token isn't valid for this server."
EXPIRED = "Unknown caller: the access token has expired. Get a new one and try again."
NOT_A_PERSON = "Unknown caller: the access token names no signed-in person."
UNAVAILABLE = "The caller can't be checked right now. Try again later."
OTHER_USER = "Unknown caller: the call's tokens aren't all valid and for the same user."


class CallerRefused(Exception):
    """The call proves no user this server accepts. The message is safe to send back."""


@dataclass
class Caller(identity.User):
    """The calling user, and what their access token says of them (empty for a chatroom token)."""

    # The OAuth client the token was issued to. Behind a gateway that exchanges tokens, the gateway.
    client: str | None = None
    scopes: frozenset[str] = frozenset()
    # Their roles on this server's own client; realm roles aren't among them.
    roles: frozenset[str] = frozenset()


def _fetch_json(url: str) -> Any:
    class NoRedirect(urllib.request.HTTPRedirectHandler):
        """A redirect could lead to an address nobody configured, or to plain http."""

        def redirect_request(self, *args: Any, **kwargs: Any) -> None:
            return None

    request = urllib.request.Request(url, headers={"Accept": "application/json"})
    opener = urllib.request.build_opener(NoRedirect)
    with opener.open(request, timeout=FETCH_TIMEOUT_SECONDS) as response:
        body = response.read(MAX_FETCH_BYTES + 1)
    if len(body) > MAX_FETCH_BYTES:
        raise ValueError(f"{url} answered more than {MAX_FETCH_BYTES} bytes")
    return json.loads(body)


def _checked_url(what: str, url: Any, allow_http: bool) -> str:
    """`url` when keys can be trusted from it: https, or http on this machine or by AUTH_ALLOW_HTTP."""
    try:
        parts = urlsplit(url if isinstance(url, str) else "")
        host = parts.hostname
    except ValueError:
        parts, host = urlsplit(""), None
    if parts.scheme not in ("https", "http") or not host:
        raise ValueError(f"{what} must be an https URL")
    if parts.scheme == "http" and not (
        allow_http or host in _LOOPBACK or host.endswith(".localhost")
    ):
        raise ValueError(
            f"{what} must use https (http only for localhost, or with AUTH_ALLOW_HTTP=true)"
        )
    return url


class SigningKeys:
    """The provider's public keys by id, fetched when first needed and kept fresh.

    One call fetches at a time. Calls whose key is known don't wait for it; the others do.
    """

    def __init__(
        self,
        issuer: str,
        jwks_url: str | None = None,
        *,
        allow_http: bool = False,
        fetch: Callable[[str], Any] = _fetch_json,
        clock: Callable[[], float] = time.monotonic,
    ) -> None:
        self._issuer = issuer
        self._jwks_url = jwks_url
        self._allow_http = allow_http
        self._fetch = fetch
        self._clock = clock
        self._refreshing = threading.Lock()
        self._keys: dict[str, jwt.PyJWK] = {}
        self._fetched: float | None = None
        self._tried: float | None = None

    def get(self, kid: str) -> jwt.PyJWK | None:
        """The key named `kid`, or None when the provider has none; CallerRefused when it can't be asked."""
        if self._usable() and kid in self._keys:
            if self._due(kid) and self._refreshing.acquire(blocking=False):
                self._refresh_if_due(kid)
        # Without the key, wait for a fetch another call has started: it may bring it.
        elif self._refreshing.acquire(timeout=KEYS_WAIT_SECONDS):
            self._refresh_if_due(kid)
        else:
            raise CallerRefused(UNAVAILABLE)
        if not self._usable():
            raise CallerRefused(UNAVAILABLE)
        return self._keys.get(kid)

    def _usable(self) -> bool:
        return self._fetched is not None and self._clock() - self._fetched < KEYS_USABLE_SECONDS

    def _due(self, kid: str) -> bool:
        """Whether to fetch the keys for a call that needs `kid`, KEYS_RETRY_SECONDS apart at least."""
        now = self._clock()
        if self._tried is not None and now - self._tried < KEYS_RETRY_SECONDS:
            return False
        stale = self._fetched is None or now - self._fetched >= KEYS_FRESH_SECONDS
        return stale or kid not in self._keys

    def _refresh_if_due(self, kid: str) -> None:
        """Fetches the keys unless another call just did; the caller holds the lock, released here."""
        try:
            if self._due(kid):
                self._refresh()
        finally:
            self._refreshing.release()

    def _refresh(self) -> None:
        self._tried = self._clock()
        try:
            self._keys = self._load()
            self._fetched = self._clock()
        except (OSError, ValueError, http.client.HTTPException) as err:
            logger.warning("couldn't fetch the login provider's keys: %s", err)

    def _load(self) -> dict[str, jwt.PyJWK]:
        url = self._jwks_url
        if url is None:
            found = self._fetch(f"{self._issuer.rstrip('/')}/.well-known/openid-configuration")
            if not isinstance(found, dict) or found.get("issuer") != self._issuer:
                raise ValueError("the provider's configuration is not OIDC_ISSUER's")
            url = _checked_url("the provider's jwks_uri", found.get("jwks_uri"), self._allow_http)
        answer = self._fetch(url)
        listed = answer.get("keys") if isinstance(answer, dict) else None
        if not isinstance(listed, list):
            raise ValueError("the provider's key set has no keys")
        keys: dict[str, jwt.PyJWK] = {}
        for raw in listed:
            if not isinstance(raw, dict) or raw.get("use", "sig") != "sig":
                continue
            kid = raw.get("kid")
            try:
                key = jwt.PyJWK(raw)
            except jwt.PyJWTError:
                continue  # a kind of key this server can't use
            if isinstance(kid, str) and key.algorithm_name in ALGORITHMS:
                keys[kid] = key
        return keys


def _text(value: object) -> str | None:
    return value if isinstance(value, str) and value else None


@dataclass(frozen=True)
class AccessTokens:
    """The access tokens a server accepts: from `issuer`, for `audience`, with every required scope."""

    issuer: str
    audience: str
    keys: SigningKeys
    required_scopes: frozenset[str] = frozenset()
    # OIDC_ASSUME_EMAIL_VERIFIED, as the web app reads it at sign-in.
    assume_email_verified: bool = False

    def verify(self, token: str) -> Caller:
        """The person `token` names; CallerRefused when this server doesn't accept it."""
        try:
            header = jwt.get_unverified_header(token)
            kid = header.get("kid")
            if header.get("alg") not in ALGORITHMS or not isinstance(kid, str):
                raise CallerRefused(BAD_ACCESS_TOKEN)
            key = self.keys.get(kid)
            if key is None:
                raise CallerRefused(BAD_ACCESS_TOKEN)
            claims = jwt.decode(
                token,
                key,
                algorithms=list(ALGORITHMS),
                audience=self.audience,
                issuer=self.issuer,
                leeway=LEEWAY_SECONDS,
                options={"require": ["exp", "iss", "aud", "sub"]},
            )
        except jwt.ExpiredSignatureError:
            raise CallerRefused(EXPIRED) from None
        except jwt.PyJWTError as err:
            logger.info("refused an access token: %s", type(err).__name__)
            raise CallerRefused(BAD_ACCESS_TOKEN) from None
        return self._person(header, claims)

    def _person(self, header: dict[str, Any], claims: dict[str, Any]) -> Caller:
        subject = _text(claims.get("sub"))
        # An ID token is signed with the same keys, but says who signed in to a client. It is
        # no credential for a server. Keycloak names the kind in `typ`; RFC 9068, in the header.
        access = claims.get("typ") == "Bearer" or (
            "typ" not in claims
            and str(header.get("typ")).lower() in ("at+jwt", "application/at+jwt")
        )
        # A token bound to its holder's key (`cnf`) is only good with a proof nobody checks here.
        if not subject or not access or "cnf" in claims:
            raise CallerRefused(BAD_ACCESS_TOKEN)
        # A service account's token usually names no sign-in (`sid`), but does when its client
        # may use refresh tokens. Its username always tells, also after an exchange, so a
        # token that leaves out either one isn't taken for a person's.
        username = _text(claims.get("preferred_username"))
        if (
            not _text(claims.get("sid"))
            or not username
            or username.lower().startswith(SERVICE_ACCOUNT_PREFIX)
        ):
            raise CallerRefused(NOT_A_PERSON)
        scopes = frozenset((_text(claims.get("scope")) or "").split())
        if missing := self.required_scopes - scopes:
            raise CallerRefused(
                f"Not allowed: the access token lacks {', '.join(sorted(missing))}."
            )
        access_by_client = claims.get("resource_access")
        own = access_by_client.get(self.audience) if isinstance(access_by_client, dict) else None
        roles = own.get("roles") if isinstance(own, dict) else None
        # An address its owner only typed in must not pass for theirs. The app's rule
        # (emailIsTrusted in apps/web/src/lib/auth.ts): an explicit false is never trusted.
        email_trusted = claims.get("email_verified") is True or (
            self.assume_email_verified and "email_verified" not in claims
        )
        return Caller(
            # As the app names a person at sign-in, so both kinds of token agree.
            sub=f"{self.issuer}|{subject}",
            email=_text(claims.get("email")) if email_trusted else None,
            name=_text(claims.get("name")) or username,
            client=_text(claims.get("azp")) or _text(claims.get("client_id")),
            scopes=scopes,
            roles=frozenset(r for r in roles if isinstance(r, str))
            if isinstance(roles, list)
            else frozenset(),
        )


@dataclass(frozen=True)
class Accepts:
    """The kinds of token a server takes as proof of its caller."""

    chatroom: bool = True
    oidc: AccessTokens | None = None


def accepts_from_env(env: Mapping[str, str], login: identity.Login) -> Accepts:
    """What this server accepts, from MCP_CALLER_TOKENS and OIDC_*; LoginConfigError when they don't add up."""
    kinds = (env.get("MCP_CALLER_TOKENS") or "").strip().lower() or "chatroom"
    if kinds == "chatroom":
        return Accepts()
    if kinds not in ("oidc", "either"):
        raise identity.LoginConfigError(
            f'MCP_CALLER_TOKENS must be "chatroom", "oidc" or "either", not "{kinds}"'
        )
    if not login.required:
        raise identity.LoginConfigError(
            f"MCP_CALLER_TOKENS={kinds} needs login: set AUTH_MODE=oidc, not local"
        )
    issuer = (env.get("OIDC_ISSUER") or "").strip()
    audience = (env.get("OIDC_AUDIENCE") or "").strip()
    jwks_url = (env.get("OIDC_JWKS_URL") or "").strip() or None
    scopes = frozenset((env.get("OIDC_REQUIRED_SCOPES") or "").split())
    allow_http = env.get("AUTH_ALLOW_HTTP") == "true"
    assume_email = env.get("OIDC_ASSUME_EMAIL_VERIFIED") == "true"
    for name, value in (("OIDC_ISSUER", issuer), ("OIDC_AUDIENCE", audience)):
        if not value:
            raise identity.LoginConfigError(f"MCP_CALLER_TOKENS={kinds} needs {name}")
    if scopes and kinds == "either":
        # The chatroom's own token has no scopes, so its users would pass without them.
        raise identity.LoginConfigError(
            "OIDC_REQUIRED_SCOPES needs MCP_CALLER_TOKENS=oidc: a chatroom token has no scopes"
        )
    try:
        _checked_url("OIDC_ISSUER", issuer, allow_http)
        if jwks_url:
            _checked_url("OIDC_JWKS_URL", jwks_url, allow_http)
    except ValueError as err:
        raise identity.LoginConfigError(str(err)) from None
    keys = SigningKeys(issuer, jwks_url, allow_http=allow_http)
    return Accepts(kinds == "either", AccessTokens(issuer, audience, keys, scopes, assume_email))


def _proven(
    headers: Mapping[str, str], login: identity.Login, accepts: Accepts, server: str
) -> Caller:
    """The user the call's own credential names: an access token, or the chatroom's X-Knowledge-User."""
    authorization = headers.get("authorization")
    if accepts.oidc is None or (accepts.chatroom and authorization is None):
        user = identity.caller(headers, login, f"mcp:{server}")
        if user is None:
            raise CallerRefused(NO_CHATROOM_USER)
        return Caller(sub=user.sub, email=user.email, name=user.name)
    scheme, _, token = (authorization or "").partition(" ")
    if scheme.lower() != "bearer" or not token.strip():
        raise CallerRefused(NO_ACCESS_TOKEN)
    return accepts.oidc.verify(token.strip())


def require(
    headers: Mapping[str, str] | None, login: identity.Login, accepts: Accepts, server: str
) -> Caller:
    """The user calling the server named `server`; CallerRefused when the call can't prove one.

    With login, whichever way the user was proven, every chatroom token in the call is valid
    and theirs: otherwise one user's call would act on another's files or memory.
    """
    headers = headers or {}
    caller = _proven(headers, login, accepts, server)
    if not login.required:
        return caller  # one user, whose memory token is unsigned
    for header, audience in (
        (identity.HEADER, f"mcp:{server}"),
        (STORAGE_HEADER, "storage"),
        (MEMORY_HEADER, "memory"),
    ):
        token = headers.get(header)
        if token is None:
            continue
        user = identity.verify(token, login.key, audience) if login.key else None
        if user is None or user.sub != caller.sub:
            raise CallerRefused(OTHER_USER)
    return caller
