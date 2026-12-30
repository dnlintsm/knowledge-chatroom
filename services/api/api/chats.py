"""Chat history (migrations/017_chats.sql).

Each AG-UI thread the app's chat runs is a chat owned by the user who started
it. The app's CopilotKit runner (apps/web/src/lib/chat-runner.ts) saves every
finished run here and replays a chat's runs when it is opened again.

Every query names its user and runs in that user's transaction (Session.scoped),
as the restricted role when row-level security is on, so Postgres keeps chats
private too: nobody reads another person's chats, workspace owners included. What
a user shares is a copy, kept apart (chat_shares.py).

Claude searches past chats and reads one (search_chats, chat_lines_of) through
/memory/agent (memory_agent.py). Incognito chats are never found or read.
"""

from __future__ import annotations

import re
from datetime import datetime
from typing import Any

from psycopg import AsyncConnection, sql
from psycopg.types.json import Jsonb

from .access import iso
from .chat_snapshot_events import expand_snapshots, split_snapshots
from .memory import _js_string, like_pattern, query_words
from .paths import JS_SPACE, js_trim
from .run_report import js_json
from .text_index import from_units, to_units

MAX_NAME = 200
# Words searched for at most, and the characters of each line shown around them.
MAX_WORDS = 8
SNIPPET = 160
_ELLIPSIS = "\u2026"
_SPACES = re.compile(f"[{JS_SPACE}]+")
_COLUMNS = "id, name, agent_id, archived, created_at, updated_at, last_run_at, chat_shared(id)"
_MAX_RUN_SEQ = 2**31 - 1
MAX_RUN_PAGE = 20
_RUN_CURSOR = re.compile(r"([1-9][0-9]{0,9}):([1-9][0-9]{0,9})")


class ChatError(ValueError):
    """A bad request: answered with 400."""


class ChatTakenError(Exception):
    """The thread id is another user's chat: answered with 403."""

    def __init__(self) -> None:
        super().__init__("This chat belongs to someone else")


def valid_chat_id(value: Any) -> bool:
    """1 to 200 characters, counted as JavaScript counts them."""
    return isinstance(value, str) and 0 < len(to_units(value)) <= 200


def clean_name(name: str | None) -> str | None:
    """Spaces collapsed, trimmed and cut to MAX_NAME characters; None when nothing is left."""
    if name is None:
        return None
    clean = from_units(to_units(js_trim(_SPACES.sub(" ", name)))[:MAX_NAME])
    return clean or None


def _to_json(value: Any) -> Jsonb:
    """Stored as JSON.stringify writes it, so a chat reads the same whichever server saved it."""
    return Jsonb(value, dumps=js_json)


def _summary(row: tuple) -> dict[str, Any]:
    id_, name, agent_id, archived, created_at, updated_at, last_run_at, shared = row[:8]
    return {
        "id": id_,
        "name": name,
        "agentId": agent_id,
        "archived": archived,
        "createdAt": iso(created_at),
        "updatedAt": iso(updated_at),
        "lastRunAt": iso(last_run_at),
        # Whether others can open a copy of it (chat_shares.py).
        "shared": shared,
    }


def read_cursor(cursor: str) -> tuple[str, str]:
    """A cursor is the last row's "<updatedAt>|<id>", updatedAt as Postgres writes timestamptz."""
    bar = cursor.find("|")
    at = cursor[:bar] if bar >= 0 else cursor
    valid = bar >= 1
    if valid:
        try:
            datetime.fromisoformat(re.sub(r"([+-]\d\d)$", r"\1:00", at))
        except ValueError:
            valid = False
    if not valid:
        raise ChatError("Invalid cursor")
    return at, cursor[bar + 1 :]


def _limit(value: int | None) -> int:
    """Math.min(Math.max(Math.trunc(limit ?? 50) || 50, 1), 200)."""
    return min(max(value or 50, 1), 200)


