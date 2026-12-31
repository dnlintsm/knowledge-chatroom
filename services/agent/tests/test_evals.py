"""The routing test set (evals/): its requests, how a pick is judged, and the runner itself.

The runner is tested with a real Claude Code engine and a scripted model: that a run ends at
its first pick, and that nothing it asked for is done.
"""

from __future__ import annotations

import asyncio
import json
import os
from collections import Counter
from pathlib import Path
from typing import Any

import pytest
from test_sandbox import ScriptedModel, Step

from evals.__main__ import main
from evals.cases import ASK, CASES, KINDS, NONE, Case, check_cases, load_cases
from evals.report import outcome, report
from evals.runner import Result, pick_of, router, run_all
from evals.workspace import BROWSER, PLUGINS, REPO, TestApi, read_skills, running_servers

WEB = REPO / "apps/web/src/components/workspace"


def case(name: str, text: str = "Hi", *expect: str, **more: Any) -> Case:
    return Case(name, more.pop("kind", "clear"), "en", text, expect or (NONE,), "written", **more)


# ---- The requests -----------------------------------------------------------


def test_the_requests_can_all_be_met():
    skills = read_skills(PLUGINS)
    cases = load_cases([CASES])
    picks = [*(s["name"] for s in skills), "tools:papers", "tools:lab"]
    check_cases(cases, picks, TestApi(skills).files())
    # A skill Claude may not pick itself is no request's answer.
    manual = {s["name"] for s in skills if s["mode"] == "manual"}
    assert not manual & {pick for c in cases for pick in c.expect}


def test_every_skill_kind_and_language_is_covered_also_among_the_held_out():
    cases = load_cases([CASES])
    auto = {s["name"] for s in read_skills(PLUGINS) if s["mode"] == "auto"}
    clear = Counter(c.expect[0] for c in cases if c.kind == "clear")
    assert set(clear) == auto and set(clear.values()) == {5}
    held = [c for c in cases if c.held_out]
    assert {c.expect[0] for c in held if c.kind == "clear"} == auto
    for some in (cases, held):
        assert {c.kind for c in some} == set(KINDS)
        assert {c.lang for c in some} == {"en", "zh-TW"}
    assert 0.3 < len(held) / len(cases) < 0.36


@pytest.mark.parametrize(
    ("change", "said"),
    [
        ({"kind": "easy"}, "kind must be"),
        ({"expect": []}, "expect must be"),
        ({"origin": "guessed"}, "origin must be"),
        ({"text": ""}, "must be text"),
    ],
)
def test_a_bad_request_is_named(tmp_path: Path, change: dict[str, Any], said: str):
    good = {"id": "a", "kind": "clear", "lang": "en", "text": "Hi", "expect": ["none"]}
    file = tmp_path / "cases.json"
    file.write_text(json.dumps([{**good, "origin": "real", **change}]))
    with pytest.raises(ValueError, match=f"a: .*{said}"):
        load_cases([file])


def test_a_request_with_an_unknown_pick_or_file_is_refused():
    with pytest.raises(ValueError, match="x expects typo"):
        check_cases([case("x", "Hi", "typo")], ["tldr"], [])
    with pytest.raises(ValueError, match=r"x opens a\.md"):
        check_cases([case("x", open="a.md")], [], ["b.md"])
    with pytest.raises(ValueError, match="two requests have the id analysis-1"):
        load_cases([CASES, CASES])


def test_the_browsers_words_are_the_apps():
    """What browser.json copies from the web app is still what the app sends."""
    bridge = (WEB / "agent-bridge.tsx").read_text(encoding="utf-8")
    assert json.dumps(BROWSER["context"], ensure_ascii=False) in bridge
    card = (WEB / "question-card.tsx").read_text(encoding="utf-8")
    pieces = card[card.index("const DESCRIPTION") : card.index('].join(" ")')].splitlines()[1:]
    said = " ".join(json.loads(line.strip().rstrip(",")) for line in pieces if line.strip())
    assert BROWSER["askUser"]["description"] == said

    def described(schema: Any) -> list[str]:
        if not isinstance(schema, dict):
            return []
        own = schema.get("description")
        return [
            *([own] if isinstance(own, str) else []),
            *(
                text
                for key, part in schema.items()
                if key != "description"
                for text in described(part)
            ),
            # `description` is also the name of an option's field.
            *described(own),
        ]

    texts = described(BROWSER["askUser"]["parameters"])
    assert len(texts) == card.count(".describe(") == 6
    for text in texts:
        assert f".describe({json.dumps(text, ensure_ascii=False)})" in card


