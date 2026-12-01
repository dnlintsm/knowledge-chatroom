"""Repair workspace notes copied into older AG-UI transcripts after an upgrade."""

from __future__ import annotations

import argparse
import asyncio
import json
import os
import re
import sys
from dataclasses import dataclass
from typing import Any

from psycopg import AsyncConnection

from .chats import _to_json

_OPEN = "<workspace>\n"
_CLOSE = "\n</workspace>"
_LOCAL = "Files live only in the user's browser: use the browser's workspace file tools."
_STATE = "Shared state (current):\n"
_SEPARATOR = "\n\n"
_DECODER = json.JSONDecoder()
_SLASH = re.compile(r"^/([^\s/]+)")


def _context_parts(context: list) -> list[str] | None:
    # Reproduce the old agent's context formatting. The context values in the
    # event are strings, so jsonb has not reordered the keys inside them.
    parts = []
    for item in context:
        if not isinstance(item, dict):
            return None
        description, value = item.get("description"), item.get("value")
        if not isinstance(description, str) or not isinstance(value, str):
            return None
        try:
            value = json.dumps(json.loads(value), ensure_ascii=False)
        except ValueError:
            pass
        except RecursionError:
            return None
        parts.append(f"{description}\n{value}")
    return parts


def _note_end(text: str, start: int, prefix: str, state: Any) -> int | None:
    """Match the note at start, checking the state even if jsonb reordered its keys."""
    if not text.startswith(prefix, start):
        return None
    end = start + len(prefix)
    if state:
        try:
            found, end_of_state = _DECODER.raw_decode(text, end)
            if found != state or json.dumps(found, ensure_ascii=False) != text[end:end_of_state]:
                return None
        except ValueError, RecursionError:
            return None
        end = end_of_state
    return end + len(_CLOSE) if text.startswith(_CLOSE, end) else None


def _strip_note(
    content: Any, parts: list[str], state: Any, *, after: bool
) -> tuple[Any, str] | None:
    # The old adapter clears forwardedProps before emitting the event. Consider
    # its exact browser-only note as well as the regular workspace note.
    for paragraphs in (parts, [*parts, _LOCAL]):
        if not paragraphs and not state:
            continue
        prefix = _OPEN + _SEPARATOR.join([*paragraphs, _STATE] if state else paragraphs)
        if isinstance(content, str):
            if not after:
                end = _note_end(content, 0, prefix, state)
                if end is not None and content.startswith(_SEPARATOR, end):
                    return content[end + len(_SEPARATOR) :], content[:end]
                continue
            boundary = content.rfind(_SEPARATOR + prefix)
            while boundary >= 0:
                start = boundary + len(_SEPARATOR)
                if _note_end(content, start, prefix, state) == len(content):
                    return content[:boundary], content[start:]
                boundary = content.rfind(_SEPARATOR + prefix, 0, start)
        elif isinstance(content, list) and content:
            part = content[-1 if after else 0]
            if (
                isinstance(part, dict)
                and part.keys() == {"type", "text"}
                and part["type"] == "text"
            ):
                text = part["text"]
                if isinstance(text, str) and _note_end(text, 0, prefix, state) == len(text):
                    return (content[:-1] if after else content[1:]), text
    return None


def _legacy_input(event: dict, chat_id: str, run_id: str) -> dict | None:
    """The native adapter's echoed input, as opposed to a runner-supplied input."""
    if (
        event.get("type") != "RUN_STARTED"
        or event.get("protocolVersion") != "1.0"
        or event.get("threadId") != chat_id
        or event.get("runId") != run_id
    ):
        return None
    data = event.get("input")
    if (
        isinstance(data, dict)
        and data.get("threadId") == chat_id
        and data.get("runId") == run_id
        and data.get("forwardedProps") == {}
        and data.get("parentRunId") == event.get("parentRunId")
        and isinstance(data.get("context"), list)
        and isinstance(data.get("tools"), list)
        and isinstance(data.get("messages"), list)
    ):
        return data
    return None


def _message_key(message: dict) -> tuple[str, str, str | None] | None:
    role, id_ = message.get("role"), message.get("id")
    tool = message.get("toolCallId")
    if not isinstance(id_, str):
        return None
    if role == "user":
        return (role, id_, None)
    if role == "tool" and isinstance(tool, str):
        return (role, id_, tool)
    return None


def _slash_skill(events: list) -> str | None:
    for event in events:
        if (
            isinstance(event, dict)
            and event.get("type") == "CUSTOM"
            and event.get("name") == "skill_used"
        ):
            value = event.get("value")
            if (
                isinstance(value, dict)
                and value.get("trigger") == "slash"
                and isinstance(value.get("skill"), str)
            ):
                return value["skill"]
    return None


