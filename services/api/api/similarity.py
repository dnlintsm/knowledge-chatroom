"""Process rankings shared by readers of a source. Only names are public within a ranking."""

from __future__ import annotations

import asyncio
import hashlib
import importlib
import json
import logging
import os
import random
from typing import Any

from psycopg.types.json import Jsonb
from psycopg_pool import AsyncConnectionPool

from .access import iso
from .nodes import NodeError, NodeNotFoundError
from .session import Session

LEVELS = ("tech", "module", "loop", "process")
LIMITS = (5, 10, 20, 50)
logger = logging.getLogger(__name__)


class Mock:
    labels = ["Dimension A", "Dimension B", "Dimension C", "Dimension D"]
    version = "1"

    @staticmethod
    async def search(
        source: dict[str, str], dimensions: list[bool], top_n: int
    ) -> list[dict[str, str]]:
        numbers = list(range(1, 52))
        random.Random(json.dumps([source, dimensions], sort_keys=True)).shuffle(numbers)
        paths = [dict(source, process=f"Sample process {i:02}") for i in numbers]
        return [path for path in paths if path != source][:top_n]


class Similarity:
    def __init__(self, name: str):
        self.provider: Any = Mock if name == "mock" else importlib.import_module(name)
        self.labels = self.provider.labels
        if len(self.labels) != 4 or not all(isinstance(s, str) and s.strip() for s in self.labels):
            raise ValueError("Expected four similarity dimension labels")
        self.version = f"{name}:{self.provider.version}"

    async def query(
        self, session: Session, node: str, mask: str, limit: str, submit: bool, refresh: bool
    ) -> dict[str, Any]:
        lineage = await session.lineage(node)
        if tuple(n["type"] for n in lineage) != LEVELS:
            raise NodeNotFoundError("Process not found")
        if (
            len(mask) != 4
            or "1" not in mask
            or set(mask) - {"0", "1"}
            or limit not in map(str, LIMITS)
        ):
            raise NodeError("Select at least one dimension and a supported result count")
        payload = {
            "source": {n["type"]: n["name"] for n in lineage},
            "dimensions": [bit == "1" for bit in mask],
            "top_n": int(limit),
        }
        key = hashlib.sha256(
            json.dumps([session.ws, node, self.version, payload], sort_keys=True).encode()
        ).hexdigest()
        async with session.storage.pool.connection() as conn:
            if submit:
                await conn.execute(
                    """
                    INSERT INTO similarity_jobs AS j (cache_key,workspace_id,node_id,provider,input,status)
                    VALUES (%s,%s,%s,%s,%s,'queued')
                    ON CONFLICT (cache_key) DO UPDATE SET status='queued', updated_at=now()
                    WHERE j.status='failed' OR (j.status='completed' AND
                      (%s OR j.results_updated_at < now()-interval '24 hours'))""",
                    (key, session.ws, node, self.version, Jsonb(payload), refresh),
                )
            row = await (
                await conn.execute(
                    """
                SELECT status, results,
                       CASE WHEN results_updated_at >= now()-interval '24 hours'
                            THEN results_updated_at END
                FROM similarity_jobs
                WHERE cache_key=%s AND workspace_id=%s
                AND (status IN ('queued','running') OR
                     (status='failed' AND updated_at >= now()-interval '24 hours') OR
                     results_updated_at >= now()-interval '24 hours')""",
                    (key, session.ws),
                )
            ).fetchone()
        answer: dict[str, Any] = {
            "labels": self.labels,
            "mock": self.provider is Mock,
            "status": row[0] if row else "idle",
            "updatedAt": iso(row[2]) if row else None,
            "results": [],
        }
        if row and row[2] is not None:
            answer["results"] = rankings(row[1], (await session.tree())["nodes"])
        return answer

    async def run_one(self, pool: AsyncConnectionPool) -> bool:
        # updated_at is the lease token. A late result cannot overwrite a newer claim.
        row = None
        try:
            async with pool.connection() as conn:
                row = await (
                    await conn.execute(
                        """
                    UPDATE similarity_jobs SET status='running', updated_at=clock_timestamp()
                    WHERE cache_key=(SELECT cache_key FROM similarity_jobs
                        WHERE provider=%s AND (status='queued' OR
                          (status='running' AND updated_at < now()-interval '31 minutes'))
                        ORDER BY updated_at LIMIT 1 FOR UPDATE SKIP LOCKED)
                    RETURNING cache_key,input,updated_at""",
                        (self.version,),
                    )
                ).fetchone()
            if not row:
                return False
            key, payload, lease = row
            try:
                async with asyncio.timeout(1800):
                    found = await self.provider.search(**payload)
                results = clean_results(found, payload["top_n"])
                status = "completed"
            except Exception:
                # Provider exceptions may include sensitive upstream response data.
                logger.warning("Similarity provider failed")
                results, status = None, "failed"
            async with pool.connection() as conn:
                await conn.execute(
                    """
                    UPDATE similarity_jobs SET results=COALESCE(%s, results),
                        results_updated_at=CASE WHEN %s THEN now() ELSE results_updated_at END,
                        status=%s, updated_at=now()
                    WHERE cache_key=%s AND updated_at=%s""",
                    (
                        Jsonb(results) if results is not None else None,
                        results is not None,
                        status,
                        key,
                        lease,
                    ),
                )
        except asyncio.CancelledError:
            # Shutdown waits for the worker before closing the pool. Only release our own claim.
            if row:
                try:
                    async with pool.connection() as conn:
                        await conn.execute(
                            """
                            UPDATE similarity_jobs SET status='queued', updated_at=now()
                            WHERE cache_key=%s AND status='running' AND updated_at=%s""",
                            (row[0], row[2]),
                        )
                except Exception:
                    logger.warning(
                        "Could not release similarity job. Lease recovery will retry it."
                    )
            raise
        return True

    async def cleanup(self, pool: AsyncConnectionPool) -> None:
        # Allow old and new provider versions to overlap during a rolling deployment.
        async with pool.connection() as conn:
            await conn.execute(
                """
                DELETE FROM similarity_jobs
                WHERE updated_at < now() - interval '24 hours'
                  AND (status IN ('failed', 'completed') OR provider <> %s)
                """,
                (self.version,),
            )

    async def worker(self, pool: AsyncConnectionPool) -> None:
        while True:
            try:
                if await self.run_one(pool):
                    continue
                await self.cleanup(pool)
            except Exception:
                logger.warning("Similarity queue unavailable")
            await asyncio.sleep(3)


def configured() -> Similarity | None:
    name = os.getenv("SIMILARITY_PROVIDER")
    return Similarity(name) if name else None


def clean_results(found: list[dict[str, str]], limit: int) -> list[dict[str, str]]:
    rows = []
    for item in found[:limit]:
        name = item["process"]
        if not isinstance(name, str) or not name.strip() or len(name) > 200:
            raise ValueError("Invalid process name")
        rows.append(
            {k: item[k] for k in LEVELS if isinstance(item.get(k), str) and len(item[k]) <= 200}
        )
    return rows


def rankings(results: list[dict[str, str]], nodes: list[dict[str, Any]]) -> list[dict[str, Any]]:
    paths: dict[str, tuple[str, ...]] = {}
    readable: dict[tuple[str, ...], str] = {}
    for node in nodes:  # Session.tree returns parents first.
        path = paths.get(node["parentId"], ()) + (node["name"],)
        paths[node["id"]] = path
        if node["role"] and node["type"] == "process" and len(path) == 4:
            readable[path] = node["id"]
    return [
        {
            "rank": i,
            "name": item["process"],
            "nodeId": readable.get(tuple(item.get(k, "") for k in LEVELS)),
        }
        for i, item in enumerate(results, 1)
    ]
