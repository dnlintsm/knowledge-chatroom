"""A small HTTP server on 127.0.0.1, for the proxies Claude Code talks to (keyproxy.py, relay.py)."""

from __future__ import annotations

import asyncio
import contextlib
import socket
from collections.abc import Generator
from typing import Any

import uvicorn


class _Server(uvicorn.Server):
    @contextlib.contextmanager
    def capture_signals(self) -> Generator[None]:
        # Ctrl-C and SIGTERM are for the agent's own server, which then closes this one. Taken
        # here, they would reach it only after the last open request here had ended.
        yield


class Loopback:
    """Serves the ASGI app `app` on a free port of 127.0.0.1, from start() until close()."""

    def __init__(self, app: Any, name: str) -> None:
        config = uvicorn.Config(app, lifespan="off", log_level="warning", access_log=False)
        self._server = _Server(config)
        self._name = name
        self._task: asyncio.Task[None] | None = None
        self._closing: asyncio.Task[None] | None = None

    async def start(self) -> str:
        """Its URL, once it listens. OSError when it can't. Cancelled, it stops listening again."""
        sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        sock.bind(("127.0.0.1", 0))
        port = sock.getsockname()[1]
        self._task = asyncio.create_task(self._server.serve(sockets=[sock]))
        try:
            while not self._server.started:
                if self._task.done():
                    failed, self._task = self._task.exception(), None
                    sock.close()
                    raise OSError(f"{self._name} didn't start: {failed!r}")
                await asyncio.sleep(0.01)
        except asyncio.CancelledError:
            # In a task of its own: whoever is cancelled can be cancelled again meanwhile.
            self._closing = asyncio.create_task(self.close())
            await asyncio.shield(self._closing)
            raise
        return f"http://127.0.0.1:{port}"

    async def close(self) -> None:
        if self._task:
            self._server.should_exit = True
            await self._task