def _is_slash_command(content: Any, skill: str) -> bool:
    if isinstance(content, list):
        content = next(
            (p.get("text") for p in content if isinstance(p, dict) and p.get("type") == "text"),
            None,
        )
    match = _SLASH.match(content) if isinstance(content, str) else None
    return match is not None and match[1] == skill


def _replace_tool_echo(echo: Any, before: Any, content: Any) -> Any:
    if echo == before:
        return content
    if isinstance(before, str) and echo == [{"type": "text", "text": before}]:
        return [{"type": "text", "text": content}]
    return echo


class _Transcript:
    def __init__(self) -> None:
        self.content: dict[tuple[str, str, str | None], list[tuple[Any, Any]]] = {}
        self.last_note: str | None = None

    def _record(self, data: dict, parts: list[str], slash: str | None) -> None:
        messages = data["messages"]
        if not messages or not isinstance(messages[-1], dict):
            return
        last = messages[-1]
        key = _message_key(last)
        if key is None:
            return
        if (
            key[0] == "tool"
            and len(messages) > 1
            and isinstance(messages[-2], dict)
            and messages[-2].get("role") == "tool"
        ):
            return
        content = last.get("content")
        found = _strip_note(
            content, parts, data.get("state"), after=key[0] == "tool" or slash is not None
        )
        if found is None:
            return
        original, note = found
        if key[0] == "user" and slash is not None and not _is_slash_command(original, slash):
            return
        # In one session the adapter adds a note only when it changes. A later
        # message with this same text may have been typed by the user.
        if note != self.last_note:
            self.content.setdefault(key, []).append((content, self._replace(key, original)))
            self.last_note = note

    def _replace(self, key: tuple[str, str, str | None] | None, content: Any) -> Any:
        if key is not None:
            for echoed, original in self.content.get(key, ()):
                if content == echoed:
                    return original
        return content

    def messages(self, value: Any) -> Any:
        if not isinstance(value, list):
            return value
        repaired = value.copy()
        for index, message in enumerate(value):
            if isinstance(message, dict) and "content" in message:
                content = self._replace(_message_key(message), message["content"])
                if content is not message["content"]:
                    repaired[index] = {**message, "content": content}
        return repaired

    def _tool_result(self, event: dict) -> dict:
        key = _message_key({**event, "id": event.get("messageId")})
        if "content" not in event or key is None:
            return event
        content = self._replace(key, event["content"])
        if content is event["content"]:
            return event
        repaired = {**event, "content": content}
        raw = event.get("rawEvent")
        if isinstance(raw, dict):
            before = event["content"]
            clean = raw.copy()
            if "content" in raw:
                clean["content"] = _replace_tool_echo(raw["content"], before, content)
            if "tool_use_result" in raw:
                result = raw["tool_use_result"]
                if isinstance(result, dict) and "content" in result:
                    clean["tool_use_result"] = {
                        **result,
                        "content": _replace_tool_echo(result["content"], before, content),
                    }
                else:
                    clean["tool_use_result"] = _replace_tool_echo(result, before, content)
            repaired["rawEvent"] = clean
        return repaired

    def run(self, chat_id: str, run_id: str, value: Any) -> Any:
        if not isinstance(value, list):
            return value
        repaired = value.copy()
        for index, event in enumerate(value):
            if not isinstance(event, dict):
                continue
            data = _legacy_input(event, chat_id, run_id)
            parts = _context_parts(data["context"]) if data is not None else None
            if data is not None and parts is not None:
                self._record(data, parts, _slash_skill(value))
                clean = {key: item for key, item in data.items() if key != "context"}
                clean["messages"] = self.messages(data["messages"])
                repaired[index] = {**event, "input": clean}
            elif event.get("type") == "RUN_STARTED" and isinstance(event.get("input"), dict):
                data = event["input"]
                if "messages" in data:
                    repaired[index] = {
                        **event,
                        "input": {**data, "messages": self.messages(data["messages"])},
                    }
            elif event.get("type") == "MESSAGES_SNAPSHOT" and "messages" in event:
                repaired[index] = {**event, "messages": self.messages(event["messages"])}
            elif event.get("type") == "TOOL_CALL_RESULT":
                repaired[index] = self._tool_result(event)
        return repaired


@dataclass
class RepairResult:
    chats_scanned: int = 0
    chats_changed: int = 0
    runs_changed: int = 0
    last_id: str | None = None
    found_referenced_snapshots: bool = False


