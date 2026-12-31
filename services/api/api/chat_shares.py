"""Shared chats (migrations/044_chat_shares.sql).

A user shares a read-only copy of one of their chats with people and groups in
its workspace. The copy holds what was asked, what Claude answered and the
names of the steps it took. It leaves out what the viewer may have no access
to: tool arguments and results, thinking, the notes Claude writes between
steps, attachments, and everything about the owner's memory and past chats.

The owner shares what they previewed: a request names the preview's version
and the share it replaces, and changes nothing when either
moved on.

As in chats.py, every query names its user and runs in that user's transaction
(Session.scoped).
"""

from __future__ import annotations

import hashlib
import re
from collections.abc import Collection
from typing import Any

from psycopg import AsyncConnection
from psycopg.types.json import Jsonb

from . import notifications
from .access import is_uuid, iso
from .chats import read_cursor, said, valid_chat_id
from .paths import js_trim
from .run_report import js_json

MAX_AUDIENCE = 200
MAX_PAGE = 100
SHARE_CHANGED = "What this chat shares changed since you opened it; look again before you share"
# Chats from before the agent kept its workspace note out of the transcript
# (repair_chat_history.py) have it inside the user's message, with the open
# file's text. Cut from the first opening tag to the last closing one, so text
# that looks like a tag can't end it early.
_NOTE = re.compile(r"<workspace>\n.*\n</workspace>", re.DOTALL)


class ChatShareError(ValueError):
    """A bad request: answered with 400."""


class ChatShareChangedError(Exception):
    """The chat or its share is no longer what the request names: answered with 409."""


def _private_step(name: str) -> bool:
    """Steps about the owner's memory and past chats, which aren't shared even by name."""
    tool = name.rsplit("__", 1)[-1]
    return tool.startswith(("memory_", "chats_"))


def _calls(message: dict[str, Any]) -> list[str]:
    """The names of the tools an assistant message calls."""
    calls = message.get("toolCalls")
    names = []
    for call in calls if isinstance(calls, list) else ():
        function = call.get("function") if isinstance(call, dict) else None
        name = function.get("name") if isinstance(function, dict) else None
        if isinstance(name, str):
            names.append(name)
    return names


