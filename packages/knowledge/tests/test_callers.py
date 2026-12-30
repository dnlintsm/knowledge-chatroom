"""knowledge_chatroom.callers: which tokens prove an MCP server's caller, and which don't."""

import base64
import json
import threading
import time
from concurrent.futures import ThreadPoolExecutor, wait
from http.server import BaseHTTPRequestHandler, HTTPServer

import jwt
import pytest
from cryptography.hazmat.primitives.asymmetric import rsa
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

from knowledge_chatroom import callers, identity

ISSUER = "https://login.example.com/realms/lab"
AUDIENCE = "inventory-mcp"
ALICE = f"{ISSUER}|u-alice"
KEY = rsa.generate_private_key(public_exponent=65537, key_size=2048)
OTHER_KEY = rsa.generate_private_key(public_exponent=65537, key_size=2048)
CHATROOM_KEY = Ed25519PrivateKey.generate()
LOGIN = identity.Login(required=True, key=CHATROOM_KEY.public_key())


def jwk(key=KEY, kid="k1", **more) -> dict:
    return {
        **jwt.algorithms.RSAAlgorithm.to_jwk(key.public_key(), as_dict=True),
        "kid": kid,
        **more,
    }


class Provider:
    """The login provider's two documents, and how often each was asked for."""

    def __init__(self) -> None:
        self.keys = [jwk(alg="RS256", use="sig")]
        self.issuer = ISSUER
        self.jwks_uri = f"{ISSUER}/certs"
        self.asked: list[str] = []
        self.down = False
        self.now = 1000.0

    def fetch(self, url: str):
        self.asked.append(url)
        if self.down:
            raise OSError("connection refused")
        if url == f"{ISSUER}/.well-known/openid-configuration":
            return {"issuer": self.issuer, "jwks_uri": self.jwks_uri}
        assert url == f"{ISSUER}/certs"
        return {"keys": self.keys}

    def signing_keys(self, **kwargs) -> callers.SigningKeys:
        return callers.SigningKeys(ISSUER, fetch=self.fetch, clock=lambda: self.now, **kwargs)


@pytest.fixture
def provider() -> Provider:
    return Provider()


def accepts(provider: Provider, chatroom: bool = False, scopes: str = "") -> callers.Accepts:
    tokens = callers.AccessTokens(
        ISSUER, AUDIENCE, provider.signing_keys(), frozenset(scopes.split())
    )
    return callers.Accepts(chatroom=chatroom, oidc=tokens)


def access_token(key=KEY, alg="RS256", headers=None, **claims) -> str:
    """Alice's access token as Keycloak makes it; a claim given as None is left out."""
    found = {
        "iss": ISSUER,
        "aud": AUDIENCE,
        "sub": "u-alice",
        "exp": int(time.time()) + 300,
        "iat": int(time.time()),
        "typ": "Bearer",
        "azp": "agent-app",
        "sid": "s1",
        "scope": "email inventory.read",
        "email": "alice@example.com",
        "email_verified": True,
        "name": "Alice",
        "preferred_username": "alice",
        "resource_access": {AUDIENCE: {"roles": ["use"]}, "other-mcp": {"roles": ["admin"]}},
        **claims,
    }
    found = {k: v for k, v in found.items() if v is not None}
    given = {k: v for k, v in {"kid": "k1", **(headers or {})}.items() if v is not None}
    return jwt.encode(found, key, algorithm=alg, headers=given)


def chatroom_token(sub: str = ALICE, aud: str = "mcp:lab", exp: float = 4102444800) -> str:
    def b64(data: bytes) -> str:
        return base64.urlsafe_b64encode(data).decode().rstrip("=")

    body = "v2." + b64(json.dumps({"sub": sub, "aud": aud, "exp": exp}).encode())
    return body + "." + b64(CHATROOM_KEY.sign(body.encode()))


def call(accepted: callers.Accepts, token: str | None = None, login=LOGIN, **headers: str):
    sent = {name.replace("_", "-"): value for name, value in headers.items()}
    if token is not None:
        sent["authorization"] = f"Bearer {token}"
    return callers.require(sent, login, accepted, "lab")


# --- a token this server accepts -----------------------------------------------------


def test_an_access_token_names_the_person_as_the_app_does(provider):
    assert call(accepts(provider), access_token()) == callers.Caller(
        sub=ALICE,
        email="alice@example.com",
        name="Alice",
        client="agent-app",
        scopes=frozenset({"email", "inventory.read"}),
        roles=frozenset({"use"}),  # on this server's client: other-mcp's "admin" is not one here
    )


