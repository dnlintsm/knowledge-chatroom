"""Change events for the workspace, heard through Postgres LISTEN/NOTIFY.

Writers notify inside their transaction (Storage.notify), so nobody hears about
a change that rolled back, and every process hears every change: a file
another `api` process or Claude's tools write reaches this server's file watch.
One connection listens for the whole server, opened by the
first subscriber and opened again if it drops.

Most events belong to a workspace (`workspaceId`). One about people rather than a
workspace names them in `people` instead (storage.notify_people): EVERYONE, or one
user's id. They hear it on every stream they have open, whichever workspace it is of.
"""

from __future__ import annotations

import asyncio
import contextlib
import json
import logging
from collections.abc import Callable
from typing import Any

from psycopg import AsyncConnection, sql

logger = logging.getLogger("api")
RETRY_SECONDS = 1.0
# `people` for an event everyone hears; no user has this id.
EVERYONE = "everyone"

Listener = Callable[[dict[str, Any]], None]


class EventHub:
    """
    One LISTEN connection for every workspace; each subscriber hears its own
    workspace's events, and those for the person it is for.
    """

    def __init__(self, conninfo: str, channel: str) -> None:
        self._conninfo = conninfo
        self._channel = channel
        self._listeners: set[tuple[str, str | None, Listener, Callable[[], None] | None]] = set()
        self._task: asyncio.Task[None] | None = None
        self._ready: asyncio.Future[None] | None = None

    async def subscribe(
        self,
        workspace_id: str,
        listener: Listener,
        lost: Callable[[], None] | None = None,
        *,
        user_id: str | None = None,
    ) -> Callable[[], None]:
        """
        Calls `listener` with each event of the workspace; returns the unsubscribe
        function. With `user_id`, also with the events for that person or for
        everyone; without it (Claude's and pipelines' streams) with none of those. `lost` is called when the connection the events come over broke:
        changes made until it listens again are never delivered.
        """
        if self._task is None or self._task.done():
            self._ready = asyncio.get_running_loop().create_future()
            self._task = asyncio.create_task(self._listen(self._ready))
        assert self._ready is not None
        # Fails here, so the request gets a normal error answer, when the first LISTEN can't be set up.
        await asyncio.shield(self._ready)
        entry = (workspace_id, user_id, listener, lost)
        self._listeners.add(entry)
        return lambda: self._listeners.discard(entry)

    async def _listen(self, ready: asyncio.Future[None]) -> None:
        while True:
            try:
                async with await AsyncConnection.connect(self._conninfo, autocommit=True) as conn:
                    await conn.execute(sql.SQL("LISTEN {}").format(sql.Identifier(self._channel)))
                    if not ready.done():
                        ready.set_result(None)
                    async for note in conn.notifies():
                        self._deliver(note.payload)
            except asyncio.CancelledError:
                raise
            except Exception as err:  # Report and reconnect after listener failures.
                if not ready.done():
                    ready.set_exception(err)
                    return  # The next subscriber tries again.
                logger.warning("lost the change events connection (%s); listening again", err)
                for _, _, _, lost in list(self._listeners):
                    if lost:
                        lost()
            await asyncio.sleep(RETRY_SECONDS)

    def _deliver(self, payload: str) -> None:
        try:
            event = json.loads(payload)
        except ValueError:
            return
        if not isinstance(event, dict):
            return
        workspace_id = event.pop("workspaceId", None)
        people = event.pop("people", None)
        for ws, user_id, listener, _ in list(self._listeners):
            if people is None:
                hears = ws == workspace_id
            else:
                hears = user_id is not None and people in (EVERYONE, user_id)
            if hears:
                listener(dict(event))

    async def close(self) -> None:
        if self._task:
            self._task.cancel()
            with contextlib.suppress(asyncio.CancelledError, Exception):
                await self._task