async def list_chats(
    conn: AsyncConnection,
    workspace_id: str,
    user_id: str,
    *,
    agent_id: str | None = None,
    include_archived: bool = False,
    limit: int | None = None,
    cursor: str | None = None,
) -> dict[str, Any]:
    """The user's chats, most recently active first, a page at a time."""
    count = _limit(limit)
    after = read_cursor(cursor) if cursor else None
    parts: list[sql.Composable] = [
        sql.SQL(
            f"SELECT {_COLUMNS}, updated_at::text AS at FROM chats WHERE user_id = %s AND workspace_id = %s"
        )
    ]
    params: list[Any] = [user_id, workspace_id]
    if agent_id:
        parts.append(sql.SQL("AND agent_id = %s"))
        params.append(agent_id)
    if not include_archived:
        parts.append(sql.SQL("AND NOT archived"))
    if after:
        # The cursor keeps updated_at to the microsecond, as text.
        parts.append(sql.SQL("AND (updated_at, id) < (%s::timestamptz, %s)"))
        params.extend(after)
    parts.append(sql.SQL("ORDER BY updated_at DESC, id DESC LIMIT %s"))
    params.append(count + 1)
    cur = await conn.execute(sql.SQL(" ").join(parts), params)
    rows = await cur.fetchall()
    page = rows[:count]
    last = page[-1] if page else None
    return {
        "threads": [_summary(r) for r in page],
        "nextCursor": f"{last[8]}|{last[0]}" if len(rows) > count and last else None,
    }


# Tools that bring nothing in from outside the user's own words and notes:
# finding (deferred) tools, and Claude's changes to memory. memory_view is one
# too unless it reads a shared note (someone else's words).
_OWN_TOOLS = frozenset({"ToolSearch", "memory_save", "memory_edit", "memory_delete", "memory_view"})
# The browser's question card: its result is the user's own answers. Matched
# by its whole name, so an outside server's tool of the same name still counts.
_ASK_USER = frozenset({"askUser", "mcp__ag_ui__askUser"})


def read_outside_content(messages: Any) -> bool:
    """
    Whether Claude used anything in this chat but the user's words and own
    notes: a file, a search, an outside tool, a shared note, a past chat. What
    it read stays in the conversation, so from then on text from there could
    be steering it, and its memory changes wait for the user.
    `messages` are a chat's saved AG-UI messages.
    """
    if not isinstance(messages, list):
        return False
    for message in messages:
        calls = message.get("toolCalls") if isinstance(message, dict) else None
        for call in calls if isinstance(calls, list) else ():
            function = call.get("function") if isinstance(call, dict) else None
            if not isinstance(function, dict):
                return True
            name = function.get("name")
            if not isinstance(name, str):
                return True
            if name in _ASK_USER:
                continue
            # mcp__memory__memory_save and the like: the tool's own name is the last part.
            base = name.rsplit("__", 1)[-1]
            if base not in _OWN_TOOLS:
                return True
            if base == "memory_view" and "shared:" in str(function.get("arguments") or ""):
                return True
    return False


async def chat_read_outside_content(
    conn: AsyncConnection, workspace_id: str, user_id: str, chat_id: str
) -> bool:
    """read_outside_content for one of the user's chats; False for a chat not saved yet."""
    found = await get_chat(conn, workspace_id, user_id, chat_id)
    return bool(found) and read_outside_content(found["messages"])


async def get_chat(
    conn: AsyncConnection, workspace_id: str, user_id: str, chat_id: str
) -> dict[str, Any] | None:
    """One of the user's chats in the workspace, with its latest messages; None when it isn't theirs or there."""
    if not valid_chat_id(chat_id):
        return None
    cur = await conn.execute(
        f"SELECT {_COLUMNS}, messages FROM chats WHERE id = %s AND user_id = %s AND workspace_id = %s",
        (chat_id, user_id, workspace_id),
    )
    row = await cur.fetchone()
    return {"chat": _summary(row), "messages": row[8]} if row else None


async def chat_runs(
    conn: AsyncConnection, workspace_id: str, user_id: str, chat_id: str
) -> list[dict[str, Any]] | None:
    """The chat's runs in order; None when it isn't the user's, in this workspace."""
    if not await _owns_chat(conn, workspace_id, user_id, chat_id):
        return None
    cur = await conn.execute(
        "SELECT run_id, parent_run_id, events, created_at, snapshot_refs FROM chat_runs WHERE chat_id = %s ORDER BY seq",
        (chat_id,),
    )
    return await resolve_runs(conn, chat_id, await cur.fetchall())


