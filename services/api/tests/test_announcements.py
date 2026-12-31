"""Announcements (announcements.py): what the platform admins tell everyone.

Needs TEST_DATABASE_URL; the change stream and pipelines need S3_ENDPOINT too,
as test_files.py.
"""

from __future__ import annotations

import asyncio
from contextlib import asynccontextmanager
from datetime import UTC, datetime, timedelta

import anyio
import httpx
import psycopg
import pytest
from support import ALICE, BOB, SECRET, URL, WS_HEADER, Client, join, storage_token, user
from test_files import S3_ENDPOINT, events, s3, served
from test_pipelines import key

pytestmark = [
    pytest.mark.skipif(not URL, reason="needs TEST_DATABASE_URL"),
    pytest.mark.anyio,
]
needs_s3 = pytest.mark.skipif(not S3_ENDPOINT, reason="needs S3_ENDPOINT")

ADMIN = user("kc|admin", "Admin")
CAROL = user("kc|carol", "Carol")
SOON = timedelta(hours=1)


def at(delta: timedelta) -> str:
    return (datetime.now(UTC) + delta).isoformat()


def info(text: str = "Tour on Friday", **more) -> dict:
    return {"kind": "info", "text": text, "showUntil": at(timedelta(days=7)), **more}


def maintenance(text: str = "Down for an upgrade", **more) -> dict:
    return {
        "kind": "maintenance",
        "text": text,
        "startsAt": at(SOON),
        "endsAt": at(2 * SOON),
        "showUntil": at(2 * SOON),
        **more,
    }


@pytest.fixture
async def api(database):
    async with Client(database, SECRET, platform_admins="kc|admin") as (client, _app):
        await join(client, ALICE, BOB)
        yield client


async def publish(api, body: dict | None = None) -> dict:
    made = await api.post("/platform/announcements", headers=ADMIN, json=body or info())
    assert made.status_code == 201, made.text
    return made.json()["announcement"]


async def edit(api, shown: dict, headers=ADMIN, **changes) -> httpx.Response:
    fields = ("revision", "kind", "text", "link", "startsAt", "endsAt", "showUntil")
    return await api.patch(
        f"/platform/announcements/{shown['id']}",
        headers=headers,
        json={**{f: shown[f] for f in fields}, **changes},
    )


async def current(api, who=BOB) -> list[dict]:
    found = await api.get("/announcements", headers=who)
    assert found.status_code == 200, found.text
    return found.json()["announcements"]


async def close(api, shown: dict, seen: int, who=BOB) -> httpx.Response:
    return await api.post(
        f"/announcements/{shown['id']}/dismiss", headers=who, json={"round": seen}
    )


async def closed(api, who=BOB) -> list[bool]:
    return [a["closed"] for a in await current(api, who)]


async def test_everyone_signed_in_reads_the_current_ones_without_who_wrote_them(api):
    first = await publish(api)
    second = await publish(api, info("Newer", link="https://example.com/tour?day=5#map"))
    down = await publish(api, maintenance())
    await publish(api, info("Newest"))
    # Carol is in no workspace.
    listed = await current(api, CAROL)
    # Maintenance first, then the newest.
    assert [a["text"] for a in listed] == [down["text"], "Newest", "Newer", first["text"]]
    assert set(listed[0]) == {
        "id",
        "round",
        "kind",
        "text",
        "link",
        "startsAt",
        "endsAt",
        "showUntil",
        "closed",
    }
    assert listed[2]["link"] == second["link"] == "https://example.com/tour?day=5#map"
    assert (await api.get("/announcements")).status_code == 401
    managed = (await api.get("/platform/announcements", headers=ADMIN)).json()["announcements"]
    assert managed[0]["createdBy"]["name"] == "Admin" and managed[0]["revision"] == 1


