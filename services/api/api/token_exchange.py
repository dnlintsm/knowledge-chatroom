"""Access tokens for MCP servers with `tokenExchange`, from the login provider.

Such a server takes the provider's own access token, issued for it, as proof of
who is calling. For a chat run this server gets one with OAuth 2.0 Token
Exchange (RFC 8693): it refreshes the sign-in's refresh token
(refresh_tokens.py), then trades the access token that comes back for one whose
audience is the server. POST /identity/mcp-tokens answers with it. A call from the
"+" menu's buttons (POST /tools) gets one the same way, and it stays here.

    who asks    a run's storage token, or the app's identity token for a button, that names
                its sign-in (`sid`), while that lasts
    for what    a server's name only; its audience and scopes are read from MCP_SERVERS
    the answer  a token and its expiry, or why there is none (Outcome)

The sign-in and the run are checked again once the provider has answered. A
token already given out can't be taken back: it works until it expires.
"""

from __future__ import annotations

import asyncio
import json
import logging
import time
from collections.abc import Iterable, Mapping
from dataclasses import dataclass
from datetime import UTC, datetime
from enum import StrEnum
from typing import Any
from urllib.parse import urlsplit

import httpx

from .access import AccessService, iso
from .refresh_tokens import Busy, RefreshTokens
from .tools import ExternalServer, TokenExchange

logger = logging.getLogger("api")

# For each question to the provider; shorter than refresh_tokens.LEASE_SECONDS.
PROVIDER_SECONDS = 10
# How long a request waits for another one's refresh of the same sign-in.
WAIT_SECONDS = 15
_POLL_SECONDS = 0.1
# Less than half of PROVIDER_SECONDS, as it counts for TCP and for TLS: a provider that
# can't be reached is then known to have been sent nothing.
_CONNECT_SECONDS = 4
# What httpx raises before any of a request is sent.
_NOT_SENT = (httpx.ConnectError, httpx.ConnectTimeout, httpx.PoolTimeout, httpx.ProxyError)
_LOOPBACK = {"localhost", "127.0.0.1", "::1"}
_ACCESS_TOKEN = "urn:ietf:params:oauth:token-type:access_token"


class Outcome(StrEnum):
    """What came of one server's exchange, as POST /identity/mcp-tokens says it."""

    ISSUED = "ISSUED"
    # The sign-in or the provider's session is over, or no refresh token is kept for it.
    REAUTH_REQUIRED = "REAUTH_REQUIRED"
    # The provider gives this user no token for this server, or not with its scopes.
    PERMISSION_DENIED = "PERMISSION_DENIED"
    # The run's storage token expired: only a new run gets tokens.
    RUN_EXPIRED = "RUN_EXPIRED"
    # The provider or the database didn't answer, or refused this deployment's settings.
    TOKEN_SERVICE_UNAVAILABLE = "TOKEN_SERVICE_UNAVAILABLE"
    # MCP_SERVERS has no such server, or it has no tokenExchange.
    NOT_CONFIGURED = "NOT_CONFIGURED"


@dataclass(frozen=True)
class Issued:
    token: str
    # Seconds since the epoch.
    expires: float


class Failed(Exception):
    def __init__(self, outcome: Outcome, *, unanswered: bool = False) -> None:
        super().__init__(outcome)
        self.outcome = outcome
        # The provider may have acted on the request: it was sent, and no answer says what came of it.
        self.unanswered = unanswered


@dataclass(frozen=True)
class ExchangeSettings:
    issuer: str
    client_id: str
    client_secret: str
    # REFRESH_TOKEN_KEYS: the first encrypts, all of them decrypt.
    keys: tuple[str, ...]
    allow_http: bool = False


def _check_url(what: str, url: str, allow_http: bool) -> str:
    """`url` when secrets may be sent to it: https, or http on this machine or by AUTH_ALLOW_HTTP."""
    try:
        parts = urlsplit(url)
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


