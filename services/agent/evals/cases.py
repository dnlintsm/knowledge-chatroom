"""The requests of the routing test set (cases.json) and what each should lead to."""

from __future__ import annotations

import json
from collections.abc import Iterable
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Literal, get_args

HERE = Path(__file__).parent
CASES = HERE / "cases.json"

Kind = Literal["clear", "near-miss", "no-skill", "ambiguous"]
KINDS: tuple[Kind, ...] = get_args(Kind)
ORIGINS = ("written", "real")

# What a run can lead to besides a skill's name.
NONE = "none"  # it answered or started work without a skill
ASK = "ask"  # it asked the user with the question card


def tools_of(server: str) -> str:
    """The pick for a call to an MCP server's own tools, without a skill first."""
    return f"tools:{server}"


@dataclass(frozen=True)
class Case:
    id: str
    kind: Kind
    lang: str
    text: str
    # Any of these is right.
    expect: tuple[str, ...]
    origin: str
    # The file open beside the chat, a path in the test workspace.
    open: str | None = None
    # Not looked at while descriptions are rewritten: only its totals are reported.
    held_out: bool = False


def _case(raw: Any) -> Case:
    if not isinstance(raw, dict):
        raise ValueError("each request must be an object")
    name = raw.get("id")
    texts = [name, raw.get("lang"), raw.get("text")]
    if not all(isinstance(t, str) and t.strip() for t in texts):
        raise ValueError(f"{name}: id, lang and text must be text")
    expect = raw.get("expect")
    if not isinstance(expect, list) or not expect or not all(isinstance(e, str) for e in expect):
        raise ValueError(f"{name}: expect must be a list of picks")
    if raw.get("kind") not in KINDS:
        raise ValueError(f"{name}: kind must be one of {', '.join(KINDS)}")
    if raw.get("origin") not in ORIGINS:
        raise ValueError(f"{name}: origin must be one of {', '.join(ORIGINS)}")
    return Case(
        id=raw["id"],
        kind=raw["kind"],
        lang=raw["lang"],
        text=raw["text"],
        expect=tuple(expect),
        origin=raw["origin"],
        open=raw.get("open"),
        held_out=raw.get("heldOut") is True,
    )


def load_cases(paths: Iterable[Path]) -> list[Case]:
    """The requests in these files, in order. ValueError for a bad or repeated one."""
    cases = [_case(raw) for path in paths for raw in json.loads(path.read_text(encoding="utf-8"))]
    seen: set[str] = set()
    for case in cases:
        if case.id in seen:
            raise ValueError(f"two requests have the id {case.id}")
        seen.add(case.id)
    return cases


def check_cases(cases: Iterable[Case], picks: Iterable[str], files: Iterable[str]) -> None:
    """ValueError when a request expects a pick no run can make, or opens a file that isn't there."""
    known, there = {*picks, NONE, ASK}, set(files)
    for case in cases:
        if unknown := [e for e in case.expect if e not in known]:
            raise ValueError(f"{case.id} expects {', '.join(unknown)}, which the runs don't have")
        if case.open and case.open not in there:
            raise ValueError(f"{case.id} opens {case.open}, which isn't in the test workspace")