async def _repair_chat(conn: AsyncConnection, chat_id: str, *, apply: bool) -> int | None:
    async with conn.transaction():
        if apply:
            # append_run takes the same row lock before writing the run or messages.
            current = await conn.execute(
                "SELECT messages FROM chats WHERE id = %s FOR UPDATE", (chat_id,)
            )
        else:
            await conn.execute("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY")
            current = await conn.execute("SELECT messages FROM chats WHERE id = %s", (chat_id,))
        row = await current.fetchone()
        if row is None:
            return None
        transcript = _Transcript()
        changed = 0
        async with conn.cursor(name="repair_chat_runs") as cursor:
            # Fetch one stored run at a time, even if a chat has a long history.
            cursor.itersize = 1
            await cursor.execute(
                "SELECT seq, run_id, events FROM chat_runs WHERE chat_id = %s ORDER BY seq",
                (chat_id,),
            )
            async for seq, run_id, events in cursor:
                repaired = transcript.run(chat_id, run_id, events)
                if repaired != events:
                    changed += 1
                    if apply:
                        await conn.execute(
                            "UPDATE chat_runs SET events = %s WHERE chat_id = %s AND seq = %s",
                            (_to_json(repaired), chat_id, seq),
                        )
        messages = transcript.messages(row[0])
        if apply and messages != row[0]:
            await conn.execute(
                "UPDATE chats SET messages = %s WHERE id = %s", (_to_json(messages), chat_id)
            )
        return changed if changed or messages != row[0] else None


async def repair(
    database_url: str, *, apply: bool, after: str | None = None, limit: int | None = None
) -> RepairResult:
    result = RepairResult(last_id=after)
    async with await AsyncConnection.connect(database_url, autocommit=True) as conn:
        # Reject a database role that would silently see only some of these rows.
        await conn.execute("SET row_security = off")
        column = await conn.execute(
            """SELECT 1 FROM pg_attribute
               WHERE attrelid = 'chat_runs'::regclass
                 AND attname = 'snapshot_refs' AND NOT attisdropped"""
        )
        supports_snapshot_refs = await column.fetchone() is not None
        while limit is None or result.chats_scanned < limit:
            batch = 100 if limit is None else min(100, limit - result.chats_scanned)
            if result.last_id is None:
                ids = await conn.execute("SELECT id FROM chats ORDER BY id LIMIT %s", (batch,))
            else:
                ids = await conn.execute(
                    "SELECT id FROM chats WHERE id > %s ORDER BY id LIMIT %s",
                    (result.last_id, batch),
                )
            rows = await ids.fetchall()
            if not rows:
                break
            if supports_snapshot_refs and not result.found_referenced_snapshots:
                referenced = await conn.execute(
                    """SELECT 1 FROM chat_runs
                       WHERE chat_id = ANY(%s) AND snapshot_refs IS NOT NULL LIMIT 1""",
                    ([chat_id for (chat_id,) in rows],),
                )
                result.found_referenced_snapshots = await referenced.fetchone() is not None
            for (chat_id,) in rows:
                changed = await _repair_chat(conn, chat_id, apply=apply)
                result.last_id = chat_id
                result.chats_scanned += 1
                if changed is not None:
                    result.chats_changed += 1
                    result.runs_changed += changed
    return result


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--apply", action="store_true", help="Write the repairs. By default, only count them."
    )
    parser.add_argument("--after", metavar="CHAT_ID", help="Resume after the last scanned chat ID.")
    parser.add_argument("--limit", type=int, metavar="COUNT", help="Scan at most this many chats.")
    args = parser.parse_args()
    if args.limit is not None and args.limit < 1:
        parser.error("--limit must be positive")
    database_url = os.environ.get("DATABASE_URL", "").strip()
    if not database_url:
        parser.error("DATABASE_URL is not set")
    result = asyncio.run(repair(database_url, apply=args.apply, after=args.after, limit=args.limit))
    print(
        f"{'Repaired' if args.apply else 'Dry run'}: {result.chats_changed} chat(s), {result.runs_changed} run(s), {result.chats_scanned} chat(s) scanned."
    )
    if result.found_referenced_snapshots:
        print(
            "Warning: Some scanned runs reference separately stored snapshot messages. "
            "Those snapshot messages were outside the scope of this repair.",
            file=sys.stderr,
        )
    if args.limit is not None and result.last_id is not None:
        print(f"Last scanned chat ID: {json.dumps(result.last_id)}")


if __name__ == "__main__":
    main()
