"""The app's HTTP API: storage, access, skills, memory, search and chat history.

    uv run python -m api.app    # http://127.0.0.1:8000, the app's LOCAL_AGENT_URL

It serves the route groups in routes.py. Any other request is answered 404
(unserved.py).
Settings: config.py.
"""

from __future__ import annotations

import asyncio
import contextlib
import logging
import os
from collections.abc import AsyncGenerator, Mapping
from contextlib import asynccontextmanager

from fastapi import FastAPI, Request
from fastapi.responses import JSONResponse, Response
from psycopg_pool import AsyncConnectionPool

from . import db, llm, similarity
from .config import ConfigError, Settings, settings_from_env
from .identity import RefuseSignedWithoutLogin
from .login_sessions import forget_expired
from .memory_agent import RECALL_TEXT
from .memory_learn import MemoryLearner
from .notifications import forget_old
from .pipelines import Pipelines
from .platform import Platform, parse_admins
from .refresh_tokens import Cipher, RefreshTokens
from .reports import keep_clean
from .routes import ROUTERS, STORAGE_PREFIXES
from .search import SearchService
from .semantic import SemanticIndex, remote_host
from .storage import RowSecurityRefusedError, Storage, open_storage
from .token_exchange import Provider, TokenExchanger
from .unserved import ALL_METHODS as METHODS
from .unserved import not_served
from .workspaces import Workspaces

logger = logging.getLogger("api")
SCHEMA_POLL_SECONDS = 2.0
# With MIGRATIONS=off, how many polls between reminders that something else must apply them.
WAITING_REMINDER_POLLS = 30


async def _try_storage(app: FastAPI, pool: AsyncConnectionPool, settings: Settings) -> bool:
    """
    Opens the storage routes once the database has exactly the migrations this
    server knows, applying them first (unless MIGRATIONS=off: then another
    process does). Returns whether they are served; until then they answer 503
    (unserved.not_served).
    """
    if app.state.storage is not None:
        return True
    async with app.state.storage_lock:
        if app.state.storage is not None:
            return True
        try:
            found = await db.schema(pool, settings.migrations_dir)
        except Exception as err:  # A database that is down is reported, not fatal.
            app.state.schema = None
            logger.warning("can't read the database's migrations yet: %s", err)
            return False
        if found.state is db.SchemaState.BEHIND and await _applies_migrations(app, pool, settings):
            try:
                applied = await db.migrate(pool, settings.migrations_dir)
                found = await db.schema(pool, settings.migrations_dir)
            except Exception as err:  # Reported and tried again, as the database may be down.
                logger.error("couldn't apply the migrations: %s", err)
                return False
            if applied:
                logger.info("applied migrations: %s", ", ".join(applied))
        app.state.schema = found
        if found.state is not db.SchemaState.READY:
            return False
        try:
            storage = await open_storage(
                pool,
                settings.s3,
                require_row_security=settings.row_security_required,
                role=settings.row_security_role,
            )
        except RowSecurityRefusedError as err:
            # Not served until an admin grants the role (or the migrate command
            # grants it what it lacks); said once, checked again each poll.
            if not app.state.row_security_refused:
                logger.error("not serving storage: %s", err)
            app.state.row_security = "off"
            # Refused, not merely not ready: storage requests answer 503 saying why (unserved.not_served).
            app.state.row_security_refused = True
            return False
        except Exception as err:  # Try again while the database may still be settling.
            logger.warning("can't open storage yet: %s", err)
            return False
        app.state.row_security = "on" if storage.row_security else "off"
        app.state.row_security_refused = False
        _start_search(app, storage, settings)
        _start_learner(app, settings)
        app.state.jobs.append(asyncio.create_task(forget_expired(pool)))
        app.state.jobs.append(asyncio.create_task(forget_old(pool)))
        if storage.blobs:
            app.state.jobs.append(
                asyncio.create_task(keep_clean(pool, storage.blobs, settings.report_retention_days))
            )
        if app.state.similarity:
            app.state.jobs.append(asyncio.create_task(app.state.similarity.worker(pool)))
        app.state.storage = storage
        logger.info("serving storage routes: %s", ", ".join(STORAGE_PREFIXES))
        return True


async def _applies_migrations(app: FastAPI, pool: AsyncConnectionPool, settings: Settings) -> bool:
    """
    Whether this server applies the migrations: not with MIGRATIONS=off, nor
    when its database account may not change the schema (one for data only).
    Then another process does: `python -m api.migrate`.
    """
    if not settings.migrations:
        return False
    if app.state.can_migrate is None:
        try:
            async with pool.connection() as conn:
                app.state.can_migrate = await db.can_migrate(conn)
        except Exception as err:  # Asked again on the next poll, as the database may be down.
            logger.warning("can't tell whether this database account may migrate yet: %s", err)
            return False
        if not app.state.can_migrate:
            logger.warning(
                "this database account may not change the schema, so the migrations are left to "
                "`python -m api.migrate` with the account that may (MIGRATION_DATABASE_URL)"
            )
    return app.state.can_migrate


