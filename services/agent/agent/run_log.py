"""Which run a log line is about.

The web server logs one line for each run, with its id, and a report someone
sends about a failed reply carries that id too (docs/operate/reports.md). What is
logged while a run is under way starts with the same id here, the library's
lines included, so one search finds them all. (Its adapter prints its own once
more, on a handler of its own, without the id.)
"""

from __future__ import annotations

import logging
import re
from contextvars import ContextVar

# The browser chooses a run's id, so it is logged only when it looks like one
# (runLabel in the web app's chat-runner.ts).
_LABEL = re.compile(r"[A-Za-z0-9][A-Za-z0-9._:/@-]{0,99}")

# Tasks a run starts get their own copy, so runs under way together don't mix.
_run: ContextVar[str | None] = ContextVar("run", default=None)

FORMAT = "%(levelname)s:%(name)s:%(run)s%(message)s"


def label(value: str | None) -> str:
    """`value` as a log line may show it."""
    return value if value and _LABEL.fullmatch(value) else "UNSPECIFIED"


def enter(run_id: str | None) -> None:
    """From here on, what this task and the ones it starts log is about this run."""
    _run.set(label(run_id))


class RunFilter(logging.Filter):
    """Gives each record its `run`, for FORMAT: "[run <id>] ", or nothing outside a run."""

    def filter(self, record: logging.LogRecord) -> bool:
        run = _run.get()
        record.run = f"[run {run}] " if run else ""
        return True


def configure(level: str) -> None:
    """Logging for the whole process, as logging.basicConfig does it, with the run's id."""
    # On the handler, as a logger's own filters don't see its children's records.
    handler = logging.StreamHandler()
    handler.addFilter(RunFilter())
    logging.basicConfig(level=level, format=FORMAT, handlers=[handler])