def exchange_settings(
    env: Mapping[str, str],
    servers: Mapping[str, ExternalServer],
    auth_secret: str | None,
    database_url: str | None,
) -> ExchangeSettings | None:
    """The settings `tokenExchange` needs; None when no server uses it. ValueError when one is missing."""
    using = [name for name, server in servers.items() if server.exchange]
    if not using:
        return None
    why = f"MCP_SERVERS has servers with tokenExchange ({', '.join(using)})"
    if not auth_secret:
        raise ValueError(f"{why}, which needs login: set AUTH_MODE=oidc, not local")
    found = {
        "OIDC_ISSUER": (env.get("OIDC_ISSUER") or "").strip(),
        "OIDC_CLIENT_ID": (env.get("OIDC_CLIENT_ID") or "").strip(),
        "OIDC_CLIENT_SECRET": (env.get("OIDC_CLIENT_SECRET") or "").strip(),
        "REFRESH_TOKEN_KEYS": (env.get("REFRESH_TOKEN_KEYS") or "").strip(),
        "DATABASE_URL": database_url,
    }
    if missing := [name for name, value in found.items() if not value]:
        raise ValueError(f"{why}, which needs {', '.join(missing)}")
    keys = tuple(dict.fromkeys(found["REFRESH_TOKEN_KEYS"].replace(",", " ").split()))
    if any(len(key) < 32 for key in keys):
        raise ValueError(
            "Every key in REFRESH_TOKEN_KEYS needs at least 32 characters, e.g. openssl rand -hex 32"
        )
    if auth_secret in keys:
        raise ValueError("REFRESH_TOKEN_KEYS must not hold AUTH_SECRET: use a key of its own")
    allow_http = env.get("AUTH_ALLOW_HTTP") == "true"
    return ExchangeSettings(
        issuer=_check_url("OIDC_ISSUER", found["OIDC_ISSUER"], allow_http),
        client_id=found["OIDC_CLIENT_ID"],
        client_secret=found["OIDC_CLIENT_SECRET"],
        keys=keys,
        allow_http=allow_http,
    )


def _said(answer: Mapping[str, Any]) -> str:
    """The provider's error for the log, on one line. An error holds no token."""
    parts = (answer.get("error"), answer.get("error_description"))
    return json.dumps(": ".join(str(p) for p in parts if p)[:300], ensure_ascii=False)


def _unavailable(message: str, *args: Any, unanswered: bool = False) -> Failed:
    logger.error(f"[token exchange] {message}", *args)
    return Failed(Outcome.TOKEN_SERVICE_UNAVAILABLE, unanswered=unanswered)


