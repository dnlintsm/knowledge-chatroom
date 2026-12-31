"""Discussion on Experiments (docs/specs/discussion.md).

Comments on an Experiment (031_comments.sql), each optionally naming one of
its Runs, in threads one level deep. They are kept apart from Run evidence:
nothing here touches a Run's record, files or provenance. Each function runs
on the connection it is given, inside the transaction Session opens for its
principal; Session decides who may do what, and row security holds it too.
"""

from __future__ import annotations

import uuid
from typing import Any

from psycopg import AsyncConnection

from .access import is_uuid, iso
from .paths import utf16_len
from .storage import Storage

MAX_CHARS = 10_000


class CommentError(Exception):
    """The request can't be done as asked: an empty comment, a Run of another Experiment, ... (400)."""


class CommentGoneError(Exception):
    """The comment was deleted or removed, so there is nothing left to change (409)."""


class CommentChangedError(Exception):
    """An edit of a text that isn't the comment's now: it was edited since (409)."""


def clean_body(value: Any) -> str:
    """A comment's text, or CommentError: not empty, at most MAX_CHARS characters."""
    if not isinstance(value, str) or not value.strip():
        raise CommentError("Write something first")
    if utf16_len(value) > MAX_CHARS:
        raise CommentError(f"Comments are at most {MAX_CHARS:,} characters")
    return value


_SELECT = """
    SELECT c.id, c.experiment_id, c.run_id, r.number, c.thread_id, c.author_id, a.name,
           workspace_member(c.workspace_id, c.author_id), c.body, c.created_at, c.edited_at,
           c.deleted_at, c.removed_at, c.removed_by, m.name, c.resolved_at, c.resolved_by, s.name
    FROM experiment_comments c
    LEFT JOIN runs r ON r.id = c.run_id
    LEFT JOIN users a ON a.id = c.author_id
    LEFT JOIN users m ON m.id = c.removed_by
    LEFT JOIN users s ON s.id = c.resolved_by
    WHERE c.workspace_id = %(ws)s"""


def _person(id_: Any, name: Any, member: Any = True) -> dict[str, Any] | None:
    if id_ is None:
        return None
    return {"id": str(id_), "name": name, "member": bool(member)}


def _to_comment(row: tuple[Any, ...]) -> dict[str, Any]:
    (id_, experiment, run, run_number, thread, author, author_name, author_member, body, created,
     edited, deleted, removed, removed_by, removed_by_name, resolved, resolved_by,
     resolved_by_name) = row  # fmt: skip
    gone = deleted is not None or removed is not None
    return {
        "id": str(id_),
        "experimentId": str(experiment),
        "runId": str(run) if run else None,
        "runNumber": run_number,
        "threadId": str(thread) if thread else None,
        "author": _person(author, author_name, author_member),
        "body": None if gone else body,
        "createdAt": iso(created),
        "editedAt": iso(edited),
        "deleted": deleted is not None,
        "removedBy": _person(removed_by, removed_by_name) if removed is not None else None,
        "removedAt": iso(removed),
        "resolvedAt": iso(resolved),
        "resolvedBy": _person(resolved_by, resolved_by_name) if resolved is not None else None,
    }


async def list_comments(
    conn: AsyncConnection, workspace_id: str, experiment_id: str
) -> list[dict[str, Any]]:
    """Every comment on an Experiment, oldest first."""
    cur = await conn.execute(
        f"{_SELECT} AND c.experiment_id = %(exp)s ORDER BY c.created_at, c.id",
        {"ws": workspace_id, "exp": experiment_id},
    )
    return [_to_comment(row) for row in await cur.fetchall()]


async def get(conn: AsyncConnection, workspace_id: str, comment_id: str) -> dict[str, Any] | None:
    if not is_uuid(comment_id):
        return None
    cur = await conn.execute(f"{_SELECT} AND c.id = %(id)s", {"ws": workspace_id, "id": comment_id})
    row = await cur.fetchone()
    return _to_comment(row) if row else None


async def add(
    conn: AsyncConnection,
    storage: Storage,
    *,
    experiment_id: str,
    node_id: str | None,
    author_id: str,
    body: str,
    run_id: str | None,
    thread_id: str | None,
) -> str:
    """
    Adds a comment, or a reply to the thread `thread_id`. A reply to a reply
    joins that reply's thread; a reply names its thread's Run. Returns its id.
    """
    if thread_id is not None:
        thread = await get(conn, storage.workspace_id, thread_id)
        if thread is None or thread["experimentId"] != experiment_id:
            raise CommentError("That thread is not on this experiment")
        if thread["threadId"]:
            thread = await get(conn, storage.workspace_id, thread["threadId"])
            if thread is None:
                raise CommentError("That thread is not on this experiment")
        thread_id = thread["id"]
        run_id = thread["runId"]
    elif run_id is not None:
        found = None
        if is_uuid(run_id):
            cur = await conn.execute(
                "SELECT 1 FROM runs WHERE id = %s AND experiment_id = %s AND workspace_id = %s",
                (run_id, experiment_id, storage.workspace_id),
            )
            found = await cur.fetchone()
        if not found:
            raise CommentError("That run is not one of this experiment's")
    # Chosen here: with row-level security a new row may not be readable back.
    comment_id = str(uuid.uuid4())
    await conn.execute(
        """
        INSERT INTO experiment_comments (id, workspace_id, experiment_id, run_id, thread_id, author_id, body)
        VALUES (%s, %s, %s, %s, %s, %s, %s)""",
        (comment_id, storage.workspace_id, experiment_id, run_id, thread_id, author_id, body),
    )
    await _notify(conn, storage, "create", comment_id, experiment_id, node_id)
    return comment_id