# ---- Judging a pick ---------------------------------------------------------


@pytest.mark.parametrize(
    ("tool", "tool_input", "pick"),
    [
        ("Skill", {"skill": "tldr"}, "tldr"),
        ("mcp__papers__search_papers", {}, "tools:papers"),
        ("mcp__ag_ui__askUser", {}, ASK),
        ("mcp__copilotkit__list_files", {}, None),
        ("mcp__copilotkit__read_file", {}, None),
        ("mcp__copilotkit__search_files", {}, None),
        ("Grep", {}, None),
        ("mcp__copilotkit__write_file", {}, NONE),
        ("mcp__copilotkit__create_experiment", {}, NONE),
        ("mcp__other__thing", {}, NONE),
    ],
)
def test_the_first_call_that_is_not_looking_around_is_the_pick(tool, tool_input, pick):
    assert pick_of(tool, tool_input, ["papers"]) == pick


def test_the_report_counts_each_way_to_be_wrong_and_keeps_held_out_requests_to_itself():
    cases = [
        case("a", "Clear one", "tldr"),
        case("b", "Secret one", "tldr", held_out=True),
        case("c", "Small talk", kind="no-skill"),
    ]
    results = [
        Result("a", "tldr"),
        Result("a", NONE),
        Result("a", "analysis"),
        Result("a", None, "API Error: 529"),
        Result("b", "analysis"),
        Result("c", NONE),
    ]
    judged = [outcome(cases[0], r) for r in results[:4]]
    assert judged == ["right", "nothing", "wrong", "failed"]
    said = report("some-model", cases, results)
    assert "| All | 6 | 2 (40%) | 2 (40%) | 1 (20%) | 1 |" in said
    assert "| Held out | 1 | 0 (0%) | 1 (100%) | 0 (0%) | 0 |" in said
    assert "| Kind: no-skill | 1 | 1 (100%) | 0 (0%) | 0 (0%) | 0 |" in said
    assert "- `a` wants tldr, got tldr 1x, none 1x, analysis 1x, failed 1x: Clear one" in said
    assert "Secret one" not in said and "Small talk" not in said
    assert "- 1x API Error: 529" in said


# ---- The runner, with a scripted model --------------------------------------

LIST: Step = ("mcp__copilotkit__list_files", {})
SKILL: Step = ("Skill", {"skill": "tldr"})
WRITE: Step = ("mcp__copilotkit__write_file", {"path": "a.md", "content": "x"})
SEARCH: Step = ("mcp__papers__search_papers", {"query": "etch"})
QUESTION = {
    "question": "Which?",
    "header": "Which",
    "options": [{"label": "A"}, {"label": "B"}],
    "multiSelect": False,
}
QUESTIONS: Step = ("mcp__ag_ui__askUser", {"questions": [QUESTION]})
# The request's text -> what the model asks for, turn by turn.
SCRIPTS: dict[str, list[Step]] = {
    "skill at once": [SKILL, WRITE],
    "look first": [LIST, SKILL],
    "start working": [WRITE, SKILL],
    "server": [SEARCH],
    "ask": [QUESTIONS],
    "just answer": [],
}


class RoutingModel(ScriptedModel):
    """Follows the script of the request it reads, whichever run it is from."""

    def next_step(self, request: dict[str, Any]) -> Step | None:
        offered = {tool.get("name") for tool in request.get("tools") or []}
        if "Skill" not in offered:
            return None
        said = json.dumps(request["messages"])
        script = next(steps for text, steps in SCRIPTS.items() if f"[{text}]" in said)
        turn = sum(m["role"] == "assistant" for m in request["messages"])
        return script[turn] if turn < len(script) else None


