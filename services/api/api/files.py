"""Files at the workspace root or in a knowledge node.

Every write adds an immutable version; reads return the current one. Bytes go
to the blob store first, so a crash can leave an unreferenced blob (harmless,
collectable later) but never a dangling row. An experiment's files are their own
place: an experiment's files change on their own, apart from its node's.
"""

from __future__ import annotations

import builtins
from collections.abc import Awaitable, Callable, Collection
from typing import Any

from psycopg import AsyncConnection, errors

from .access import is_uuid, iso
from .blobs import sha256_hex
from .experiments import lock_live_experiment
from .nodes import NodeNotFoundError
from .paths import kind_for_path, mime_for_path, normalize_path
from .storage import Storage
from .text_index import index_blob

InTx = Callable[[AsyncConnection], Awaitable[Any]]


class FileExistsError_(Exception):
    """A create-only write, or a rename, to a path that already has a file."""

    def __init__(self, path: str) -> None:
        super().__init__(f"{path} already exists")
        self.path = path


class FileChangedError(Exception):
    """A write that names the version it replaces (If-Match), when the file is another one now, or gone."""

    def __init__(self, path: str, sha256: str | None) -> None:
        super().__init__(
            f"{path} changed since you read it" if sha256 else f"{path} isn't there any more"
        )
        self.path = path
        # The version the file is now; None when there is no file.
        self.sha256 = sha256


# In `if_match`: any version, as long as the file exists.
ANY_VERSION = "*"

_INFO = """
    SELECT f.path, f.kind, f.mime, v.size, v.blob_sha256, f.updated_at, v.author_type
    FROM files f JOIN file_versions v ON v.id = f.current_version_id"""


def _to_info(row: tuple[Any, ...]) -> dict[str, Any]:
    return {
        "path": row[0],
        "kind": row[1],
        "mime": row[2],
        "size": int(row[3]),
        "sha256": row[4],
        "updatedAt": iso(row[5]),
        "author": row[6],
    }