async def test_only_platform_admins_write_them_and_claude_never_reads_them(api):
    shown = await publish(api)
    path = f"/platform/announcements/{shown['id']}"
    end = {"revision": 1, "end": True}
    for who in (BOB, ALICE, storage_token("kc|admin")):
        assert (await api.get("/platform/announcements", headers=who)).status_code == 403
        made = await api.post("/platform/announcements", headers=who, json=info())
        assert made.status_code == 403
        assert (await api.patch(path, headers=who, json=end)).status_code == 403
    token = storage_token("kc|bob")
    assert (await api.get("/announcements", headers=token)).status_code == 403
    assert (await close(api, shown, 1, token)).status_code == 403
    assert await closed(api) == [False]
    assert (await api.delete(path, headers=ADMIN)).status_code == 405


@needs_s3
async def test_a_pipelines_key_reaches_none(database):
    async with Client(database, SECRET, s3=s3(), pipelines=True, platform_admins="kc|admin") as (
        api,
        _app,
    ):
        await join(api, ALICE, BOB)
        await publish(api)
        made = await api.post(
            "/pipelines",
            headers=ALICE,
            json={"name": "Nightly", "places": None, "operations": ["read"]},
        )
        assert made.status_code == 201, made.text
        pipeline = key(made.json()["key"]["secret"])
        assert (await api.get("/announcements", headers=pipeline)).status_code == 401
        assert (await api.get("/platform/announcements", headers=pipeline)).status_code == 401


async def test_what_cannot_be_published(api):
    for body in (
        {},
        info(""),
        info("  \n "),
        info("x" * 301),
        info("a\x00b"),
        info("a\x1b[31mb"),
        info(kind="urgent"),
        info(showUntil=None),
        info(showUntil=at(-SOON)),
        info(showUntil="2999-01-01T10:00:00"),
        info(showUntil="soon"),
        info(startsAt=at(SOON), endsAt=at(2 * SOON)),
        info(link="javascript:alert(1)"),
        info(link="http://example.com"),
        info(link="https://"),
        info(link="//example.com"),
        info(link="https://example.com@evil.example"),
        info(link="https://exam ple.com"),
        info(link="https:\\\\example.com"),
        info(link="https://example.com/" + "x" * 2000),
        info(link=1),
        maintenance(startsAt=None),
        maintenance(endsAt=None),
        maintenance(endsAt=at(SOON / 2)),
    ):
        refused = await api.post("/platform/announcements", headers=ADMIN, json=body)
        assert refused.status_code == 400 and refused.json()["error"], body
    # Half a surrogate pair can only be sent escaped.
    raw = '{"kind":"info","text":"a\\ud800b","showUntil":"2999-01-01T00:00:00Z"}'
    refused = await api.post(
        "/platform/announcements",
        headers={**ADMIN, "Content-Type": "application/json"},
        content=raw,
    )
    assert refused.status_code == 400
    assert await current(api) == []
    # Kept as typed, on one line: nothing is read as HTML or Markdown.
    typed = await publish(api, info(" <b>Bold</b>\n**move**\t[x](y) ", link=""))
    assert typed["text"] == "<b>Bold</b> **move** [x](y)" and typed["link"] is None


async def test_closing_holds_until_it_is_shown_again(api):
    shown = await publish(api)
    answer = await close(api, shown, 1)
    assert answer.status_code == 200 and answer.json()["announcements"][0]["closed"] is True
    # Only for that person.
    assert await closed(api) == [True] and await closed(api, ALICE) == [False]
    # A typo fix doesn't bring it back.
    fixed = await edit(api, shown, text="Tour on Friday at 3")
    assert fixed.status_code == 200, fixed.text
    fixed = fixed.json()["announcement"]
    assert (fixed["revision"], fixed["round"]) == (2, 1)
    assert await closed(api) == [True]
    again = (await edit(api, fixed, showAgain=True)).json()["announcement"]
    assert (again["revision"], again["round"]) == (3, 2)
    assert await closed(api) == [False]