def _turn(messages: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """
    What a turn (all that follows a user message) shares: its answer, with the
    names of its steps. Once Claude has taken a step, only text after the last
    one is the answer. Earlier text is a working note, which may repeat what a
    tool returned, so a turn stopped during a step has no answer, although the
    owner's chat shows its last note (groupSteps in the web app's agent-steps.ts).
    """
    texts = [(i, said(m)) for i, m in enumerate(messages) if m.get("role") == "assistant"]
    texts = [(i, text) for i, text in texts if js_trim(text)]
    steps = [name for m in messages for name in _calls(m) if not _private_step(name)]
    worked = [i for i, m in enumerate(messages) if m.get("role") == "reasoning" or _calls(m)]
    if worked:
        # A message's own calls come after its text, so that text is a note too.
        texts = [(i, text) for i, text in texts if i > worked[-1]][-1:]
    if not texts:
        return [{"role": "assistant", "text": "", "steps": steps}] if steps else []
    answers = [text for _, text in texts]
    return [
        {"role": "assistant", "text": text, "steps": steps if n == len(answers) - 1 else []}
        for n, text in enumerate(answers)
    ]


def shared_messages(messages: Any) -> list[dict[str, Any]]:
    """
    A chat's saved AG-UI messages as a viewer sees them, in order:
    {role: "user", text, attachments} and {role: "assistant", text, steps}.
    Built from what is known to be fine to share, so a kind of message this
    doesn't know is left out.
    """
    shared: list[dict[str, Any]] = []
    turn: list[dict[str, Any]] = []
    for message in messages if isinstance(messages, list) else ():
        if not isinstance(message, dict):
            continue
        if message.get("role") != "user":
            turn.append(message)
            continue
        shared += _turn(turn)
        turn = []
        content = message.get("content")
        parts = content if isinstance(content, list) else []
        attachments = sum(1 for p in parts if isinstance(p, dict) and p.get("type") != "text")
        text = js_trim(_NOTE.sub("", said(message)))
        if text or attachments:
            shared.append({"role": "user", "text": text, "attachments": attachments})
    return shared + _turn(turn)


def shared_version(title: str | None, messages: list[dict[str, Any]]) -> str:
    """The fingerprint of a copy: the same for the same title and messages."""
    return hashlib.sha256(js_json([title, messages]).encode()).hexdigest()


async def preview(
    conn: AsyncConnection, workspace_id: str, user_id: str, chat_id: str, *, lock: bool = False
) -> dict[str, Any] | None:
    """
    What sharing the user's chat now would show: {title, version, messages}.
    None when it isn't theirs, in this workspace. `lock` holds the chat until
    the transaction ends, so no run is added and no other request shares it.
    """
    if not valid_chat_id(chat_id):
        return None
    cur = await conn.execute(
        "SELECT name, messages FROM chats WHERE id = %s AND user_id = %s AND workspace_id = %s"
        + (" FOR NO KEY UPDATE" if lock else ""),
        (chat_id, user_id, workspace_id),
    )
    row = await cur.fetchone()
    if row is None:
        return None
    title, messages = row[0], shared_messages(row[1])
    return {"title": title, "version": shared_version(title, messages), "messages": messages}


async def get_share(
    conn: AsyncConnection, workspace_id: str, user_id: str, chat_id: str
) -> dict[str, Any] | None:
    """The share of one of the user's chats, with who it is for; None when it isn't shared."""
    cur = await conn.execute(
        """
        SELECT id, revision, version, created_at, updated_at FROM chat_shares
        WHERE chat_id = %s AND owner_id = %s AND workspace_id = %s""",
        (chat_id, user_id, workspace_id),
    )
    row = await cur.fetchone()
    if row is None:
        return None
    cur = await conn.execute(
        """
        SELECT u.id, u.name FROM chat_share_access a JOIN users u ON u.id = a.user_id
        WHERE a.share_id = %s ORDER BY lower(u.name), u.id""",
        (row[0],),
    )
    people = await cur.fetchall()
    cur = await conn.execute(
        "SELECT id, name FROM chat_share_groups(%s, %s) ORDER BY lower(name), id",
        (row[0], user_id),
    )
    teams = await cur.fetchall()
    return {
        "id": str(row[0]),
        "revision": row[1],
        "version": row[2],
        "createdAt": iso(row[3]),
        "updatedAt": iso(row[4]),
        "users": [{"id": str(uid), "name": name} for uid, name in people],
        "groups": [{"id": str(gid), "name": name} for gid, name in teams],
    }


async def _hold_owner(conn: AsyncConnection, workspace_id: str, user_id: str) -> None:
    """
    Holds the workspace and the owner's membership until the transaction ends.
    Every change to a share takes them first, then the chat, then the share: a
    member's removal holds the workspace before it changes shares
    (workspaces.py, remove_member), and the other order deadlocks with it.
    """
    await conn.execute("SELECT lock_workspace_member(%s, %s)", (workspace_id, user_id))


async def _hold_audience(
    conn: AsyncConnection, workspace_id: str, users: Collection[str], groups: Collection[str]
) -> None:
    """
    Checks the people are members and the groups are the workspace's, and holds
    them until the transaction ends, so a removal waits and then takes what
    this gives (025_experiment_maintainers.sql, lock_workspace_member). In
    order, so two requests don't wait for each other.
    """
    for user_id in sorted(users):
        cur = await conn.execute("SELECT lock_workspace_member(%s, %s)", (workspace_id, user_id))
        row = await cur.fetchone()
        if not (row and row[0]):
            raise ChatShareError("They aren't a member of this workspace; add them to it first")
    for group_id in sorted(groups):
        cur = await conn.execute("SELECT lock_workspace_group(%s, %s)", (workspace_id, group_id))
        row = await cur.fetchone()
        if not (row and row[0]):
            raise ChatShareError("Group not found")


async def set_share(
    conn: AsyncConnection,
    workspace_id: str,
    user_id: str,
    chat_id: str,
    *,
    replaces: tuple[str, int] | None,
    version: str | None,
    users: list[str],
    groups: list[str],
) -> dict[str, Any] | None:
    """
    Shares one of the user's chats with `users` and `groups`, or changes its
    share: `version` makes a new copy, which must still be the one previewed,
    and without it the copy stays. `replaces` is the share this replaces, as
    (id, revision), None for a chat that isn't shared: a share made after stopping starts
    its revisions over. None when the chat isn't the user's.
    """
    if not all(is_uuid(i) for i in (*users, *groups)):
        raise ChatShareError("Expected user and group ids")
    people = {i.lower() for i in users} - {user_id}
    teams = {i.lower() for i in groups}
    if not people and not teams:
        raise ChatShareError("Choose at least one person or group to share with")
    if len(people) + len(teams) > MAX_AUDIENCE:
        raise ChatShareError(f"Share with at most {MAX_AUDIENCE} people and groups")
    await _hold_owner(conn, workspace_id, user_id)
    await _hold_audience(conn, workspace_id, people, teams)
    now = await preview(conn, workspace_id, user_id, chat_id, lock=True)
    if now is None:
        return None
    share = await get_share(conn, workspace_id, user_id, chat_id)
    if ((share["id"], share["revision"]) if share else None) != replaces:
        raise ChatShareChangedError(SHARE_CHANGED)
    if version is None and share is None:
        raise ChatShareError("Sharing a chat needs the version you previewed")
    if version is not None and version != now["version"]:
        raise ChatShareChangedError(
            "The chat changed since the preview; look again before you share"
        )
    if version is not None and not now["messages"]:
        raise ChatShareError("This chat has nothing to share yet")
    before = await notifications.share_readers(conn, share["id"], user_id) if share else set()
    if share is None:
        cur = await conn.execute(
            """
            INSERT INTO chat_shares (chat_id, workspace_id, owner_id, title, messages, version)
            VALUES (%s, %s, %s, %s, %s, %s) RETURNING id""",
            (
                chat_id,
                workspace_id,
                user_id,
                now["title"],
                Jsonb(now["messages"], dumps=js_json),
                now["version"],
            ),
        )
        row = await cur.fetchone()
        assert row is not None
        share_id = str(row[0])
    else:
        share_id = share["id"]
        # Read above without a lock: a removal of one of its people may have
        # changed it since, or something else deleted it.
        cur = await conn.execute(
            """
            UPDATE chat_shares SET revision = revision + 1
            WHERE id = %s AND revision = %s RETURNING id""",
            (share_id, share["revision"]),
        )
        if await cur.fetchone() is None:
            raise ChatShareChangedError(SHARE_CHANGED)
        if version is not None and version != share["version"]:
            await conn.execute(
                """
                UPDATE chat_shares SET title = %s, messages = %s, version = %s, updated_at = now()
                WHERE id = %s""",
                (now["title"], Jsonb(now["messages"], dumps=js_json), now["version"], share_id),
            )
        await conn.execute("DELETE FROM chat_share_access WHERE share_id = %s", (share_id,))
    await conn.execute(
        """
        INSERT INTO chat_share_access (share_id, user_id, group_id)
        SELECT %(share)s::uuid, u, NULL::uuid FROM unnest(%(users)s::uuid[]) u
        UNION ALL SELECT %(share)s::uuid, NULL, g FROM unnest(%(groups)s::uuid[]) g""",
        {"share": share_id, "users": list(people), "groups": list(teams)},
    )
    await notifications.chat_shared(conn, share_id, user_id, before)
    return await get_share(conn, workspace_id, user_id, chat_id)


async def remove_share(
    conn: AsyncConnection, workspace_id: str, user_id: str, chat_id: str
) -> str | None:
    """Stops sharing one of the user's chats: the share's id, or None when it wasn't shared."""
    await _hold_owner(conn, workspace_id, user_id)
    # Before the share, as set_share takes them.
    await conn.execute(
        """
        SELECT 1 FROM chats WHERE id = %s AND user_id = %s AND workspace_id = %s
        FOR NO KEY UPDATE""",
        (chat_id, user_id, workspace_id),
    )
    cur = await conn.execute(
        """
        SELECT id FROM chat_shares WHERE chat_id = %s AND owner_id = %s AND workspace_id = %s
        FOR UPDATE""",
        (chat_id, user_id, workspace_id),
    )
    row = await cur.fetchone()
    if row is None:
        return None
    readers = await notifications.share_readers(conn, str(row[0]), user_id)
    await conn.execute("DELETE FROM chat_shares WHERE id = %s", (row[0],))
    await notifications.chat_unshared(conn, readers)
    return str(row[0])


_SHARED = """
    SELECT s.id, s.title, s.updated_at, u.id, u.name, {more}
    FROM chat_shares s JOIN users u ON u.id = s.owner_id
    WHERE s.workspace_id = %s"""


def _shared(row: tuple) -> dict[str, Any]:
    return {
        "id": str(row[0]),
        "title": row[1],
        "updatedAt": iso(row[2]),
        "owner": {"id": str(row[3]), "name": row[4]},
    }


async def shared_with(
    conn: AsyncConnection,
    workspace_id: str,
    user_id: str,
    *,
    limit: int | None = None,
    cursor: str | None = None,
) -> dict[str, Any]:
    """The chats others share with the user in this workspace, the latest copies first, a page at a time."""
    count = min(max(limit or 50, 1), MAX_PAGE)
    query = _SHARED.format(more="s.updated_at::text") + (
        " AND s.id = ANY (ARRAY(SELECT chat_shares_with(%s)))"
    )
    params: list[Any] = [workspace_id, user_id]
    if cursor:
        at, last_id = read_cursor(cursor)
        if not is_uuid(last_id):
            raise ChatShareError("Invalid cursor")
        query += " AND (s.updated_at, s.id) < (%s::timestamptz, %s::uuid)"
        params += [at, last_id]
    cur = await conn.execute(
        query + " ORDER BY s.updated_at DESC, s.id DESC LIMIT %s", (*params, count + 1)
    )
    rows = await cur.fetchall()
    page = rows[:count]
    return {
        "chats": [_shared(row) for row in page],
        "nextCursor": f"{page[-1][5]}|{page[-1][0]}" if len(rows) > count else None,
    }


async def get_shared(
    conn: AsyncConnection, workspace_id: str, user_id: str, share_id: str
) -> dict[str, Any] | None:
    """
    One shared chat, for its owner and who it is shared with: {chat, messages}.
    None for anyone else, as for one that doesn't exist.
    """
    if not is_uuid(share_id):
        return None
    cur = await conn.execute(
        _SHARED.format(more="s.messages")
        + " AND s.id = %s AND (s.owner_id = %s OR s.id = ANY (ARRAY(SELECT chat_shares_with(%s))))",
        (workspace_id, share_id, user_id, user_id),
    )
    row = await cur.fetchone()
    return {"chat": _shared(row), "messages": row[5]} if row else None
