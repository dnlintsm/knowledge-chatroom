"""Runs the routing test set against a real model. See README.md.

uv run python -m evals --model my-model
"""

from __future__ import annotations

import argparse
import asyncio
import json
import os
import sys
from collections.abc import Sequence
from dataclasses import asdict
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

from agent.model import normalize_model, resolve_model
from agent.relay import reach_loopback

from .cases import CASES, Case, check_cases, load_cases, tools_of
from .report import report
from .runner import Result, router, run_all
from .workspace import PLUGINS, SERVERS, TestApi, read_skills, running_servers


def _parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="python -m evals",
        description="Which skill or tool does the chat agent pick for a request?",
    )
    add = parser.add_argument
    add("--model", action="append", help="a model to test; repeat for more (default CLAUDE_MODEL)")
    add("--repeat", type=int, default=3, help="runs of each request (default 3)")
    add("--jobs", type=int, default=4, help="runs at the same time (default 4)")
    add("--timeout", type=float, default=300, help="seconds before a run counts as failed")
    add("--only", action="append", default=[], help="only requests whose id starts with this")
    add("--plugins", action="append", type=Path, default=[], help="a folder with more plugins")
    add("--cases", action="append", type=Path, default=[], help="a file with more requests")
    add("--out", type=Path, help="write every run to this JSON file")
    return parser


async def run_model(
    model: str, cases: Sequence[Case], api: TestApi, options: argparse.Namespace
) -> list[Result]:
    """The runs of `cases` on `model`. OSError when the first request already fails."""
    async with router(model, api, os.environ, options.timeout) as agent:
        # Once alone first: a wrong model name or address would fail every run the same way.
        first = await agent.ask(cases[0], "routing-0")
        if first.pick is None:
            raise OSError(f"{model} didn't answer the first request: {first.error}")
        total = len(cases) * options.repeat
        ended = 0

        def done(_: Result) -> None:
            nonlocal ended
            ended += 1
            print(f"\r{model}: {ended}/{total} runs", end="", file=sys.stderr, flush=True)

        results = await run_all(agent, cases, options.repeat, options.jobs, done)
        print(file=sys.stderr)
        return results


def main(argv: Sequence[str] | None = None) -> int:
    parser = _parser()
    options = parser.parse_args(argv)
    if options.repeat < 1 or options.jobs < 1:
        parser.error("--repeat and --jobs must be at least 1")
    models = [normalize_model(m) for m in options.model or [resolve_model()]]
    try:
        skills = read_skills([*PLUGINS, *options.plugins])
        everything = load_cases([CASES, *options.cases])
        servers = [tools_of(server.name) for server in SERVERS]
        check_cases(everything, [*(s["name"] for s in skills), *servers], TestApi(skills).files())
    except (OSError, ValueError) as err:
        parser.error(str(err))
    cases = [c for c in everything if not options.only or c.id.startswith(tuple(options.only))]
    if not cases:
        parser.error("no request has such an id")

    # Claude Code reaches the MCP servers here directly, also behind a proxy.
    os.environ.update(reach_loopback(os.environ))
    saved: list[dict[str, Any]] = []
    try:
        with running_servers() as urls:
            for model in models:
                results = asyncio.run(run_model(model, cases, TestApi(skills, urls), options))
                print(report(model, cases, results), flush=True)
                saved.append({"model": model, "runs": [asdict(r) for r in results]})
    except OSError as err:
        print(f"[routing] {err}", file=sys.stderr)
        return 1
    finally:
        # Also what an earlier model gave, when a later one doesn't answer.
        if options.out and saved:
            when = datetime.now(UTC).isoformat(timespec="seconds")
            body = {"at": when, "repeat": options.repeat, "models": saved}
            options.out.write_text(json.dumps(body, ensure_ascii=False, indent=2) + "\n")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