async def resolve_runs(
    conn: AsyncConnection, chat_id: str, rows: list[tuple[Any, ...]]
) -> list[dict[str, Any]]:
    """Resolve snapshots in one batch for the selected rows of a chat checked by the caller."""
    digests = {
        digest
        for _, _, _, _, refs in rows
        if refs
        for snapshot in refs.values()
        for digest in snapshot
    }
    values = {}
    if digests:
        cur = await conn.execute(
            "SELECT digest, message FROM chat_snapshot_messages WHERE chat_id = %s AND digest = ANY(%s)",
            (chat_id, list(digests)),
        )
        values = dict(await cur.fetchall())
    return [
        {
            "runId": run_id,
            "parentRunId": parent,
            "events": expand_snapshots(events, refs, values),
            "createdAt": iso(created_at),
        }
        for run_id, parent, events, created_at, refs in rows
    ]


async def _owns_chat(conn: AsyncConnection, workspace_id: str, user_id: str, chat_id: str) -> bool:
    if not valid_chat_id(chat_id):
        return False
    # Keep deletion and reuse of the ID from racing the run and snapshot reads.
    cur = await conn.execute(
        "SELECT 1 FROM chats WHERE id = %s AND user_id = %s AND workspace_id = %s FOR KEY SHARE",
        (chat_id, user_id, workspace_id),
    )
    return await cur.fetchone() is not None


async def chat_run_page(
    conn: AsyncConnection,
    workspace_id: str,
    user_id: str,
    chat_id: str,
    limit: int,
    cursor: str | None,
) -> dict[str, Any] | None:
    """A chronological page, bounded by the last run when the first page was read."""
    after, through = 0, None
    if cursor is not None:
        match = _RUN_CURSOR.fullmatch(cursor)
        if match is None:
            raise ChatError("Invalid run cursor")
        after, through = int(match[1]), int(match[2])
        if not after <= through <= _MAX_RUN_SEQ:
            raise ChatError("Invalid run cursor")
    if not await _owns_chat(conn, workspace_id, user_id, chat_id):
        return None
    # The extra sequence number tells us there is another page. Limit the
    # index scan before joining the run payload, so those events stay unread.
    cur = await conn.execute(
        """
        WITH boundary AS (
            SELECT coalesce(%s, (SELECT max(seq) FROM chat_runs WHERE chat_id = %s)) AS last_seq
        ), page AS MATERIALIZED (
            SELECT seq FROM chat_runs, boundary
            WHERE chat_id = %s AND seq > %s AND seq <= last_seq
            ORDER BY seq LIMIT %s
        )
        SELECT run_id, parent_run_id, events, created_at, snapshot_refs, r.seq, boundary.last_seq,
               EXISTS (SELECT 1 FROM page WHERE seq > r.seq)
        FROM (SELECT seq FROM page ORDER BY seq LIMIT %s) p
        JOIN chat_runs r USING (seq)
        CROSS JOIN boundary
        WHERE r.chat_id = %s
        ORDER BY r.seq
        """,
        (through, chat_id, chat_id, after, limit + 1, limit, chat_id),
    )
    rows = await cur.fetchall()
    last = rows[-1] if rows else None
    return {
        "runs": await resolve_runs(conn, chat_id, [row[:5] for row in rows]),
        "nextCursor": f"{last[5]}:{last[6]}" if last and last[7] else None,
    }


async def run_metadata(
    conn: AsyncConnection, workspace_id: str, user_id: str, chat_id: str
) -> dict[str, Any] | None:
    """The latest run and message IDs, without reading or sending its event bodies."""
    if not valid_chat_id(chat_id):
        return None
    cur = await conn.execute(
        """
        SELECT
          (SELECT r.run_id FROM chat_runs r WHERE r.chat_id = c.id ORDER BY r.seq DESC LIMIT 1),
          COALESCE(c.message_ids, ARRAY(SELECT m->>'id' FROM jsonb_array_elements(c.messages) m
                                       WHERE jsonb_typeof(m->'id') = 'string'))
        FROM chats c WHERE c.id = %s AND c.user_id = %s AND c.workspace_id = %s
        """,
        (chat_id, user_id, workspace_id),
    )
    row = await cur.fetchone()
    return {"lastRunId": row[0], "messageIds": row[1]} if row else None


