"""What the runs of the routing test add up to, as Markdown."""

from __future__ import annotations

from collections import Counter
from collections.abc import Callable, Iterable, Sequence
from typing import Literal

from .cases import KINDS, NONE, Case
from .runner import Result

Outcome = Literal["right", "wrong", "nothing", "failed"]
OUTCOMES: dict[Outcome, str] = {
    "right": "Right",
    "wrong": "Wrong pick",
    "nothing": "Nothing picked",
    "failed": "Failed",
}


def outcome(case: Case, result: Result) -> Outcome:
    if result.pick is None:
        return "failed"
    if result.pick in case.expect:
        return "right"
    return "nothing" if result.pick == NONE else "wrong"


def report(model: str, cases: Sequence[Case], results: Iterable[Result]) -> str:
    """The totals, and each request with a pick that wasn't right, except held-out ones."""
    by_id = {case.id: case for case in cases}
    runs = [(by_id[r.case], r) for r in results]
    lines = [
        f"## {model}",
        "",
        f"| Requests | Runs | {' | '.join(OUTCOMES.values())} |",
        f"| --- |{' ---: |' * (len(OUTCOMES) + 1)}",
    ]

    def row(name: str, wanted: Callable[[Case], bool]) -> None:
        counts = Counter(outcome(case, result) for case, result in runs if wanted(case))
        total = counts.total()
        # A failed run says nothing about routing, so shares are of the others.
        judged = total - counts["failed"]
        cells = [
            str(counts[key])
            if key == "failed" or not judged
            else f"{counts[key]} ({counts[key] / judged:.0%})"
            for key in OUTCOMES
        ]
        if total:
            lines.append(f"| {name} | {total} | {' | '.join(cells)} |")

    row("All", lambda _: True)
    row("Held out", lambda c: c.held_out)
    for kind in KINDS:
        row(f"Kind: {kind}", lambda c, kind=kind: c.kind == kind)
    for lang in sorted({c.lang for c in cases}):
        row(f"Language: {lang}", lambda c, lang=lang: c.lang == lang)
    for origin in sorted({c.origin for c in cases}):
        row(f"Origin: {origin}", lambda c, origin=origin: c.origin == origin)

    missed = [_line(case, runs) for case in cases if not case.held_out and _off(case, runs)]
    if missed:
        lines += ["", "Not always right (held-out requests are left out on purpose):", "", *missed]
    errors = Counter(r.error for _, r in runs if r.error)
    if errors:
        lines += ["", "Why runs failed:", ""]
        lines += [f"- {n}x {error}" for error, n in errors.most_common(5)]
    return "\n".join(lines) + "\n"


def _off(case: Case, runs: Sequence[tuple[Case, Result]]) -> bool:
    return any(c is case and outcome(c, r) in ("wrong", "nothing") for c, r in runs)


def _line(case: Case, runs: Sequence[tuple[Case, Result]]) -> str:
    picks = Counter(r.pick or "failed" for c, r in runs if c is case)
    got = ", ".join(f"{pick} {n}x" for pick, n in picks.most_common())
    return f"- `{case.id}` wants {' or '.join(case.expect)}, got {got}: {case.text}"
