"""The run's id on what is logged while it is under way (run_log.py)."""

from __future__ import annotations

import io
import logging

import httpx
import pytest
from fastapi.testclient import TestClient
from test_app import LOCAL, events, no_skills, run_input, types

from agent import run_log
from agent.app import create_app, make_adapter


@pytest.fixture
def lines():
    """What the process would print, as run_log.configure sets it up."""
    out = io.StringIO()
    handler = logging.StreamHandler(out)
    handler.addFilter(run_log.RunFilter())
    handler.setFormatter(logging.Formatter(run_log.FORMAT))
    root = logging.getLogger()
    root.addHandler(handler)
    yield lambda: out.getvalue().splitlines()
    root.removeHandler(handler)


@pytest.fixture
def client(claude):
    adapter = make_adapter({}, transport=httpx.MockTransport(no_skills))
    with TestClient(create_app(env={"AUTH_MODE": "local"}, adapter=adapter)) as c:
        yield c


def test_a_failed_runs_lines_start_with_its_id(client, claude, lines):
    claude.script(claude.start_failure("No engine for: my secret plan"))
    first = run_input("my secret plan", user=LOCAL)
    assert types(events(client.post("/agent/report", json=first)))[-1] == "RUN_ERROR"
    claude.script(claude.api_error(529))
    second = run_input(user=LOCAL, thread="t2")
    assert types(events(client.post("/agent/report", json=second)))[-1] == "RUN_ERROR"

    errors = [line for line in lines() if line.startswith("ERROR")]
    of_first = [line for line in errors if f"[run {first['runId']}] " in line]
    of_second = [line for line in errors if f"[run {second['runId']}] " in line]
    # Every one is about one of the two, the library's own among them.
    assert sorted(of_first + of_second) == sorted(errors)
    assert any(line.startswith("ERROR:ag_ui_claude_sdk") for line in of_first)
    # This server's line has no message, which can quote what was asked.
    assert f"ERROR:agent:[run {first['runId']}] the run ended with an error (no code)" in of_first
    assert f"ERROR:agent:[run {second['runId']}] the run ended with an error (529)" in of_second
    # Outside a run there is none.
    logging.getLogger("agent").error("something else")
    assert lines()[-1] == "ERROR:agent:something else"


def test_a_run_that_is_refused_says_which(client, lines):
    refused = run_input(user=None)
    assert types(events(client.post("/agent/report", json=refused))) == ["RUN_ERROR"]
    assert any(f"[run {refused['runId']}] the run was refused" in line for line in lines())


def test_what_isnt_an_id_is_not_put_on_a_line(client, claude, lines):
    claude.script(claude.api_error(529))
    client.post("/agent/report", json={**run_input(user=LOCAL), "runId": "a sentence, not an id"})
    assert "ERROR:agent:[run UNSPECIFIED] the run ended with an error (529)" in lines()
    assert not any("[run a sentence" in line for line in lines())