async def edit(
    conn: AsyncConnection,
    storage: Storage,
    comment: dict[str, Any],
    body: str,
    node_id: str | None,
    edited_at: str | None,
) -> None:
    """
    Replaces a comment's text, keeping the one it had. `edited_at` names the
    text the edit was made from (the comment's editedAt then; null if it was
    never edited): CommentChangedError when it was edited since.
    """
    cur = await conn.execute(
        "SELECT body, coalesce(edited_at, created_at), edited_at FROM experiment_comments"
        " WHERE id = %s FOR UPDATE",
        (comment["id"],),
    )
    row = await cur.fetchone()
    if row is None:
        raise CommentError("That comment is gone")
    if iso(row[2]) != edited_at:
        raise CommentChangedError("This comment was edited since you opened it; look at it again")
    if row[0] == body:
        return
    await conn.execute(
        "INSERT INTO experiment_comment_versions (comment_id, body, created_at) VALUES (%s, %s, %s)",
        (comment["id"], row[0], row[1]),
    )
    await conn.execute(
        "UPDATE experiment_comments SET body = %s, edited_at = now() WHERE id = %s",
        (body, comment["id"]),
    )
    await _notify(conn, storage, "update", comment["id"], comment["experimentId"], node_id)


async def take_away(
    conn: AsyncConnection,
    storage: Storage,
    comment: dict[str, Any],
    *,
    removed_by: str | None,
    node_id: str | None,
) -> str:
    """
    Deletes a comment (its author), or removes it (`removed_by`: the
    maintainer, an Owner or an Admin): its text and earlier texts are gone, and
    its place in the thread stays. Returns the text it had, for the audit log.
    """
    cur = await conn.execute(
        "SELECT body FROM experiment_comments WHERE id = %s FOR UPDATE", (comment["id"],)
    )
    row = await cur.fetchone()
    text = row[0] if row else ""
    await conn.execute(
        "DELETE FROM experiment_comment_versions WHERE comment_id = %s", (comment["id"],)
    )
    if removed_by is None:
        await conn.execute(
            "UPDATE experiment_comments SET body = '', deleted_at = now() WHERE id = %s",
            (comment["id"],),
        )
    else:
        await conn.execute(
            "UPDATE experiment_comments SET body = '', removed_at = now(), removed_by = %s WHERE id = %s",
            (removed_by, comment["id"]),
        )
    await _notify(conn, storage, "delete", comment["id"], comment["experimentId"], node_id)
    return text


async def set_resolved(
    conn: AsyncConnection,
    storage: Storage,
    thread: dict[str, Any],
    by: str | None,
    node_id: str | None,
) -> None:
    """Resolves a thread (`by`, who resolved it), or reopens it (None)."""
    if by is None:
        await conn.execute(
            "UPDATE experiment_comments SET resolved_at = NULL, resolved_by = NULL WHERE id = %s",
            (thread["id"],),
        )
    else:
        await conn.execute(
            "UPDATE experiment_comments SET resolved_at = now(), resolved_by = %s WHERE id = %s",
            (by, thread["id"]),
        )
    await _notify(conn, storage, "update", thread["id"], thread["experimentId"], node_id)


async def versions(conn: AsyncConnection, comment_id: str) -> list[dict[str, Any]]:
    """A comment's earlier texts, oldest first."""
    cur = await conn.execute(
        """
        SELECT body, created_at FROM experiment_comment_versions
        WHERE comment_id = %s ORDER BY created_at, id""",
        (comment_id,),
    )
    return [{"body": body, "createdAt": iso(at)} for body, at in await cur.fetchall()]


async def _notify(
    conn: AsyncConnection,
    storage: Storage,
    change: str,
    comment_id: str,
    experiment_id: str,
    node_id: str | None,
) -> None:
    # Heard by whoever can see the Experiment (Session.can_see).
    await storage.notify(
        conn,
        {
            "op": "comment",
            "change": change,
            "id": comment_id,
            "experiment": experiment_id,
            "node": node_id,
        },
    )


def threads(found: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Comments as threads: each first comment with its replies, newest activity first."""
    by_id: dict[str, dict[str, Any]] = {}
    out: list[dict[str, Any]] = []
    for comment in found:
        if comment["threadId"] is None:
            thread = {**comment, "replies": []}
            by_id[comment["id"]] = thread
            out.append(thread)
    for comment in found:
        if comment["threadId"] is not None and comment["threadId"] in by_id:
            by_id[comment["threadId"]]["replies"].append(comment)

    def last(thread: dict[str, Any]) -> str:
        times = [thread["createdAt"]] + [r["createdAt"] for r in thread["replies"]]
        return max(t for t in times if t)

    out.sort(key=last, reverse=True)
    return out