class FileService:
    """One place's files: the workspace root (node_id None), a knowledge node, or an experiment."""

    def __init__(
        self, storage: Storage, node_id: str | None = None, experiment_id: str | None = None
    ) -> None:
        self.storage = storage
        # None for the workspace root, and for an experiment's files.
        self.node_id = node_id
        self.experiment_id = experiment_id

    @property
    def ws(self) -> str:
        return self.storage.workspace_id

    async def in_node(self, conn: AsyncConnection, node_id: str | None) -> FileService | None:
        """The same workspace's files in another node (None = root), or None if that node doesn't exist."""
        if node_id is not None:
            if not is_uuid(node_id):
                return None
            cur = await conn.execute(
                "SELECT 1 FROM nodes WHERE id = %s AND workspace_id = %s AND deleted_at IS NULL",
                (node_id, self.ws),
            )
            if not await cur.fetchone():
                return None
        return FileService(self.storage, node_id)

    async def in_experiment(self, conn: AsyncConnection, experiment_id: str) -> FileService | None:
        """An experiment's files, or None if it doesn't exist (see experiments.py)."""
        if not is_uuid(experiment_id):
            return None
        cur = await conn.execute(
            "SELECT 1 FROM experiments WHERE id = %s AND workspace_id = %s AND deleted_at IS NULL",
            (experiment_id, self.ws),
        )
        if not await cur.fetchone():
            return None
        return FileService(self.storage, None, experiment_id)

    @property
    def place(self) -> dict[str, Any]:
        """Where change events say this place's files are."""
        if self.experiment_id is not None:
            return {"node": None, "experiment": self.experiment_id}
        return {"node": self.node_id}

    def _here(self) -> tuple[str, tuple[Any, ...]]:
        """WHERE condition for files in this place."""
        if self.experiment_id is not None:
            return "f.workspace_id = %s AND f.experiment_id = %s", (self.ws, self.experiment_id)
        if self.node_id is None:
            return "f.workspace_id = %s AND f.node_id IS NULL AND f.experiment_id IS NULL", (
                self.ws,
            )
        return "f.workspace_id = %s AND f.node_id = %s", (self.ws, self.node_id)

    async def list(self, conn: AsyncConnection) -> builtins.list[dict[str, Any]]:
        here, args = self._here()
        cur = await conn.execute(
            f"{_INFO} WHERE {here} AND f.deleted_at IS NULL ORDER BY f.path",  # pyrefly: ignore[bad-argument-type]
            args,
        )
        return [_to_info(row) for row in await cur.fetchall()]

    async def stat(self, conn: AsyncConnection, raw_path: str) -> dict[str, Any] | None:
        path = normalize_path(raw_path)
        here, args = self._here()
        cur = await conn.execute(
            f"{_INFO} WHERE {here} AND f.path = %s AND f.deleted_at IS NULL",  # pyrefly: ignore[bad-argument-type]
            (*args, path),
        )
        row = await cur.fetchone()
        return _to_info(row) if row else None

    async def stat_version(
        self, conn: AsyncConnection, raw_path: str, version_id: str
    ) -> dict[str, Any] | None:
        """
        One of the live file's own versions, as stat() describes the file: None
        unless `version_id` is a version of the file at that path in this place.
        """
        if not is_uuid(version_id):
            return None
        path = normalize_path(raw_path)
        here, args = self._here()
        cur = await conn.execute(
            f"""
            SELECT f.path, f.kind, v.mime, v.size, v.blob_sha256, v.created_at, v.author_type
            FROM files f JOIN file_versions v ON v.file_id = f.id
            WHERE {here} AND f.path = %s AND f.deleted_at IS NULL AND v.id = %s""",  # pyrefly: ignore[bad-argument-type]
            (*args, path, version_id),
        )
        row = await cur.fetchone()
        return _to_info(row) if row else None

    async def stat_recorded(
        self, conn: AsyncConnection, raw_path: str, version_id: str
    ) -> dict[str, Any] | None:
        """
        A version a Run recorded at `raw_path`, found by its id among this
        place's files, whether that file is still there, was deleted or was
        renamed since: the record outlives the working copy. None for an id
        that is no version of a file here.
        """
        if not is_uuid(version_id):
            return None
        here, args = self._here()
        cur = await conn.execute(
            f"""
            SELECT f.path, f.kind, v.mime, v.size, v.blob_sha256, v.created_at, v.author_type
            FROM files f JOIN file_versions v ON v.file_id = f.id
            WHERE {here} AND v.id = %s""",  # pyrefly: ignore[bad-argument-type]
            (*args, version_id),
        )
        row = await cur.fetchone()
        return {**_to_info(row), "path": normalize_path(raw_path)} if row else None

    async def content(self, info: dict[str, Any]) -> bytes:
        """
        The bytes of a file stat() found. It takes no database connection, so a
        slow object store doesn't hold one of the pool's; a version's
        bytes never change, so reading them after the transaction is the same read.
        """
        return await self.storage.require_blobs().get(info["sha256"])

    async def store(self, raw_path: str, data: bytes, mime: str | None = None) -> None:
        """
        Puts `data` in the blob store ahead of write(..., stored=True), without
        a database connection. Bytes go first anyway (see above):
        a write that then fails leaves an unreferenced blob, never a dangling row.
        """
        path = normalize_path(raw_path)
        await self.storage.require_blobs().put(sha256_hex(data), data, mime or mime_for_path(path))

    async def _lock_node(self, conn: AsyncConnection) -> None:
        """Holds the node or experiment until commit, so it can't be deleted under a write (NodeService.lockLive)."""
        if self.experiment_id is not None:
            await lock_live_experiment(conn, self.ws, self.experiment_id)
            return
        if self.node_id is None:
            return
        cur = await conn.execute(
            "SELECT 1 FROM nodes WHERE id = %s AND workspace_id = %s AND deleted_at IS NULL FOR SHARE",
            (self.node_id, self.ws),
        )
        if not await cur.fetchone():
            raise NodeNotFoundError("Node not found")

    async def _lock_file(self, conn: AsyncConnection, path: str) -> Any | None:
        """Holds the file at `path` until commit, so writers to one path take turns; its id, or None."""
        here, args = self._here()
        cur = await conn.execute(
            f"SELECT f.id FROM files f WHERE {here} AND f.path = %s AND f.deleted_at IS NULL FOR UPDATE OF f",  # pyrefly: ignore[bad-argument-type]
            (*args, path),
        )
        row = await cur.fetchone()
        return row[0] if row else None

    @staticmethod
    async def _current(conn: AsyncConnection, file_id: Any) -> tuple[str | None, str]:
        """
        A locked file's content hash (None before its first version) and mime.
        Its own statement, after the lock: one that waited for another writer
        still sees the versions from before that writer committed, so read
        together with the lock it would miss the version just written.
        """
        cur = await conn.execute(
            """
            SELECT v.blob_sha256, f.mime
            FROM files f LEFT JOIN file_versions v ON v.id = f.current_version_id
            WHERE f.id = %s""",
            (file_id,),
        )
        row = await cur.fetchone()
        assert row is not None
        return row[0], row[1]

    async def write(
        self,
        conn: AsyncConnection,
        raw_path: str,
        data: bytes,
        *,
        mime: str | None = None,
        author: str = "user",
        author_id: str | None = None,
        in_tx: InTx | None = None,
        create_only: bool = False,
        if_match: Collection[str] | None = None,
        stored: bool = False,
    ) -> dict[str, Any]:
        """
        Creates the file when missing; identical bytes add no version. `stored`:
        the bytes are in the blob store already (store(), or another file's). create_only
        refuses an existing file (FileExistsError_). if_match names the versions
        (sha256, or ANY_VERSION) the write may replace: FileChangedError when the
        file is another one now, or isn't there, and nothing is written.
        """
        path = normalize_path(raw_path)
        mime = mime or mime_for_path(path)
        sha256 = sha256_hex(data)
        if not stored:
            await self.storage.require_blobs().put(sha256, data, mime)

        async with conn.transaction():
            await conn.execute(
                "INSERT INTO blobs (sha256, size) VALUES (%s, %s) ON CONFLICT (sha256) DO NOTHING",
                (sha256, len(data)),
            )
            await self._lock_node(conn)
            # Create the row if needed, then lock it so concurrent writers to one
            # path serialize instead of racing on the unique index.
            created = await conn.execute(
                """
                INSERT INTO files (workspace_id, node_id, experiment_id, path, kind, mime)
                VALUES (%s, %s, %s, %s, %s, %s)
                ON CONFLICT (workspace_id, node_id, experiment_id, path) WHERE deleted_at IS NULL DO NOTHING""",
                (self.ws, self.node_id, self.experiment_id, path, kind_for_path(path), mime),
            )
            file_id = await self._lock_file(conn, path)
            assert file_id is not None
            current_sha, current_mime = await self._current(conn, file_id)
            if created.rowcount == 0 and create_only:
                raise FileExistsError_(path)
            if if_match is not None:
                # Decided under the row lock, so two savers who read the same version can't both win.
                if created.rowcount:
                    raise FileChangedError(path, None)
                if ANY_VERSION not in if_match and current_sha not in if_match:
                    raise FileChangedError(path, current_sha)
            if current_sha != sha256 or current_mime != mime:
                cur = await conn.execute(
                    """
                    INSERT INTO file_versions (file_id, blob_sha256, size, mime, author_type, author_id)
                    VALUES (%s, %s, %s, %s, %s, %s) RETURNING id""",
                    (file_id, sha256, len(data), mime, author, author_id),
                )
                (version_id,) = await cur.fetchone()  # pyrefly: ignore[not-iterable]
                # For search; once per distinct content.
                await index_blob(conn, sha256, data)
                await conn.execute(
                    "UPDATE files SET current_version_id = %s, mime = %s, updated_at = now() WHERE id = %s",
                    (version_id, mime, file_id),
                )
                if in_tx:
                    await in_tx(conn)
                await self.storage.notify(
                    conn,
                    {"op": "write", **self.place, "path": path, "sha256": sha256, "author": author},
                )
        info = await self.stat(conn, path)
        assert info is not None
        return info

    async def remove(self, conn: AsyncConnection, raw_path: str, in_tx: InTx | None = None) -> bool:
        """Soft delete: history stays, and the path is free for a new file."""
        path = normalize_path(raw_path)
        async with conn.transaction():
            file_id = await self._lock_file(conn, path)
            if file_id is None:
                return False
            await conn.execute("UPDATE files SET deleted_at = now() WHERE id = %s", (file_id,))
            if in_tx:
                await in_tx(conn)
            await self.storage.notify(conn, {"op": "delete", **self.place, "path": path})
            return True

    async def rename(
        self,
        conn: AsyncConnection,
        raw_from: str,
        raw_to: str,
        *,
        author: str = "user",
        in_tx: InTx | None = None,
    ) -> dict[str, Any] | None:
        """
        Moves a file to another path in the same place, keeping its history.
        None when there is no file at `raw_from`; FileExistsError_ when `raw_to` is
        taken. Change events name `author` (who renamed it).
        """
        source = normalize_path(raw_from)
        target = normalize_path(raw_to)
        here, args = self._here()
        try:
            async with conn.transaction():
                await self._lock_node(conn)
                file_id = await self._lock_file(conn, source)
                if file_id is None:
                    return None
                sha256, mime = await self._current(conn, file_id)
                if source != target:
                    cur = await conn.execute(
                        f"SELECT 1 FROM files f WHERE {here} AND f.path = %s AND f.deleted_at IS NULL",  # pyrefly: ignore[bad-argument-type]
                        (*args, target),
                    )
                    if await cur.fetchone():
                        raise FileExistsError_(target)
                    # A type picked from the old name follows the new one; one set on upload stays.
                    new_mime = mime_for_path(target) if mime == mime_for_path(source) else mime
                    await conn.execute(
                        "UPDATE files SET path = %s, kind = %s, mime = %s, updated_at = now() WHERE id = %s",
                        (target, kind_for_path(target), new_mime, file_id),
                    )
                    if in_tx:
                        await in_tx(conn)
                    await self.storage.notify(conn, {"op": "delete", **self.place, "path": source})
                    await self.storage.notify(
                        conn,
                        {
                            "op": "write",
                            **self.place,
                            "path": target,
                            "sha256": sha256,
                            "author": author,
                        },
                    )
        except errors.UniqueViolation as err:
            # Someone else took the name between the check and the update.
            raise FileExistsError_(target) from err
        return await self.stat(conn, target)

    async def history(
        self, conn: AsyncConnection, raw_path: str
    ) -> builtins.list[dict[str, Any]] | None:
        path = normalize_path(raw_path)
        here, args = self._here()
        cur = await conn.execute(
            f"SELECT f.id FROM files f WHERE {here} AND f.path = %s AND f.deleted_at IS NULL",  # pyrefly: ignore[bad-argument-type]
            (*args, path),
        )
        row = await cur.fetchone()
        if not row:
            return None
        cur = await conn.execute(
            """
            SELECT id, blob_sha256, size, mime, author_type, author_id, created_at
            FROM file_versions WHERE file_id = %s
            ORDER BY created_at DESC, id DESC""",
            (row[0],),
        )
        return [
            {
                "id": str(r[0]),
                "sha256": r[1],
                "size": int(r[2]),
                "mime": r[3],
                "author": r[4],
                "authorId": str(r[5]) if r[5] is not None else None,
                "createdAt": iso(r[6]),
            }
            for r in await cur.fetchall()
        ]
