"""Cutting a text file into pages Claude can read one at a time.

A tool result has to stay well under what the agent takes from one MCP tool
(about 15k tokens, services/agent/agent/text.py), so a long file comes back a
page of lines at a time, with where the next page starts.
"""

from __future__ import annotations

# Most lines and characters one page holds: whichever is reached first ends it.
MAX_LINES = 400
MAX_CHARS = 40_000


class LineTooLong(ValueError):
    """A line no page can hold; the message is meant for Claude."""


def page(text: str, offset: int, limit: int) -> tuple[list[str], int | None, int]:
    """Lines `offset` onward, at most `limit` and MAX_CHARS; the next page's offset (None at
    the end) and the file's line count.

    Only "\\n" ends a line, so the lines of every page joined with "\\n" are exactly the
    file: a "\\r" stays on its line, and a file that ends in "\\n" has an empty last line. A
    line longer than MAX_CHARS raises LineTooLong, since a cut one would look whole and be
    lost when the file is written back.
    """
    lines = text.split("\n")
    taken: list[str] = []
    size = 0
    for number, line in enumerate(lines[offset : offset + min(limit, MAX_LINES)], offset):
        if size + len(line) > MAX_CHARS:
            if taken:
                break
            raise LineTooLong(
                f"Line {number} has {len(line)} characters, too long to read here (at most "
                f"{MAX_CHARS}). Don't replace this file: the rest of the line would be lost."
            )
        taken.append(line)
        size += len(line)
    end = offset + len(taken)
    return taken, (end if end < len(lines) else None), len(lines)