def test_an_email_the_provider_does_not_vouch_for_is_left_out(provider):
    for verified in (False, None, "true"):
        caller = call(accepts(provider), access_token(email_verified=verified))
        assert (caller.sub, caller.email) == (ALICE, None)


def test_a_provider_that_never_sends_email_verified_can_be_trusted_by_setting():
    provider = Provider()
    tokens = callers.AccessTokens(
        ISSUER, AUDIENCE, provider.signing_keys(), assume_email_verified=True
    )
    accepted = callers.Accepts(chatroom=False, oidc=tokens)
    assert call(accepted, access_token(email_verified=None)).email == "alice@example.com"
    assert call(accepted, access_token(email_verified=False)).email is None


def test_a_standard_access_token_header_is_enough_without_keycloaks_typ(provider):
    token = access_token(typ=None, headers={"typ": "at+jwt"})
    assert call(accepts(provider), token).sub == ALICE


# --- tokens it refuses ---------------------------------------------------------------


@pytest.mark.parametrize(
    "token",
    [
        access_token(aud="other-mcp"),
        access_token(aud=None),
        access_token(iss="https://login.example.com/realms/other"),
        access_token(iss=None),
        access_token(exp=None),
        access_token(sub=None),
        access_token(nbf=int(time.time()) + 3600),
        access_token(key=OTHER_KEY),
        access_token(headers={"kid": "unknown"}),
        access_token(headers={"kid": None}),
        access_token(cnf={"jkt": "x"}),
        access_token()[:-8] + "AAAAAAAA",
        "not.a.jwt",
        "opaque",
        "é",
    ],
    ids=[
        "for another server",
        "no audience",
        "another issuer",
        "no issuer",
        "no expiry",
        "no subject",
        "not valid yet",
        "another key",
        "unknown key id",
        "no key id",
        "bound to its holder's key",
        "tampered",
        "malformed",
        "opaque",
        "not ascii",
    ],
)
def test_a_token_not_made_for_this_server_is_refused(provider, token):
    with pytest.raises(callers.CallerRefused, match="isn't valid for this server"):
        call(accepts(provider), token)


def test_an_expired_token_says_so(provider):
    old = access_token(exp=int(time.time()) - callers.LEEWAY_SECONDS - 5)
    with pytest.raises(callers.CallerRefused, match="has expired"):
        call(accepts(provider), old)


def test_an_id_token_is_not_an_access_token(provider):
    """Same keys, issuer and person; it only tells a client who signed in."""
    for token in (access_token(typ="ID"), access_token(typ="Refresh"), access_token(typ=None)):
        with pytest.raises(callers.CallerRefused, match="isn't valid"):
            call(accepts(provider), token)


def test_a_service_account_is_not_a_person(provider):
    """Its tokens have a subject and an audience too, and a `sid` when its client may refresh them."""
    service = {"sub": "u-service", "name": None}
    for claims in (
        {**service, "sid": None, "preferred_username": "service-account-agent-app"},
        {**service, "preferred_username": "service-account-agent-app"},
        {**service, "preferred_username": None},  # nothing tells it from a person
        {"sid": None},
    ):
        with pytest.raises(callers.CallerRefused, match="no signed-in person"):
            call(accepts(provider), access_token(**claims))


def test_a_shared_key_or_unsigned_token_is_refused(provider):
    """With the public key taken as an HMAC secret, anyone could sign."""
    claims = jwt.decode(access_token(), options={"verify_signature": False})
    provider.keys.append({"kty": "oct", "kid": "shared", "alg": "HS256", "k": "c2VjcmV0" * 6})
    shared = jwt.encode(claims, b"secret" * 6, algorithm="HS256", headers={"kid": "shared"})
    unsigned = jwt.encode(claims, None, algorithm="none", headers={"kid": "k1"})
    for token in (shared, unsigned):
        with pytest.raises(callers.CallerRefused, match="isn't valid"):
            call(accepts(provider), token)


def test_the_right_audience_without_the_needed_scope_is_refused(provider):
    """`aud` says who a token is for, not what its holder may do."""
    accepted = accepts(provider, scopes="inventory.read inventory.write")
    with pytest.raises(callers.CallerRefused, match=r"lacks inventory\.write\."):
        call(accepted, access_token())
    assert call(accepted, access_token(scope="inventory.write inventory.read")).sub == ALICE
    with pytest.raises(callers.CallerRefused, match="lacks"):
        call(accepted, access_token(scope=None))


# --- which kinds a server takes --------------------------------------------------------