@pytest.fixture
def model(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    for name in list(os.environ):
        if name.startswith(("ANTHROPIC_", "CLAUDE")) or name.lower().endswith("_proxy"):
            monkeypatch.delenv(name)
    scripted = RoutingModel()
    monkeypatch.setenv("HOME", str(tmp_path))
    monkeypatch.setenv("ANTHROPIC_API_KEY", "sk-test")
    monkeypatch.setenv("ANTHROPIC_BASE_URL", scripted.url)
    monkeypatch.setenv("CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC", "1")
    yield scripted
    scripted.close()


def test_a_run_ends_at_its_first_pick(model: RoutingModel):
    asked: list[str] = []

    class Api(TestApi):
        def handle(self, request):
            asked.append(f"{request.method} {request.url.path}")
            return super().handle(request)

    cases = [case(text, f"[{text}]") for text in SCRIPTS]

    async def go(urls: dict[str, str]) -> list[Result]:
        api = Api(read_skills(PLUGINS), urls)
        async with router("claude-sonnet-5", api, os.environ, 60) as agent:
            return await run_all(agent, cases, repeat=1, jobs=3)

    with running_servers() as urls:
        results = {r.case: r for r in asyncio.run(go(urls))}

    assert {name: (r.pick, r.error) for name, r in results.items()} == {
        "skill at once": ("tldr", None),
        "look first": ("tldr", None),
        "start working": (NONE, None),
        "server": ("tools:papers", None),
        "ask": (ASK, None),
        "just answer": (NONE, None),
    }
    assert results["look first"].looked == ["mcp__copilotkit__list_files"]
    # Nothing was written, and no run went on past its pick.
    assert not [a for a in asked if not a.startswith("GET ") and a != "POST /skills/used"]
    chat = [json.loads(r) for r in model.requests]
    chat = [r for r in chat if any(t.get("name") == "Skill" for t in r.get("tools") or [])]
    turns = Counter(next(t for t in SCRIPTS if f"[{t}]" in json.dumps(r["messages"])) for r in chat)
    assert turns == {**dict.fromkeys(SCRIPTS, 1), "look first": 2}

    # Claude is offered what a chat has: the skills with their descriptions, and the servers' tools.
    offered = {tool["name"] for tool in chat[0]["tools"]}
    assert {
        "mcp__papers__search_papers",
        "mcp__lab__compare_runs",
        "mcp__ag_ui__askUser",
    } <= offered
    sent = json.dumps(chat[0])
    assert "Summarize the open file" in sent and "Check a written report for errors" in sent
    assert "Turn a workflow from this conversation" not in sent


def test_the_command_reports_and_keeps_every_run(model, tmp_path: Path, capsys):
    mine = [
        {
            "id": f"mine-{text}",
            "kind": "clear",
            "lang": "en",
            "text": f"[{text}]",
            "expect": ["tldr"],
            "origin": "real",
        }
        for text in ("skill at once", "just answer")
    ]
    (tmp_path / "mine.json").write_text(json.dumps(mine))
    out = tmp_path / "runs.json"
    args = ["--cases", str(tmp_path / "mine.json"), "--only", "mine-", "--repeat", "2"]
    assert main([*args, "--model", "claude-sonnet-5", "--out", str(out)]) == 0
    said = capsys.readouterr().out
    assert "| Origin: real | 4 | 2 (50%) | 0 (0%) | 2 (50%) | 0 |" in said
    kept = json.loads(out.read_text())["models"]
    assert [r["pick"] for r in kept[0]["runs"]] == ["tldr", "tldr", NONE, NONE]


def test_a_model_that_does_not_answer_is_not_a_result(model, tmp_path: Path, monkeypatch, capsys):
    monkeypatch.setattr(model, "answer", lambda _request: b"not an answer")
    monkeypatch.setenv("CLAUDE_CODE_MAX_RETRIES", "0")
    out = tmp_path / "runs.json"
    assert main(["--only", "tldr-1", "--timeout", "20", "--out", str(out)]) == 1
    assert "didn't answer the first request" in capsys.readouterr().err
    assert not out.exists()