def _start_search(app: FastAPI, storage: Storage, settings: Settings) -> None:
    """
    The search indexer's background work: indexing files written before search
    existed, and with an embedding model, embedding passages.
    """
    if settings.embedding:
        storage.semantic = SemanticIndex(
            storage.pool, settings.embedding.embedder(), settings.embedding.min_similarity
        )
        storage.semantic.start()
    if storage.blobs:
        app.state.jobs.append(asyncio.create_task(_index_existing(storage.search, storage.pool)))


def _start_learner(app: FastAPI, settings: Settings) -> None:
    """
    With memory, learning from quiet chats (memory_learn.py).
    """
    if not settings.memory or not settings.memory_learn:
        return
    learner = MemoryLearner(
        lambda: app.state.storage,
        lambda: app.state.create_message,
        settings.memory_idle_minutes,
    )
    app.state.learner = learner
    app.state.jobs.append(learner.start())


async def _index_existing(search: SearchService, pool: AsyncConnectionPool) -> None:
    """
    Indexes files stored before search existed. Blobs the store couldn't hand
    over (a hiccup, not a missing object) are tried again later, waiting a
    minute, then twice as long each time, six times at most.
    """
    for attempt in range(7):
        try:
            indexed, failed = await search.index_all(pool)
        except Exception:
            logger.exception("[search] indexing existing files failed")
            return
        if indexed:
            logger.info("[search] indexed %d existing files", indexed)
        if not failed or attempt == 6:
            return
        logger.warning(
            "[search] %d files could not be read for search yet; trying again later", failed
        )
        await asyncio.sleep(60 * 2**attempt)


async def _serve_storage_when_ready(
    app: FastAPI, pool: AsyncConnectionPool, settings: Settings
) -> None:
    """Follows the database until the storage routes can be served (or it turns out newer than this server)."""
    polls = 0
    while not await _try_storage(app, pool, settings):
        found = app.state.schema
        if found and found.state is db.SchemaState.AHEAD:
            logger.error(
                "the database has migrations this server doesn't know (%s); update api",
                ", ".join(found.unknown),
            )
            return
        polls += 1
        if found and found.state is db.SchemaState.BEHIND and polls % WAITING_REMINDER_POLLS == 0:
            # Nothing here will ever apply them: say what would, now and then.
            if not settings.migrations:
                logger.warning(
                    "still waiting for another process to apply %s (MIGRATIONS=off): "
                    "run `python -m api.migrate`, or start a server without MIGRATIONS=off",
                    ", ".join(found.missing),
                )
            elif app.state.can_migrate is False:
                logger.warning(
                    "still waiting for another process to apply %s: this database account may "
                    "not change the schema; run `python -m api.migrate` with MIGRATION_DATABASE_URL",
                    ", ".join(found.missing),
                )
        await asyncio.sleep(SCHEMA_POLL_SECONDS)


def remote_recall_warning(settings: Settings) -> str | None:
    """What to tell the operator when memory notes' text leaves the server; None when it doesn't."""
    if not settings.memory or not settings.embedding or not settings.embedding.base_url:
        return None
    return (
        f"MEMORY=on with EMBEDDING_BASE_URL: Claude's memory_search sends the text of users' "
        f"personal memory notes (up to {RECALL_TEXT} characters each) to "
        f"{remote_host(settings.embedding.base_url)} to embed it. Unset EMBEDDING_BASE_URL to "
        f"embed on this server."
    )