async def test_closing_an_older_round_late_changes_nothing(api):
    shown = await publish(api)
    again = (await edit(api, shown, showAgain=True)).json()["announcement"]
    # A phone that still shows round 1 closes it, after round 2 went out.
    assert (await close(api, shown, 1)).status_code == 200
    assert await closed(api) == [False]
    assert (await close(api, shown, 2)).status_code == 200
    # Its retry arrives after round 2 was closed: that stays closed.
    assert (await close(api, shown, 1)).status_code == 200
    assert await closed(api) == [True]
    assert again["round"] == 2


async def test_closing_works_across_a_typo_fix(api):
    shown = await publish(api)
    await edit(api, shown, text="Tour on Saturday")
    # The page still shows the text before the fix, of the same round.
    assert (await close(api, shown, 1)).status_code == 200
    assert await closed(api) == [True]


async def test_what_closing_refuses(api):
    shown = await publish(api)
    for seen in (2, 0, -1, "1", True, None, 1.5):
        assert (await close(api, shown, seen)).status_code == 400, seen  # type: ignore[arg-type]
    for unknown in ("00000000-0000-4000-8000-000000000000", "nope"):
        assert (await close(api, {"id": unknown}, 1)).status_code == 404
    assert (await api.get(f"/announcements/{shown['id']}", headers=BOB)).status_code == 404
    assert await closed(api) == [False]


async def test_of_two_admins_editing_at_once_the_second_is_told(api):
    shown = await publish(api)
    assert (await edit(api, shown, text="First")).status_code == 200
    for late in (
        await edit(api, shown, text="Second"),
        await api.patch(
            f"/platform/announcements/{shown['id']}",
            headers=ADMIN,
            json={"revision": 1, "end": True},
        ),
    ):
        assert late.status_code == 409 and late.json()["changed"] is True
    assert [a["text"] for a in await current(api)] == ["First"]
    path = f"/platform/announcements/{shown['id']}"
    assert (await api.patch(path, headers=ADMIN, json={"end": True})).status_code == 400
    missing = {**shown, "id": "00000000-0000-4000-8000-000000000000"}
    assert (await edit(api, missing)).status_code == 404


async def test_ended_and_expired_ones_stay_only_in_the_admins_list(api, database):
    ended, expired = await publish(api, info("Ended")), await publish(api, info("Expired"))
    kept = await publish(api, info("Kept"))
    done = await api.patch(
        f"/platform/announcements/{ended['id']}", headers=ADMIN, json={"revision": 1, "end": True}
    )
    assert done.status_code == 200
    ended = done.json()["announcement"]
    assert ended["endedAt"] and ended["current"] is False
    async with await psycopg.AsyncConnection.connect(database, autocommit=True) as conn:
        await conn.execute(
            "UPDATE announcements SET show_until = now() - interval '1 minute' WHERE id = %s",
            (expired["id"],),
        )
    assert [a["id"] for a in await current(api)] == [kept["id"]]
    managed = (await api.get("/platform/announcements", headers=ADMIN)).json()["announcements"]
    assert [(a["text"], a["current"]) for a in managed] == [
        ("Kept", True),
        ("Expired", False),
        ("Ended", False),
    ]
    # Neither can come back by an edit; an admin publishes a new one.
    for past in (ended, expired):
        refused = await edit(api, past, showAgain=True)
        assert refused.status_code == 409 and "changed" not in refused.json()


async def test_the_activity_keeps_the_text_as_it_was(api):
    shown = await publish(api, info("First"))
    fixed = (await edit(api, shown, text="Second")).json()["announcement"]
    await api.patch(
        f"/platform/announcements/{shown['id']}",
        headers=ADMIN,
        json={"revision": fixed["revision"], "end": True},
    )
    entries = (await api.get("/platform/activity", headers=ADMIN)).json()["entries"]
    assert [(e["action"], e["announcement"]["text"], e["actor"]["name"]) for e in entries] == [
        ("announcement.end", "Second", "Admin"),
        ("announcement.edit", "Second", "Admin"),
        ("announcement.publish", "First", "Admin"),
    ]
    assert entries[0]["user"] is None and entries[0]["announcement"]["id"] == shown["id"]