def test_by_default_only_the_chatrooms_token_counts():
    signed = {"x_knowledge_user": chatroom_token()}
    assert call(callers.Accepts(), **signed) == callers.Caller(sub=ALICE)
    # A gateway's or a service's own credential, as today: it proves no user.
    assert call(callers.Accepts(), "service-key", **signed).sub == ALICE
    with pytest.raises(callers.CallerRefused, match="forwardIdentity"):
        call(callers.Accepts(), access_token())
    local = identity.Login(required=False)
    assert call(callers.Accepts(), login=local).sub == identity.LOCAL_USER.sub


def test_a_server_for_access_tokens_refuses_the_chatrooms_alone(provider):
    """Else a denied exchange could be got round with the identity the chatroom always has."""
    with pytest.raises(callers.CallerRefused, match="needs an access token"):
        call(accepts(provider), x_knowledge_user=chatroom_token())
    for authorization in ("", "Bearer", "Bearer ", "Basic dTpw"):
        with pytest.raises(callers.CallerRefused, match="needs an access token"):
            call(accepts(provider), authorization=authorization)
    assert provider.asked == []


def test_either_never_falls_back_from_a_bad_access_token(provider):
    either = accepts(provider, chatroom=True)
    assert call(either, x_knowledge_user=chatroom_token()).sub == ALICE
    assert call(either, access_token()).client == "agent-app"
    with pytest.raises(callers.CallerRefused, match="isn't valid"):
        call(either, access_token(aud="other-mcp"), x_knowledge_user=chatroom_token())
    with pytest.raises(callers.CallerRefused, match="forwardIdentity"):
        call(either)


KINDS = {
    "x_knowledge_user": "mcp:lab",
    "x_knowledge_storage": "storage",
    "x_knowledge_memory": "memory",
}


@pytest.mark.parametrize(
    ("mode", "proof"),
    [
        ("chatroom", "chatroom token"),
        ("oidc", "access token"),
        ("either", "chatroom token"),
        ("either", "access token"),
    ],
)
def test_tokens_sent_together_must_name_one_person(provider, mode, proof):
    """However the caller was proven, in every mode that takes that proof."""
    accepted = callers.Accepts() if mode == "chatroom" else accepts(provider, mode == "either")
    if proof == "access token":
        sent, beside = {"authorization": f"Bearer {access_token()}"}, KINDS
    else:
        sent = {"x_knowledge_user": chatroom_token()}
        beside = {k: v for k, v in KINDS.items() if k != "x_knowledge_user"}
    every = {header: chatroom_token(aud=audience) for header, audience in beside.items()}
    assert call(accepted, **sent, **every).sub == ALICE
    for header, audience in beside.items():
        assert call(accepted, **sent, **{header: every[header]}).sub == ALICE
        for bad in (
            chatroom_token(f"{ISSUER}|u-bob", audience),
            chatroom_token(aud="mcp:other"),
            chatroom_token(aud=audience, exp=1),
            "tok",
            "",
        ):
            with pytest.raises(callers.CallerRefused, match="same user"):
                call(accepted, **sent, **{**every, header: bad})


def test_without_the_chatrooms_key_only_an_access_token_alone_is_accepted(provider):
    keyless = identity.Login(required=True)
    for accepted in (accepts(provider), accepts(provider, chatroom=True)):
        assert call(accepted, access_token(), login=keyless).sub == ALICE
        for header, audience in KINDS.items():
            with pytest.raises(callers.CallerRefused, match="same user"):
                call(accepted, access_token(), keyless, **{header: chatroom_token(aud=audience)})
    with pytest.raises(callers.CallerRefused, match="KNOWLEDGE_PUBLIC_KEY"):
        call(accepts(provider, chatroom=True), login=keyless, x_knowledge_user=chatroom_token())


def test_without_login_the_unsigned_memory_token_is_left_to_the_api():
    local = identity.Login(required=False)
    caller = call(callers.Accepts(), login=local, x_knowledge_memory="local.e30")
    assert caller.sub == identity.LOCAL_USER.sub


# --- the provider's keys -----------------------------------------------------------------


def test_the_keys_are_fetched_once_and_again_when_stale(provider):
    accepted = accepts(provider)
    for _ in range(3):
        call(accepted, access_token())
    assert len(provider.asked) == 2  # the configuration, then the keys
    provider.now += callers.KEYS_FRESH_SECONDS
    call(accepted, access_token())
    assert len(provider.asked) == 4
    # A key the provider withdrew stops working.
    provider.keys = [jwk(OTHER_KEY, "k2")]
    provider.now += callers.KEYS_FRESH_SECONDS
    with pytest.raises(callers.CallerRefused, match="isn't valid"):
        call(accepted, access_token())