class Provider:
    """The login provider's token endpoint, asked as the app's own client."""

    def __init__(
        self, settings: ExchangeSettings, transport: httpx.AsyncBaseTransport | None = None
    ) -> None:
        self._settings = settings
        self._endpoint: str | None = None
        # No redirects: one could take a token to an address nobody configured.
        self._http = httpx.AsyncClient(
            timeout=httpx.Timeout(
                PROVIDER_SECONDS, connect=_CONNECT_SECONDS, pool=_CONNECT_SECONDS
            ),
            transport=transport,
            follow_redirects=False,
        )

    async def close(self) -> None:
        await self._http.aclose()

    async def _request(self, method: str, url: str, **kwargs: Any) -> tuple[int, dict[str, Any]]:
        try:
            async with asyncio.timeout(PROVIDER_SECONDS):
                response = await self._http.request(method, url, **kwargs)
        except (TimeoutError, httpx.HTTPError) as err:
            raise _unavailable(
                "no answer from %s: %s",
                url,
                type(err).__name__,
                unanswered=not isinstance(err, _NOT_SENT),
            ) from None
        try:
            body = response.json()
        except ValueError:
            body = None
        return response.status_code, body if isinstance(body, dict) else {}

    async def find(self) -> str:
        """
        Reads the token endpoint from the issuer's configuration. Done before
        each refresh, so a provider that is down is noticed while the refresh
        token hasn't been sent and can be used again.
        """
        issuer = self._settings.issuer
        url = f"{issuer.rstrip('/')}/.well-known/openid-configuration"
        status, found = await self._request("GET", url)
        if status != 200 or found.get("issuer") != issuer:
            raise _unavailable("%s isn't the configuration of OIDC_ISSUER (%s)", url, status)
        try:
            self._endpoint = _check_url(
                "The provider's token_endpoint",
                str(found.get("token_endpoint") or ""),
                self._settings.allow_http,
            )
        except ValueError as err:
            raise _unavailable("%s", err) from None
        return self._endpoint

    async def _token(self, **form: str) -> tuple[int, dict[str, Any]]:
        client = {
            "client_id": self._settings.client_id,
            "client_secret": self._settings.client_secret,
        }
        endpoint = self._endpoint or await self.find()
        return await self._request("POST", endpoint, data={**form, **client})

    async def refresh(self, token: str) -> tuple[str, str | None]:
        """An access token for this server's own use, and the next refresh token when there is one."""
        status, answer = await self._token(grant_type="refresh_token", refresh_token=token)
        access, following = answer.get("access_token"), answer.get("refresh_token")
        if status == 200 and isinstance(access, str) and access:
            return access, following if isinstance(following, str) and following else None
        if answer.get("error") == "invalid_grant":
            logger.info("[token exchange] refresh token refused: %s", _said(answer))
            raise Failed(Outcome.REAUTH_REQUIRED)
        # A redirect or a 4xx turns the request away. Anything else, a gateway's 502 or 504
        # say, may come after the provider has used the token up.
        raise _unavailable(
            "refresh failed (%s): %s", status, _said(answer), unanswered=not 300 <= status < 500
        )

    async def exchange(self, name: str, subject: str, wanted: TokenExchange) -> Issued:
        """A token for one server."""
        # From before the request, so the expiry is never later than the token's own.
        asked = time.time()
        status, answer = await self._token(
            grant_type="urn:ietf:params:oauth:grant-type:token-exchange",
            subject_token=subject,
            subject_token_type=_ACCESS_TOKEN,
            requested_token_type=_ACCESS_TOKEN,
            audience=wanted.audience,
            **({"scope": " ".join(wanted.scopes)} if wanted.scopes else {}),
        )
        if status != 200:
            if _no_permission(answer):
                logger.info("[token exchange] %s: refused: %s", name, _said(answer))
                raise Failed(Outcome.PERMISSION_DENIED)
            raise _unavailable("%s: exchange failed (%s): %s", name, status, _said(answer))
        token, seconds, scope = (answer.get(k) for k in ("access_token", "expires_in", "scope"))
        if (
            not isinstance(token, str)
            or not token
            or str(answer.get("token_type")).lower() != "bearer"
            or answer.get("issued_token_type") != _ACCESS_TOKEN
            or not isinstance(seconds, (int, float))
            or isinstance(seconds, bool)
        ):
            raise _unavailable("%s: the exchange gave no bearer access token with an expiry", name)
        # A provider may leave out scopes the user can't have, and must then say which are left.
        if isinstance(scope, str) and not set(wanted.scopes) <= set(scope.split()):
            logger.info("[token exchange] %s: only given the scopes %s", name, json.dumps(scope))
            raise Failed(Outcome.PERMISSION_DENIED)
        return Issued(token, asked + seconds)


def _no_permission(answer: Mapping[str, Any]) -> bool:
    """
    Whether an exchange error is about this user rather than the settings.
    Keycloak answers `invalid_request` for both, so its words decide: anything
    not known to be about the user counts as the deployment's problem.
    """
    error, description = answer.get("error"), str(answer.get("error_description") or "")
    return error in ("access_denied", "invalid_target") or (
        error == "invalid_request" and description.startswith("Requested audience not available")
    )


@dataclass(frozen=True)
class Exchanged:
    # By server name: {outcome} or {outcome: "ISSUED", accessToken, expiresAt}.
    servers: dict[str, dict[str, str]]
    # Why the run gets no token of any kind, whatever it asked for: its sign-in or its storage
    # token is over, or (TOKEN_SERVICE_UNAVAILABLE) the sign-in couldn't be checked.
    stopped: Outcome | None = None


def every(names: Iterable[str], outcome: Outcome) -> dict[str, dict[str, str]]:
    """The same outcome, without a token, for each server."""
    return {name: {"outcome": outcome} for name in names}


