"""Cutting a text file into pages Claude can read one at a time.

A tool result has to stay well under what the agent takes from one MCP tool
(about 15k tokens, services/agent/agent/text.py), so a long file comes back a
page of lines at a time, with where the next page starts.
"""

from __future__ import annotations

# Most lines and characters one page holds: whichever is reached first ends it.
MAX_LINES = 400
MAX_CHARS = 40_000


def page(text: str, offset: int, limit: int) -> tuple[list[str], int | None, int]:
    """Lines `offset` onward, at most `limit` and MAX_CHARS; the next page's offset (None at
    the end) and the file's line count. A line longer than MAX_CHARS is cut, so a page always
    moves on."""
    lines = text.splitlines()
    taken: list[str] = []
    size = 0
    for line in lines[offset : offset + min(limit, MAX_LINES)]:
        if taken and size + len(line) > MAX_CHARS:
            break
        taken.append(line[:MAX_CHARS])
        size += len(taken[-1])
    end = offset + len(taken)
    return taken, (end if end < len(lines) else None), len(lines)