async def append_run(
    conn: AsyncConnection, workspace_id: str, user_id: str, chat_id: str, run: dict[str, Any]
) -> dict[str, Any]:
    """Saves a finished run, starting the chat on its first. Raises ChatTakenError for another user's chat."""
    await conn.execute(
        "INSERT INTO chats (id, workspace_id, user_id, agent_id) VALUES (%s, %s, %s, %s) ON CONFLICT (id) DO NOTHING",
        (chat_id, workspace_id, user_id, run["agentId"]),
    )
    # Locks the chat, so two runs saved at once get their own seq. Another
    # user's chat isn't found (row security hides it, the user_id test too),
    # nor one in another workspace: a chat lives in one.
    cur = await conn.execute(
        "SELECT 1 FROM chats WHERE id = %s AND user_id = %s AND workspace_id = %s FOR NO KEY UPDATE",
        (chat_id, user_id, workspace_id),
    )
    if await cur.fetchone() is None:
        raise ChatTakenError
    events, refs, values = split_snapshots(run["events"])
    if values:
        cur = await conn.execute(
            "SELECT digest FROM chat_snapshot_messages WHERE chat_id = %s AND digest = ANY(%s)",
            (chat_id, list(values)),
        )
        for (digest,) in await cur.fetchall():
            del values[digest]
    if values:
        await conn.execute(
            """
            INSERT INTO chat_snapshot_messages (chat_id, digest, message)
            SELECT %s, entry.key, entry.value FROM jsonb_each(%s) entry
            """,
            (chat_id, _to_json(values)),
        )
    await conn.execute(
        """
        INSERT INTO chat_runs (chat_id, seq, run_id, parent_run_id, events, snapshot_refs)
        SELECT %s, coalesce(max(seq), 0) + 1, %s, %s, %s, %s FROM chat_runs WHERE chat_id = %s""",
        (
            chat_id,
            run["runId"],
            run.get("parentRunId"),
            _to_json(events),
            _to_json(refs) if refs else None,
            chat_id,
        ),
    )
    messages = run["messages"]
    message_ids = [
        message["id"]
        for message in messages
        if isinstance(message, dict) and isinstance(message.get("id"), str)
    ]
    cur = await conn.execute(
        f"""
        UPDATE chats SET messages = %s, message_ids = %s, name = coalesce(name, %s),
                        updated_at = now(), last_run_at = now()
        WHERE id = %s RETURNING {_COLUMNS}""",
        (_to_json(messages), message_ids, clean_name(run.get("name")), chat_id),
    )
    return _summary(await cur.fetchone())  # pyrefly: ignore[bad-argument-type]


_KEEP = object()


async def update_chat(
    conn: AsyncConnection,
    workspace_id: str,
    user_id: str,
    chat_id: str,
    *,
    name: Any = _KEEP,
    archived: Any = _KEEP,
) -> dict[str, Any] | None:
    """Renames or (un)archives one of the user's chats; None when it isn't theirs."""
    if not valid_chat_id(chat_id):
        return None
    sets: list[sql.Composable] = []
    params: list[Any] = []
    if name is not _KEEP:
        sets.append(sql.SQL("name = %s"))
        params.append(clean_name(name))
    if archived is not _KEEP:
        sets.append(sql.SQL("archived = %s"))
        params.append(archived)
    assignments = sql.SQL(", ").join(sets) if sets else sql.SQL("name = name")
    cur = await conn.execute(
        sql.SQL(
            f"UPDATE chats SET {{}} WHERE id = %s AND user_id = %s AND workspace_id = %s RETURNING {_COLUMNS}"
        ).format(assignments),
        (*params, chat_id, user_id, workspace_id),
    )
    row = await cur.fetchone()
    return _summary(row) if row else None


async def remove_chat(conn: AsyncConnection, workspace_id: str, user_id: str, chat_id: str) -> bool:
    """Deletes one of the user's chats in the workspace for good, with its runs."""
    if not valid_chat_id(chat_id):
        return False
    cur = await conn.execute(
        "DELETE FROM chats WHERE id = %s AND user_id = %s AND workspace_id = %s RETURNING id",
        (chat_id, user_id, workspace_id),
    )
    return await cur.fetchone() is not None


def _text_of(part: Any) -> str:
    """String(part.text ?? "") for a text part, else ""."""
    if not isinstance(part, dict) or part.get("type") != "text":
        return ""
    value = part.get("text")
    return "" if value is None else _js_string(value)


def said(message: dict[str, Any]) -> str:
    """An AG-UI message's text: its content, or its text parts a line each."""
    content = message.get("content")
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        return "\n".join(t for t in (_text_of(p) for p in content) if t)
    return ""


def chat_lines(messages: Any) -> list[dict[str, str]]:
    """What the user and Claude said in a chat's messages, in order."""
    lines: list[dict[str, str]] = []
    for message in messages if isinstance(messages, list) else []:
        if not isinstance(message, dict):
            continue
        role = message.get("role")
        if role not in ("user", "assistant"):
            continue
        text = said(message)
        if js_trim(text):
            lines.append({"role": role, "text": text})
    return lines


