"""The login provider's refresh tokens, one per sign-in, encrypted (login_refresh_tokens).

token_exchange.py uses them to get access tokens for MCP servers. The app hands
one over when someone signs in (POST /identity/sessions); it never leaves this
server again except to the provider.

A provider may accept a refresh token only once and answer with the next one. So
a request leases the row, asks the provider without holding a database
connection, and then writes the new token under its lease. A token that may have
been used is never sent again, since a provider can take that for theft and end
its session: when the answer is lost, or a request dies with the lease, the row
goes and the user signs in again.
"""

from __future__ import annotations

import os
from collections.abc import Sequence
from dataclasses import dataclass

from cryptography.exceptions import InvalidTag
from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.hazmat.primitives.kdf.hkdf import HKDF
from psycopg import AsyncConnection
from psycopg_pool import AsyncConnectionPool

# Longer than the provider is given to answer (token_exchange.PROVIDER_SECONDS),
# so a lease only runs out when its holder died.
LEASE_SECONDS = 30
_NONCE_BYTES = 12


def _derive(secret: str, info: bytes, length: int) -> bytes:
    kdf = HKDF(algorithm=hashes.SHA256(), length=length, salt=b"knowledge-chatroom", info=info)
    return kdf.derive(secret.encode())


class Cipher:
    """AES-256-GCM with REFRESH_TOKEN_KEYS: the first key encrypts, any of them decrypts."""

    def __init__(self, secrets: Sequence[str]) -> None:
        if not secrets:
            raise ValueError("at least one key is needed")
        # A key's id is derived from it, so nobody has to name keys.
        named = [
            (_derive(s, b"refresh-token key id", 8).hex(), _derive(s, b"refresh-token", 32))
            for s in secrets
        ]
        self._current = named[0]
        self._keys = {key_id: AESGCM(key) for key_id, key in named}

    def encrypt(self, session_id: str, token: str) -> tuple[str, bytes]:
        """The key's id, and the nonce and ciphertext. Bound to the sign-in, so it can't be moved to another row."""
        key_id, _ = self._current
        nonce = os.urandom(_NONCE_BYTES)
        sealed = self._keys[key_id].encrypt(nonce, token.encode(), session_id.encode())
        return key_id, nonce + sealed

    def decrypt(self, session_id: str, key_id: str, data: bytes) -> str | None:
        """The token; None when its key is no longer among REFRESH_TOKEN_KEYS or the row was altered."""
        key = self._keys.get(key_id)
        if key is None:
            return None
        try:
            return key.decrypt(
                data[:_NONCE_BYTES], data[_NONCE_BYTES:], session_id.encode()
            ).decode()
        except InvalidTag:
            return None


class Busy(Exception):
    """Another request holds the lease."""


@dataclass(frozen=True)
class Leased:
    """A sign-in's refresh token, this request's to use until the lease ends."""

    session_id: str
    lease: str
    # None when it can't be decrypted.
    token: str | None


class RefreshTokens:
    def __init__(self, pool: AsyncConnectionPool, cipher: Cipher) -> None:
        self._pool = pool
        self._cipher = cipher

    async def keep(self, conn: AsyncConnection, session_id: str, token: str) -> None:
        """Keeps a new sign-in's token, in the transaction that starts the sign-in."""
        key_id, data = self._cipher.encrypt(session_id, token)
        await conn.execute(
            "INSERT INTO login_refresh_tokens (session_id, key_id, token) VALUES (%s, %s, %s)",
            (session_id, key_id, data),
        )

    async def lease(self, session_id: str, subject: str) -> Leased | None:
        """
        The token of `subject`'s live sign-in; None when there is none, or when
        the request that had it last never said what came of it. Raises Busy.
        """
        async with self._pool.connection() as conn:
            await conn.execute(
                "DELETE FROM login_refresh_tokens WHERE session_id = %s AND lease_until <= now()",
                (session_id,),
            )
            cur = await conn.execute(
                """
                UPDATE login_refresh_tokens t
                SET lease = gen_random_uuid(), lease_until = now() + make_interval(secs => %s)
                FROM login_sessions s JOIN users u ON u.id = s.user_id
                WHERE t.session_id = %s AND s.id = t.session_id AND u.subject = %s
                  AND s.expires_at > now() AND t.lease_until IS NULL
                RETURNING t.lease, t.key_id, t.token""",
                (LEASE_SECONDS, session_id, subject),
            )
            row = await cur.fetchone()
            if row is None:
                cur = await conn.execute(
                    """
                    SELECT 1 FROM login_refresh_tokens t
                    JOIN login_sessions s ON s.id = t.session_id JOIN users u ON u.id = s.user_id
                    WHERE t.session_id = %s AND u.subject = %s AND s.expires_at > now()""",
                    (session_id, subject),
                )
                if await cur.fetchone():
                    raise Busy
                return None
        lease, key_id, data = row
        return Leased(session_id, str(lease), self._cipher.decrypt(session_id, key_id, data))

    async def replace(self, held: Leased, token: str) -> bool:
        """
        Writes the token to use next and ends the lease. False when the row is no
        longer this request's: the sign-in ended, or the lease ran out.
        """
        key_id, data = self._cipher.encrypt(held.session_id, token)
        return await self._write(
            """
            UPDATE login_refresh_tokens
            SET key_id = %s, token = %s, lease = NULL, lease_until = NULL, updated_at = now()
            WHERE session_id = %s AND lease = %s""",
            (key_id, data, held.session_id, held.lease),
        )

    async def release(self, held: Leased) -> None:
        """Ends the lease and leaves the token as it is."""
        await self._write(
            "UPDATE login_refresh_tokens SET lease = NULL, lease_until = NULL "
            "WHERE session_id = %s AND lease = %s",
            (held.session_id, held.lease),
        )

    async def drop(self, held: Leased) -> None:
        """Forgets a token the provider refused."""
        await self._write(
            "DELETE FROM login_refresh_tokens WHERE session_id = %s AND lease = %s",
            (held.session_id, held.lease),
        )

    async def _write(self, query: str, params: tuple) -> bool:
        async with self._pool.connection() as conn:
            cur = await conn.execute(query, params)  # pyrefly: ignore[bad-argument-type]
            return cur.rowcount == 1