def test_a_new_key_is_found_and_made_up_ids_do_not_flood_the_provider(provider):
    accepted = accepts(provider)
    call(accepted, access_token())
    provider.keys.append(jwk(OTHER_KEY, "k2"))
    provider.now += callers.KEYS_RETRY_SECONDS
    assert call(accepted, access_token(key=OTHER_KEY, headers={"kid": "k2"})).sub == ALICE
    asked = len(provider.asked)
    for n in range(20):
        with pytest.raises(callers.CallerRefused):
            call(accepted, access_token(headers={"kid": f"made-up-{n}"}))
    assert len(provider.asked) == asked


def test_an_outage_keeps_known_keys_for_a_while_then_refuses(provider):
    accepted = accepts(provider)
    call(accepted, access_token())
    provider.down = True
    provider.now += callers.KEYS_FRESH_SECONDS
    assert call(accepted, access_token()).sub == ALICE
    provider.now += callers.KEYS_USABLE_SECONDS
    with pytest.raises(callers.CallerRefused, match="can't be checked right now"):
        call(accepted, access_token())
    provider.down = False
    provider.now += callers.KEYS_RETRY_SECONDS
    assert call(accepted, access_token()).sub == ALICE


class PausedFetch:
    """Holds the provider's answers back until released, to line calls up behind a fetch."""

    def __init__(self, keys: callers.SigningKeys) -> None:
        self.entered, self.release = threading.Event(), threading.Event()
        fetch = keys._fetch

        def paused(url):
            self.entered.set()
            assert self.release.wait(5)
            return fetch(url)

        keys._fetch = paused


def test_a_refresh_does_not_hold_up_calls_whose_key_is_known(provider):
    keys = provider.signing_keys()
    keys.get("k1")
    provider.now += callers.KEYS_FRESH_SECONDS
    paused = PausedFetch(keys)
    with ThreadPoolExecutor() as pool:
        refresh = pool.submit(keys.get, "k1")
        try:
            assert paused.entered.wait(5)
            assert pool.submit(keys.get, "k1").result(2) is not None
            # Nor when the fetch takes so long that another would be due.
            provider.now += callers.KEYS_RETRY_SECONDS
            assert pool.submit(keys.get, "k1").result(2) is not None
            assert not refresh.done()
        finally:
            paused.release.set()
        assert refresh.result(5) is not None


@pytest.mark.parametrize("start", ["cold", "rotation", "long outage"])
def test_calls_that_need_a_key_being_fetched_share_that_fetch(provider, start):
    accepted = accepts(provider)
    assert accepted.oidc is not None
    token = access_token()
    if start != "cold":
        call(accepted, token)
    if start == "rotation":
        provider.keys.append(jwk(OTHER_KEY, "k2"))
        provider.now += callers.KEYS_RETRY_SECONDS
        token = access_token(key=OTHER_KEY, headers={"kid": "k2"})
    if start == "long outage":
        provider.now += callers.KEYS_USABLE_SECONDS
    provider.asked.clear()
    paused = PausedFetch(accepted.oidc.keys)
    with ThreadPoolExecutor() as pool:
        try:
            first = pool.submit(call, accepted, token)
            assert paused.entered.wait(5)
            others = [pool.submit(call, accepted, token) for _ in range(3)]
            # They wait for the fetch: none has been refused meanwhile.
            assert not wait(others, timeout=0.3).done
        finally:
            paused.release.set()
        assert [c.result(5).sub for c in (first, *others)] == [ALICE] * 4
    assert provider.asked.count(f"{ISSUER}/certs") == 1


def test_calls_waiting_for_a_failed_fetch_do_not_each_try_again(provider):
    provider.down = True
    keys = provider.signing_keys()
    paused = PausedFetch(keys)
    with ThreadPoolExecutor() as pool:
        try:
            calls = [pool.submit(keys.get, "k1")]
            assert paused.entered.wait(5)
            calls += [pool.submit(keys.get, "k1") for _ in range(3)]
        finally:
            paused.release.set()
        for waiting in calls:
            with pytest.raises(callers.CallerRefused, match="can't be checked"):
                waiting.result(5)
    assert len(provider.asked) == 1


def test_a_call_waits_only_so_long_for_anothers_fetch(provider, monkeypatch):
    monkeypatch.setattr(callers, "KEYS_WAIT_SECONDS", 0.05)
    keys = provider.signing_keys()
    paused = PausedFetch(keys)
    with ThreadPoolExecutor() as pool:
        first = pool.submit(keys.get, "k1")
        try:
            assert paused.entered.wait(5)
            with pytest.raises(callers.CallerRefused, match="can't be checked"):
                keys.get("k1")
        finally:
            paused.release.set()
        assert first.result(5) is not None