def create_app(settings: Settings) -> FastAPI:
    @asynccontextmanager
    async def lifespan(app: FastAPI) -> AsyncGenerator[None]:
        app.state.settings = settings
        # The small model's Messages API, for /memory/import (llm.py); tests swap it.
        app.state.create_message = llm.message_creator()
        app.state.pool = None
        app.state.schema = None
        # "on" or "off" once storage was opened (or refused for it, ROW_SECURITY=required).
        app.state.row_security = None
        # ROW_SECURITY=required and it is off: storage requests are refused (503).
        app.state.row_security_refused = False
        # The storage behind the storage routes; None while it isn't open (no database, or not ready yet).
        app.state.storage = None
        app.state.storage_lock = asyncio.Lock()
        # Whether the database account may change the schema; None until asked (_applies_migrations).
        app.state.can_migrate = None
        # Background work started with storage (the search indexer), stopped on shutdown.
        app.state.jobs = []
        app.state.similarity = similarity.configured()

        async def storage_ready() -> bool:
            # A request in between polls checks too, so the first one after the
            # migrations are applied is already served.
            if app.state.storage is not None:
                return True
            if not app.state.pool or (
                app.state.schema and app.state.schema.state is db.SchemaState.AHEAD
            ):
                return False
            return await _try_storage(app, app.state.pool, settings)

        app.state.storage_ready = storage_ready
        watcher = None
        # The workspaces and memberships (workspaces.py); None without a database.
        app.state.workspaces = None
        app.state.pipelines = None
        app.state.platform = None
        # Access tokens for MCP servers with tokenExchange (token_exchange.py); None when there are none.
        app.state.token_exchange = None
        if settings.database_url:
            pool = db.open_pool(settings.database_url)
            await pool.open(wait=False)
            app.state.pool = pool
            app.state.workspaces = Workspaces(pool)
            app.state.pipelines = Pipelines(pool)
            app.state.platform = Platform(
                pool, parse_admins(settings.platform_admins), settings.recovery_idle_days
            )
            if settings.exchange and settings.tools:
                app.state.token_exchange = TokenExchanger(
                    Provider(settings.exchange),
                    RefreshTokens(pool, Cipher(settings.exchange.keys)),
                    settings.tools.servers,
                )
            try:
                found = await db.schema(pool, settings.migrations_dir)
            except Exception as err:  # /health reports the database is not ready.
                logger.warning("can't read the database's migrations yet: %s", err)
                found = None
            if found and found.state is db.SchemaState.AHEAD:
                await pool.close()
                raise RuntimeError(
                    f"The database has migrations this server doesn't know ({', '.join(found.unknown)}): "
                    "update api to the release that applied them"
                )
            app.state.schema = found
            if found and found.state is not db.SchemaState.READY:
                logger.info(
                    "applying %s"
                    if settings.migrations
                    else "waiting for another process to apply %s (MIGRATIONS=off): "
                    "`python -m api.migrate`, or a server without MIGRATIONS=off",
                    ", ".join(found.missing),
                )
            watcher = asyncio.create_task(_serve_storage_when_ready(app, pool, settings))
        try:
            yield
        finally:
            if watcher:
                watcher.cancel()
                with contextlib.suppress(asyncio.CancelledError):
                    await watcher
            if app.state.token_exchange:
                await app.state.token_exchange.provider.close()
            for job in app.state.jobs:
                job.cancel()
                with contextlib.suppress(asyncio.CancelledError):
                    await job
            if app.state.storage and app.state.storage.semantic:
                await app.state.storage.semantic.stop()
            if app.state.storage and app.state.storage.events:
                await app.state.storage.events.close()
            if app.state.pool:
                await app.state.pool.close()

    app = FastAPI(
        title="knowledge-chatroom API",
        lifespan=lifespan,
        docs_url=None,
        redoc_url=None,
        openapi_url=None,
    )

    @app.get("/health")
    async def health(request: Request) -> Response:
        """Up, and with a database: its migrations applied and storage open."""
        found: db.Schema | None = request.app.state.schema
        database = "off" if not settings.database_url else found.state.value if found else "down"
        database_ready = database in ("off", "ready")
        storage_ready = not settings.database_url or request.app.state.storage is not None
        # Whether Postgres enforces access too, once storage was opened (or refused over it).
        row_security: str | None = request.app.state.row_security
        extra = {"rowSecurity": row_security} if row_security else {}
        # Required and off: not healthy.
        refused = request.app.state.row_security_refused
        if database_ready and storage_ready and not refused:
            return JSONResponse({"status": "ok", **extra})  # the spec's answer (getHealth)
        return JSONResponse({"status": "degraded", "database": database, **extra}, status_code=503)

    if not settings.auth_secret:
        # Without login, a request signed for a user is refused, not made the local user.
        app.add_middleware(RefuseSignedWithoutLogin)

    for router in ROUTERS:
        app.include_router(router)

    @app.api_route("/{path:path}", methods=METHODS, include_in_schema=False)
    async def anything_else(request: Request) -> Response:
        return not_served(request)

    return app


def main(env: Mapping[str, str] = os.environ) -> None:
    import uvicorn

    logging.basicConfig(level=logging.INFO)
    # httpx would log every call to the model and embedding APIs.
    logging.getLogger("httpx").setLevel(logging.WARNING)
    try:
        settings = settings_from_env(env)
    except ConfigError as err:
        raise SystemExit(f"[api] {err}") from err
    if warning := remote_recall_warning(settings):
        logger.warning(warning)
    if settings.tools is not None:
        logger.info(
            "serving /tools for MCP_SERVERS: %s",
            ", ".join(settings.tools.servers) or "(none usable)",
        )
    # File watches never end on their own, so a stop doesn't wait for them for long.
    uvicorn.run(
        create_app(settings),
        host=settings.host,
        port=settings.port,
        log_level="info",
        timeout_graceful_shutdown=5,
    )


if __name__ == "__main__":
    main()
