"""A shared ranking must not share the submitter's ability to open nodes."""

import asyncio

import pytest
from support import ALICE, BOB, URL, join

from api.similarity import Mock, clean_results, rankings


def test_only_names_without_full_visible_path():
    rows = clean_results([{"process": "X", "details": "secret", "nodeId": "private"}], 5)
    assert rows == [{"process": "X"}]
    assert rankings(rows, []) == [{"rank": 1, "name": "X", "nodeId": None}]


@pytest.mark.anyio
async def test_mock_changes_rank_for_each_dimension():
    source = dict(tech="T", module="M", loop="L", process="P")
    rankings = [await Mock.search(source, [i == j for j in range(4)], 10) for i in range(4)]
    assert len({str(row) for row in rankings}) == 4


@pytest.mark.anyio
@pytest.mark.skipif(not URL, reason="Needs Postgres")
async def test_shared_ranking(database, monkeypatch):
    from support import SECRET, Client

    calls = []

    async def search(source, dimensions, top_n):
        calls.append((source, dimensions, top_n))
        return [dict(source, process="Private", details="secret"), {"process": "External"}]

    monkeypatch.setattr(Mock, "search", staticmethod(search))
    monkeypatch.setenv("SIMILARITY_PROVIDER", "mock")
    async with Client(database, SECRET) as (client, app):
        (bob,) = await join(client, ALICE, BOB)

        async def create(parent, name):
            r = await client.post("/nodes", headers=ALICE, json={"parentId": parent, "name": name})
            assert r.status_code == 201, r.text
            return r.json()["id"]

        parent = None
        for name in ("T", "M", "L"):
            parent = await create(parent, name)
        node = await create(parent, "P")
        other = await create(parent, "Private")
        url = f"/nodes/{node}/similarity"
        assert (await client.get(url, headers=BOB)).status_code == 404
        await client.post(
            "/access/grants",
            headers=ALICE,
            json={"node": node, "principalType": "user", "principalId": bob, "role": "viewer"},
        )
        assert (await client.post(url + "?dimensions=0000", headers=ALICE)).status_code == 400
        assert (await client.post(url + "?topN=999", headers=ALICE)).status_code == 400
        assert (await client.post(url, headers=ALICE)).json()["status"] == "queued"
        await client.post(url, headers=BOB)
        await app.state.similarity.run_one(app.state.pool)
        for _ in range(50):
            answer = (await client.get(url, headers=ALICE)).json()
            if answer["status"] == "completed":
                break
            await asyncio.sleep(0.05)
        assert answer["results"][0]["nodeId"] == other
        shared = (await client.post(url, headers=BOB)).json()
        assert shared["results"] == [
            {"rank": 1, "name": "Private", "nodeId": None},
            {"rank": 2, "name": "External", "nodeId": None},
        ]
        assert calls == [
            (
                {"tech": "T", "module": "M", "loop": "L", "process": "P"},
                [True, True, False, False],
                10,
            )
        ]
        # Removing the source grant also removes access to completed results.
        grants = (await client.get(f"/access/grants?node={node}", headers=ALICE)).json()
        grant = next(g for g in grants["grants"] if g["principalId"] == bob)
        removed = await client.delete(f"/access/grants/{grant['id']}", headers=ALICE)
        assert removed.is_success
        assert (await client.get(url, headers=BOB)).status_code == 404
        assert (await client.get(url + "?dimensions=0011", headers=ALICE)).json()[
            "status"
        ] == "idle"
        assert (await client.post(url + "?refresh=true", headers=ALICE)).json()[
            "status"
        ] == "queued"


@pytest.fixture
async def manual_jobs(database, monkeypatch):
    """Drive claims explicitly so the background loop cannot race state assertions."""
    from support import SECRET, Client

    async def paused(self, pool):
        await asyncio.Event().wait()

    monkeypatch.setenv("SIMILARITY_PROVIDER", "mock")
    monkeypatch.setattr("api.similarity.Similarity.worker", paused)
    async with Client(database, SECRET) as (client, app):
        await join(client, ALICE)
        parent = None
        for name in ("T", "M", "L", "P"):
            response = await client.post(
                "/nodes", headers=ALICE, json={"parentId": parent, "name": name}
            )
            parent = response.json()["id"]
        url = f"/nodes/{parent}/similarity"
        initial = (await client.post(url, headers=ALICE)).json()
        assert initial["status"] == "queued" and initial["updatedAt"] is None
        yield client, app.state.similarity, app.state.pool, url