class TokenExchanger:
    def __init__(
        self, provider: Provider, refresh: RefreshTokens, servers: Mapping[str, ExternalServer]
    ) -> None:
        self.provider = provider
        self.refresh = refresh
        self._wanted = {n: s.exchange for n, s in servers.items() if s.exchange}

    async def issue(
        self, access: AccessService, claims: Mapping[str, Any], names: Iterable[str]
    ) -> Exchanged:
        """
        A token for each named server, for the user, sign-in and lifetime of the
        token that asks (`claims`, already verified).
        """
        names = list(names)
        wanted = {name: self._wanted[name] for name in names if name in self._wanted}
        found = every(names, Outcome.NOT_CONFIGURED)

        def stopped(outcome: Outcome) -> Exchanged:
            return Exchanged({**found, **every(wanted, outcome)}, outcome)

        if not wanted:
            return Exchanged(found)
        sid, subject = claims.get("sid"), claims["sub"]
        if not isinstance(sid, str) or not sid:
            # A sign-in this server keeps no record of: nothing can say it still lasts.
            return Exchanged({**found, **every(wanted, Outcome.REAUTH_REQUIRED)})
        try:
            made: dict[str, Issued | Outcome] = await self._exchange(sid, subject, wanted)
        except Failed as err:
            made = dict.fromkeys(wanted, err.outcome)
        # The provider took its time: is there still a run to give any token to?
        try:
            until = await access.session_expiry(sid, subject)
        except Exception:
            logger.exception("[token exchange] can't check the sign-in again")
            return stopped(Outcome.TOKEN_SERVICE_UNAVAILABLE)
        if until is None:
            return stopped(Outcome.REAUTH_REQUIRED)
        now = time.time()
        if now >= claims["exp"]:
            return stopped(Outcome.RUN_EXPIRED)
        for name, one in made.items():
            if isinstance(one, Outcome):
                found[name] = {"outcome": one}
                continue
            # Good for starting calls until the first of the three ends.
            ends = min(one.expires, claims["exp"], until.timestamp())
            if ends <= now:
                found[name] = {"outcome": Outcome.TOKEN_SERVICE_UNAVAILABLE}
                continue
            found[name] = {
                "outcome": Outcome.ISSUED,
                "accessToken": one.token,
                "expiresAt": iso(datetime.fromtimestamp(ends, UTC)) or "",
            }
        return Exchanged(found)

    async def _exchange(
        self, sid: str, subject: str, wanted: Mapping[str, TokenExchange]
    ) -> dict[str, Issued | Outcome]:
        token = await self._subject_token(sid, subject)

        async def one(name: str, exchange: TokenExchange) -> Issued | Outcome:
            try:
                return await self.provider.exchange(name, token, exchange)
            except Failed as err:
                return err.outcome

        answers = await asyncio.gather(*(one(n, e) for n, e in wanted.items()))
        return dict(zip(wanted, answers, strict=True))

    async def _subject_token(self, sid: str, subject: str) -> str:
        """The user's access token to exchange, from the sign-in's refresh token."""
        await self.provider.find()  # not on the lease's time
        deadline = time.monotonic() + WAIT_SECONDS
        while True:
            try:
                held = await self.refresh.lease(sid, subject)
                break
            except Busy:
                if time.monotonic() >= deadline:
                    raise _unavailable("another refresh of the same sign-in didn't end") from None
                await asyncio.sleep(_POLL_SECONDS)
        if held is None:
            raise Failed(Outcome.REAUTH_REQUIRED)
        if held.token is None:
            logger.warning("[token exchange] a refresh token's key isn't in REFRESH_TOKEN_KEYS")
            await self.refresh.release(held)
            raise Failed(Outcome.REAUTH_REQUIRED)
        try:
            token, following = await self.provider.refresh(held.token)
        except Failed as err:
            if err.unanswered:
                # Perhaps used up. Sending a one-time token again would make the provider end
                # its session, so it is forgotten, though it might have been good.
                await self.refresh.drop(held)
                raise Failed(Outcome.REAUTH_REQUIRED) from None
            if err.outcome is Outcome.REAUTH_REQUIRED:
                await self.refresh.drop(held)
            else:
                await self.refresh.release(held)
            raise
        # Written even when it is the same one, so it moves to the newest key.
        if not await self.refresh.replace(held, following or held.token):
            raise Failed(Outcome.TOKEN_SERVICE_UNAVAILABLE)
        return token


async def exchange_for(
    state: Any, claims: Mapping[str, Any] | None, names: Iterable[str]
) -> Exchanged:
    """`issue` with what the app holds (`app.state`); no tokens without login or a database."""
    names = list(names)
    exchanger: TokenExchanger | None = state.token_exchange
    if exchanger is None or claims is None:
        return Exchanged(every(names, Outcome.NOT_CONFIGURED))
    try:
        if await state.storage_ready():
            return await exchanger.issue(state.storage.access, claims, names)
    except Exception:
        logger.exception("[token exchange] request failed")
    # The sign-in wasn't checked again, so nobody gets anything.
    unavailable = Outcome.TOKEN_SERVICE_UNAVAILABLE
    return Exchanged(every(names, unavailable), unavailable)