async def test_an_admin_removed_while_publishing_publishes_nothing(api, database):
    [bob_id] = await join(api, ALICE, BOB)
    added = await api.post("/platform/admins", headers=ADMIN, json={"userId": bob_id})
    assert added.status_code == 200, added.text
    answers: list[httpx.Response] = []

    async def write():
        answers.append(await api.post("/platform/announcements", headers=BOB, json=info()))

    async with (
        anyio.create_task_group() as tasks,
        await psycopg.AsyncConnection.connect(database) as conn,
        await psycopg.AsyncConnection.connect(database, autocommit=True) as watch,
    ):
        # A removal under way: the request passes its first check, then waits.
        await conn.execute("DELETE FROM platform_admins WHERE user_id = %s", (bob_id,))
        tasks.start_soon(write)
        with anyio.fail_after(10):
            while True:
                cur = await watch.execute(
                    "SELECT count(*) FROM pg_stat_activity "
                    "WHERE datname = current_database() AND wait_event_type = 'Lock'"
                )
                if (await cur.fetchone() or (0,))[0]:
                    break
                await anyio.sleep(0.02)
        assert answers == []
        await conn.commit()
    assert answers[0].status_code == 403, answers[0].text
    assert await current(api) == []


HEARD = 'data: {"op":"announcement"}'


@asynccontextmanager
async def listening(base: str, *streams: tuple[dict[str, str], str]):
    """What each of `streams` (who, and the workspace their app is in) hears, as it arrives."""
    async with httpx.AsyncClient(base_url=base, timeout=10) as http:
        heard: list[list[str]] = [[] for _ in streams]
        ready = [asyncio.Event() for _ in streams]

        async def listen(i: int):
            who, ws = streams[i]
            async with http.stream("GET", "/files?watch", headers={**who, WS_HEADER: ws}) as res:
                assert res.status_code == 200
                ready[i].set()
                await events(res, heard[i])

        tasks = [asyncio.create_task(listen(i)) for i in range(len(streams))]
        try:
            async with asyncio.timeout(10):
                await asyncio.gather(*(r.wait() for r in ready))
            yield heard
        finally:
            for task in tasks:
                task.cancel()
            await asyncio.gather(*tasks, return_exceptions=True)


@needs_s3
async def test_changes_reach_everyone_and_closing_reaches_only_that_person(database):
    async with (
        Client(database, SECRET, s3=s3(), platform_admins="kc|admin") as (api, app),
        served(app) as base,
    ):
        # Bob sees nothing at the root of the default workspace, and has one of his own.
        await join(api, ALICE, BOB)
        default = (await api.get("/workspaces", headers=ALICE)).json()["workspaces"][0]["id"]
        lab = (await api.post("/workspaces", headers=BOB, json={"name": "Lab"})).json()["id"]
        async with listening(
            base,
            (ALICE, default),
            (BOB, default),
            (BOB, lab),
            (storage_token("kc|bob", ws=default), default),
        ) as heard:

            async def until(*counts: int):
                async with asyncio.timeout(10):
                    while [lines.count(HEARD) for lines in heard[:3]] != list(counts):
                        await asyncio.sleep(0.02)

            shown = await publish(api)
            await until(1, 1, 1)
            await close(api, shown, 1)
            await until(1, 2, 2)
            # Closing it again tells nobody: nothing changed.
            await close(api, shown, 1)
            await edit(api, shown, text="Tour on Saturday")
            await until(2, 3, 3)
            await asyncio.sleep(0.2)
            assert [lines.count(HEARD) for lines in heard] == [2, 3, 3, 0]
            assert all(line in (": watching", HEARD) for lines in heard for line in lines)
