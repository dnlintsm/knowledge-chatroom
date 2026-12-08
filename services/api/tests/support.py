"""What the tests of api-py's routes share: a migrated Postgres, a client and signed users."""

from __future__ import annotations

import os
import time

import httpx
import psycopg

from api import db, tokens
from api.app import create_app
from api.config import DEFAULT_MIGRATIONS_DIR, Settings

URL = os.environ.get("TEST_DATABASE_URL")
SECRET = "0123456789abcdef0123456789abcdef"
# The default workspace's id in a test database (migrate() sets it), so a
# request or token can name it without asking the database first.
DEFAULT_WS = "00000000-0000-4000-8000-000000000001"
WS_HEADER = "X-Knowledge-Workspace"


async def migrate(url: str, before: str | None = None) -> None:
    """
    Applies every migration (or those before the one named `before`, then the
    rest on a later call) to a new test database and records it. The default
    workspace gets the id DEFAULT_WS, right after 001_init.sql makes it and
    before anything refers to it.
    """
    async with await psycopg.AsyncConnection.connect(url, autocommit=True) as conn:
        await conn.execute(
            "CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, applied_at timestamptz DEFAULT now())"
        )
        cur = await conn.execute("SELECT name FROM schema_migrations")
        done = {row[0] for row in await cur.fetchall()}
        for name in db.known_migrations(DEFAULT_MIGRATIONS_DIR):
            if before is not None and name >= before:
                break
            if name in done:
                continue
            async with conn.transaction():
                await conn.execute((DEFAULT_MIGRATIONS_DIR / name).read_text())  # type: ignore[arg-type]
                await conn.execute("INSERT INTO schema_migrations (name) VALUES (%s)", (name,))
                if name == "001_init.sql":
                    await conn.execute(
                        "UPDATE workspaces SET id = %s WHERE slug = 'default'", (DEFAULT_WS,)
                    )


class Client:
    """
    api-py on a migrated database. Its requests name the default workspace
    (`workspace`), as the app's always name the page's; a request's own
    X-Knowledge-Workspace header replaces it. `workspace=None` sends none.
    """

    def __init__(
        self, url: str, secret: str | None, *, workspace: str | None = DEFAULT_WS, **settings
    ) -> None:
        self.workspace = workspace
        self.app = create_app(
            Settings(
                database_url=url,
                auth_secret=secret,
                migrations_dir=DEFAULT_MIGRATIONS_DIR,
                **settings,
            )
        )

    async def __aenter__(self):
        self._life = self.app.router.lifespan_context(self.app)
        await self._life.__aenter__()
        self._http = httpx.AsyncClient(
            transport=httpx.ASGITransport(app=self.app),
            base_url="http://api",
            headers={WS_HEADER: self.workspace} if self.workspace else None,
        )
        return self._http, self.app

    async def __aexit__(self, *exc):
        await self._http.aclose()
        await self._life.__aexit__(*exc)


def user(sub: str, name: str) -> dict[str, str]:
    claims = {
        "sub": sub,
        "email": f"{name.lower()}@example.com",
        "name": name,
        "exp": int(time.time()) + 3600,
    }
    return {tokens.IDENTITY_HEADER: tokens.sign(claims, SECRET)}


def storage_token(
    sub: str, via: str | None = "mcp:lab", ws: str | None = DEFAULT_WS
) -> dict[str, str]:
    """A storage token for the run's workspace `ws`; None makes a legacy one, without a `ws` claim."""
    claims: dict = {"sub": sub, "exp": int(time.time()) + 3600, "aud": tokens.STORAGE_AUDIENCE}
    if via:
        claims["via"] = via
    if ws:
        claims["ws"] = ws
    return {tokens.STORAGE_HEADER: tokens.sign(claims, SECRET)}


ALICE = user("kc|alice", "Alice")
BOB = user("kc|bob", "Bob")


async def join(
    api: httpx.AsyncClient,
    owner: dict[str, str],
    *people: dict[str, str],
    role: str = "member",
    ws: str = DEFAULT_WS,
) -> list[str]:
    """
    `owner` signs in (the first to sign in is the default workspace's Owner),
    then each of `people` signs in and `owner` adds them to workspace `ws` with
    `role` and no access, as People does: signing in joins no workspace.
    Their user ids, in order.
    """
    ids: list[str] = []
    seen = await api.get("/workspaces", headers=owner)
    assert seen.status_code == 200, seen.text
    for who in people:
        ids.append(await signed_in_id(api, owner, who, ws))
        added = await api.post(
            f"/workspaces/{ws}/members",
            headers=owner,
            json={"userId": ids[-1], "role": role, "access": "none"},
        )
        assert added.status_code in (201, 409), added.text
    return ids


async def signed_in_id(
    api: httpx.AsyncClient, owner: dict[str, str], who: dict[str, str], ws: str = DEFAULT_WS
) -> str:
    """`who` signs in, joining nothing; their user id, as `owner` (an Owner or Admin of `ws`) finds them by email."""
    assert (await api.get("/workspaces", headers=who)).status_code == 200
    claims = tokens.verify(who[tokens.IDENTITY_HEADER], SECRET)
    assert claims is not None
    found = await api.get(
        f"/workspaces/{ws}/lookup", params={"email": claims["email"]}, headers=owner
    )
    assert found.status_code == 200, found.text
    return found.json()["user"]["id"]