_SEARCH = """
    SELECT c.id, c.name, c.updated_at, c.messages, m.matched FROM chats c
    CROSS JOIN LATERAL (
      SELECT coalesce(c.name, '') || E'\\n' || coalesce(string_agg(
        CASE jsonb_typeof(e->'content')
          WHEN 'string' THEN e->>'content'
          WHEN 'array' THEN (
            SELECT string_agg(p->>'text', E'\\n') FROM jsonb_array_elements(e->'content') p
            WHERE jsonb_typeof(p) = 'object' AND p->>'type' = 'text')
        END, E'\\n'), '') AS said
      FROM jsonb_array_elements(CASE jsonb_typeof(c.messages) WHEN 'array' THEN c.messages ELSE '[]'::jsonb END) e
      WHERE e->>'role' IN ('user', 'assistant')
    ) t
    CROSS JOIN LATERAL (
      SELECT count(*)::int AS matched FROM unnest(%s::text[]) w WHERE t.said ILIKE w
    ) m
    WHERE c.user_id = %s AND c.workspace_id = %s
      AND (%s::text IS NULL OR c.id <> %s)
      AND NOT EXISTS (
        SELECT 1 FROM memory_incognito_chats i
        WHERE i.workspace_id = c.workspace_id AND i.user_id = c.user_id AND i.thread_id = c.id)
      AND m.matched > 0
    ORDER BY m.matched DESC, c.updated_at DESC
    LIMIT %s"""


def _snippets(lines: list[dict[str, str]], found: list[str]) -> list[str]:
    """Up to two lines around the words found, as `role: …text…`."""
    snippets: list[str] = []
    for line in lines:
        text = to_units(line["text"])
        lower = to_units(line["text"].lower())
        hits = [i for i in (lower.find(to_units(w)) for w in found) if i >= 0]
        if not hits:
            continue
        start = max(0, min(hits) - SNIPPET // 2)
        cut = js_trim(_SPACES.sub(" ", from_units(text[start : start + SNIPPET])))
        before = _ELLIPSIS if start > 0 else ""
        after = _ELLIPSIS if start + SNIPPET < len(text) else ""
        snippets.append(f"{line['role']}: {before}{cut}{after}")
        if len(snippets) == 2:
            break
    return snippets


async def search_chats(
    conn: AsyncConnection,
    workspace_id: str,
    user_id: str,
    query: str,
    exclude: str | None = None,
    limit: int | None = None,
) -> list[dict[str, Any]]:
    """
    The user's past chats with the query's words in their name or messages,
    those with the most words first, then the latest. Incognito chats, and
    `exclude` (the chat asking), are never results.
    """
    words = query_words(query, MAX_WORDS)
    if not words:
        return []
    chosen = limit if limit else 5
    cur = await conn.execute(
        _SEARCH,
        (
            [like_pattern(w) for w in words],
            user_id,
            workspace_id,
            exclude or None,
            exclude or None,
            min(max(chosen or 5, 1), 20),
        ),
    )
    hits = []
    for id_, name, updated_at, messages, matched in await cur.fetchall():
        lines = chat_lines(messages)
        said = "\n".join([name or "", *(line["text"] for line in lines)]).lower()
        found = [w for w in words if w in said]
        hits.append(
            {
                "id": id_,
                "name": name,
                "updatedAt": iso(updated_at),
                "matched": matched,
                "snippets": _snippets(lines, found),
            }
        )
    return hits


async def chat_lines_of(
    conn: AsyncConnection, workspace_id: str, user_id: str, chat_id: str
) -> dict[str, Any] | None:
    """
    One of the user's chats, as what was said: {chat, lines}; None when it
    isn't theirs, doesn't exist, or is incognito.
    """
    if not valid_chat_id(chat_id):
        return None
    cur = await conn.execute(
        f"""
        SELECT {_COLUMNS}, messages FROM chats c
        WHERE c.id = %s AND c.user_id = %s AND c.workspace_id = %s
          AND NOT EXISTS (
            SELECT 1 FROM memory_incognito_chats i
            WHERE i.workspace_id = c.workspace_id AND i.user_id = c.user_id AND i.thread_id = c.id)""",
        (chat_id, user_id, workspace_id),
    )
    row = await cur.fetchone()
    return {"chat": _summary(row), "lines": chat_lines(row[8])} if row else None