@pytest.mark.parametrize(
    "wrong", [{"issuer": "https://evil.example.com"}, {"jwks_uri": "http://login.example.com/c"}]
)
def test_keys_come_only_from_the_configured_provider_over_https(provider, wrong):
    for name, value in wrong.items():
        setattr(provider, name, value)
    with pytest.raises(callers.CallerRefused, match="can't be checked"):
        call(accepts(provider), access_token())


def test_keys_for_encryption_are_not_used(provider):
    provider.keys = [jwk(use="enc")]
    with pytest.raises(callers.CallerRefused, match="isn't valid"):
        call(accepts(provider), access_token())


def test_fetching_over_http_refuses_redirects_and_huge_answers():
    class Handler(BaseHTTPRequestHandler):
        def do_GET(self):
            if self.path == "/moved":
                self.send_response(302)
                self.send_header("Location", "/keys")
                self.end_headers()
                return
            body = b'{"keys": []}' if self.path == "/keys" else b" " * (callers.MAX_FETCH_BYTES + 1)
            self.send_response(200)
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def log_message(self, *args):
            pass

    server = HTTPServer(("127.0.0.1", 0), Handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    base = f"http://127.0.0.1:{server.server_port}"
    try:
        assert callers._fetch_json(f"{base}/keys") == {"keys": []}
        with pytest.raises(OSError):
            callers._fetch_json(f"{base}/moved")
        with pytest.raises(ValueError, match="more than"):
            callers._fetch_json(f"{base}/huge")
    finally:
        server.shutdown()
        server.server_close()


# --- settings ------------------------------------------------------------------------------

OIDC = {"MCP_CALLER_TOKENS": "oidc", "OIDC_ISSUER": ISSUER, "OIDC_AUDIENCE": AUDIENCE}


def test_unset_a_server_takes_the_chatrooms_tokens_as_before():
    for env in ({}, {"MCP_CALLER_TOKENS": " "}, {"MCP_CALLER_TOKENS": "Chatroom"}):
        assert callers.accepts_from_env(env, LOGIN) == callers.Accepts()


def test_the_settings_say_what_is_accepted():
    only = callers.accepts_from_env({**OIDC, "OIDC_REQUIRED_SCOPES": "a  b"}, LOGIN)
    assert only.chatroom is False and only.oidc is not None
    assert (only.oidc.issuer, only.oidc.audience) == (ISSUER, AUDIENCE)
    assert only.oidc.required_scopes == {"a", "b"}
    assert only.oidc.assume_email_verified is False
    assumed = callers.accepts_from_env({**OIDC, "OIDC_ASSUME_EMAIL_VERIFIED": "true"}, LOGIN)
    assert assumed.oidc is not None and assumed.oidc.assume_email_verified is True
    either = callers.accepts_from_env({**OIDC, "MCP_CALLER_TOKENS": "either"}, LOGIN)
    assert either.chatroom is True and either.oidc is not None
    for http in (
        {"OIDC_ISSUER": "http://localhost:8080/realms/lab"},
        {"OIDC_JWKS_URL": "http://keycloak:8080/certs", "AUTH_ALLOW_HTTP": "true"},
    ):
        assert callers.accepts_from_env({**OIDC, **http}, LOGIN).oidc is not None


@pytest.mark.parametrize(
    ("change", "message"),
    [
        ({"MCP_CALLER_TOKENS": "keycloak"}, "must be"),
        ({"OIDC_ISSUER": ""}, "needs OIDC_ISSUER"),
        ({"OIDC_AUDIENCE": " "}, "needs OIDC_AUDIENCE"),
        ({"OIDC_ISSUER": "http://login.example.com"}, "OIDC_ISSUER must use https"),
        ({"OIDC_ISSUER": "login.example.com"}, "OIDC_ISSUER must be an https URL"),
        ({"OIDC_JWKS_URL": "http://keycloak:8080/certs"}, "OIDC_JWKS_URL must use https"),
        ({"MCP_CALLER_TOKENS": "either", "OIDC_REQUIRED_SCOPES": "a"}, "has no scopes"),
    ],
)
def test_settings_that_do_not_add_up_stop_startup(change, message):
    with pytest.raises(identity.LoginConfigError, match=message):
        callers.accepts_from_env({**OIDC, **change}, LOGIN)


def test_access_tokens_need_login():
    with pytest.raises(identity.LoginConfigError, match="needs login"):
        callers.accepts_from_env(OIDC, identity.Login(required=False))
