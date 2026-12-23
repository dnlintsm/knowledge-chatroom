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