@pytest.mark.anyio
@pytest.mark.skipif(not URL, reason="Needs Postgres")
@pytest.mark.parametrize("new_lease", [False, True])
async def test_cancel_releases_only_own_claim(manual_jobs, monkeypatch, new_lease):
    client, service, pool, url = manual_jobs
    started = asyncio.Event()

    async def blocked(**kwargs):
        started.set()
        await asyncio.Event().wait()

    with monkeypatch.context() as patch:
        patch.setattr(Mock, "search", staticmethod(blocked))
        task = asyncio.create_task(service.run_one(pool))
        await asyncio.wait_for(started.wait(), 5)
        if new_lease:
            async with pool.connection() as conn:
                await conn.execute(
                    "UPDATE similarity_jobs SET updated_at=updated_at+interval '1 second'"
                )
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task

    state = (await client.get(url, headers=ALICE)).json()
    assert state["status"] == ("running" if new_lease else "queued")
    if not new_lease:
        assert await service.run_one(pool)
        assert (await client.get(url, headers=ALICE)).json()["status"] == "completed"


@pytest.mark.anyio
@pytest.mark.skipif(not URL, reason="Needs Postgres")
async def test_refresh_preserves_valid_results_and_original_expiry(manual_jobs, monkeypatch):
    client, service, pool, url = manual_jobs
    assert await service.run_one(pool)
    original = (await client.get(url, headers=ALICE)).json()
    assert original["updatedAt"] and original["results"]
    queued = (await client.post(url + "?refresh=true", headers=ALICE)).json()
    assert queued == dict(original, status="queued")

    async def failing(**kwargs):
        running = (await client.get(url, headers=ALICE)).json()
        observed.append(running)
        raise TimeoutError

    observed = []
    monkeypatch.setattr(Mock, "search", staticmethod(failing))
    assert await service.run_one(pool)
    assert observed == [dict(original, status="running")]
    failed = (await client.get(url, headers=ALICE)).json()
    assert failed == dict(original, status="failed")

    async with pool.connection() as conn:
        await conn.execute(
            "UPDATE similarity_jobs SET results_updated_at=now()-interval '25 hours'"
        )
    expired = (await client.get(url, headers=ALICE)).json()
    assert expired == dict(failed, updatedAt=None, results=[])

    async def empty(**kwargs):
        return []

    monkeypatch.setattr(Mock, "search", staticmethod(empty))
    await client.post(url, headers=ALICE)
    assert await service.run_one(pool)
    replaced = (await client.get(url, headers=ALICE)).json()
    assert replaced["status"] == "completed" and replaced["results"] == []
    assert replaced["updatedAt"] > original["updatedAt"]


@pytest.mark.anyio
@pytest.mark.skipif(not URL, reason="Needs Postgres")
async def test_cleanup_expires_retired_jobs_but_preserves_active_and_recent_work(manual_jobs):
    _, service, pool, _ = manual_jobs
    async with pool.connection() as conn:
        await conn.execute("""
            INSERT INTO similarity_jobs (cache_key, workspace_id, node_id, provider, input, status, updated_at)
            SELECT sample.id, j.workspace_id, j.node_id,
                   CASE WHEN sample.retired THEN 'old' ELSE j.provider END,
                   j.input, sample.state, now() - sample.age
            FROM similarity_jobs j CROSS JOIN (VALUES
                ('old-queued', true, 'queued', interval '25 hours'),
                ('old-running', true, 'running', interval '25 hours'),
                ('recent', true, 'queued', interval '23 hours'),
                ('active', false, 'queued', interval '25 hours'),
                ('recoverable', false, 'running', interval '25 hours'),
                ('expired', false, 'completed', interval '25 hours'),
                ('failed', false, 'failed', interval '25 hours')
            ) AS sample(id, retired, state, age)
        """)
    await service.cleanup(pool)
    async with pool.connection() as conn:
        rows = await (await conn.execute("SELECT cache_key FROM similarity_jobs")).fetchall()
    assert len(rows) == 4
    assert {"recent", "active", "recoverable"} <= {row[0] for row in rows}
