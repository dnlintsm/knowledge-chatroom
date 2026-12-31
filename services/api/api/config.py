"""Settings from the environment.

API_PY_HOST / API_PY_PORT
                     where this server listens (default 127.0.0.1:8000, the
                     address the app and `agent` know as LOCAL_AGENT_URL)
DATABASE_URL         Postgres (only this server connects to it); unset: no storage.
                     An account for data only (DML) also works: the migrate
                     command applies the migrations with MIGRATION_DATABASE_URL,
                     which this server never reads
AUTH_MODE, AUTH_SECRET
                     login, with the rules of packages/contracts/src/auth-mode.ts
MIGRATIONS_DIR       the SQL migrations to apply and expect in the database
                     (default services/api/migrations in this repository)
MIGRATIONS           off: don't apply them, only wait for another process to
                     (another server, or `python -m api.migrate`);
                     otherwise this server does, when its database account may
                     change the schema (db.can_migrate)
ROW_SECURITY         required: don't serve storage unless Postgres enforces
                     access too (row-level security, storage.py); otherwise
                     a database user who can't use the restricted role only
                     gets a log line, and /health says rowSecurity: off
ROW_SECURITY_ROLE    the restricted role users' queries run as (default
                     knowledge_user, which this server or the migrate command
                     grants). Another role is one the database's admins manage:
                     nothing is granted to it, row-level security is required,
                     and storage isn't served while it lacks a privilege
S3_*                 the blob store (blobs.py)
MAX_UPLOAD_BYTES     the largest file one upload may add (default 52428800, 50 MB)
EMBEDDING_MODEL, EMBEDDING_CACHE_DIR, EMBEDDING_BASE_URL, EMBEDDING_API_KEY,
EMBEDDING_DIMENSIONS, SEARCH_MIN_SIMILARITY
                     search by meaning (semantic.py); this server runs the indexer
HUB_ADMINS           who moderates the skill hub: emails or login subjects
WORKSPACE_CREATORS   who may create workspaces: emails or login subjects
                     (unset: every signed-in user; the local user always may)
PLATFORM_ADMINS      who sees the workspace inventory and may add an Owner to a
                     workspace (platform.py): emails or login subjects (unset:
                     nobody; the local user always may)
RECOVERY_IDLE_DAYS   how recently a member must have signed in to count as
                     holding Full access in the inventory (default 90)
REPORT_RETENTION_DAYS
                     how long after a report is fixed or closed its screenshots
                     and chat text are kept (default 90; reports.py)
SKILL_SCRIPTS        on: skills' scripts run (on the chat agent, which
                     runs chats; /skills here says so)
BUILTIN_PLUGINS_DIR  the built-in plugins and their skills (default services/api/plugins
                     in this repository; plugin_catalog.py)
BUILTIN_SKILLS_DIR   more built-in skills, in the layout before plugins (<name>/SKILL.md);
                     each is a plugin of its own (unset: none)
MEMORY               on: each user's memory; this server serves the notes, settings, inbox and activity
MEMORY_LEARN, MEMORY_IDLE_MINUTES
                     with memory, learning from chats once they are quiet
                     (memory_learn.py)
MCP_SERVERS, TOOLS_CALL_TIMEOUT_MS, STORAGE_TOKEN_SECONDS
                     the "+" menu's tool servers and their calls (tools.py)
OIDC_ISSUER, OIDC_CLIENT_ID, OIDC_CLIENT_SECRET, REFRESH_TOKEN_KEYS, AUTH_ALLOW_HTTP
                     only for servers in MCP_SERVERS with tokenExchange: the
                     login provider, the app's client there, and the keys the
                     sign-ins' refresh tokens are encrypted with (token_exchange.py)
PIPELINES            on: Members make pipelines, and their keys reach the storage
                     routes (pipelines.py); off, /pipelines answers 404
PIPELINE_KEY_MAX_DAYS
                     the longest a pipeline key may last (default 365)
"""

from __future__ import annotations

import math
import re
from collections.abc import Mapping
from dataclasses import dataclass
from pathlib import Path
from typing import TYPE_CHECKING

from .blobs import S3Settings
from .db import APP_ROLE
from .paths import JS_SPACE
from .semantic import EmbeddingSettings, embedding_settings

if TYPE_CHECKING:
    from .token_exchange import ExchangeSettings
    from .tools import ToolsSettings

# services/api/api/config.py -> the repository root.
REPO_ROOT = Path(__file__).resolve().parents[3]
DEFAULT_MIGRATIONS_DIR = REPO_ROOT / "services" / "api" / "migrations"
DEFAULT_BUILTIN_PLUGINS_DIR = REPO_ROOT / "services" / "api" / "plugins"
DEFAULT_MAX_UPLOAD_BYTES = 50 * 1024 * 1024
_SECRET_HINT = "(at least 32 characters, e.g. openssl rand -hex 32)"


class ConfigError(ValueError):
    """A setting this server can't start with."""


def auth_secret(env: Mapping[str, str]) -> str | None:
    """AUTH_SECRET when login is on, None without login (AUTH_MODE=local, said outright).

    Refuses what auth-mode.ts refuses, and also the case it allows in
    development: neither AUTH_MODE nor AUTH_SECRET.
    """
    requested = (env.get("AUTH_MODE") or "").strip().lower() or None
    secret = env.get("AUTH_SECRET") or None
    if requested and requested not in ("oidc", "local"):
        raise ConfigError(f'AUTH_MODE must be "oidc" or "local", not "{env.get("AUTH_MODE")}"')
    if secret and len(secret) < 32:
        raise ConfigError(f"AUTH_SECRET is too short {_SECRET_HINT}")
    if requested == "local":
        if secret:
            raise ConfigError(
                "AUTH_MODE=local turns login off, so AUTH_SECRET must not be set; use AUTH_MODE=oidc for login"
            )
        return None
    if secret:
        return secret
    if requested == "oidc":
        raise ConfigError(f"AUTH_MODE=oidc needs AUTH_SECRET {_SECRET_HINT}")
    # Neither set. The app (auth-mode.ts) lets this through in development and
    # refuses it in a production build; this server has no such build, so it
    # always refuses: a secret left out must not quietly turn login off.
    # `pnpm dev` passes AUTH_MODE=local for it (scripts/dev-py.mjs).
    raise ConfigError(
        "Login is not configured. Set AUTH_MODE=oidc with AUTH_SECRET (the app's) for sign-in, "
        "or AUTH_MODE=local to run without login (everyone is one user)"
    )


def row_security_required(env: Mapping[str, str]) -> bool:
    """ROW_SECURITY: unset or `optional` (the default), or `required`."""
    value = (env.get("ROW_SECURITY") or "").strip().lower()
    if value in ("", "optional"):
        return False
    if value == "required":
        return True
    raise ConfigError(f"ROW_SECURITY must be required or optional, not {value!r}")


# A role name as Postgres folds an unquoted identifier: what an admin types in GRANT.
_ROLE_NAME = re.compile(r"[a-z_][a-z0-9_$]{0,62}")


def row_security_role(env: Mapping[str, str]) -> str:
    """ROW_SECURITY_ROLE: the restricted role, APP_ROLE unless set."""
    value = (env.get("ROW_SECURITY_ROLE") or "").strip()
    if not value:
        return APP_ROLE
    if not _ROLE_NAME.fullmatch(value):
        raise ConfigError(
            f"ROW_SECURITY_ROLE must be a role name in lower case (letters, digits, _ or $), not {value!r}"
        )
    return value


@dataclass(frozen=True)
class Settings:
    database_url: str | None
    auth_secret: str | None
    migrations_dir: Path
    host: str = "127.0.0.1"
    # Whether this server applies the migrations (MIGRATIONS not off), or waits for another process to.
    migrations: bool = True
    # ROW_SECURITY=required (or a ROW_SECURITY_ROLE of the admins'): storage isn't
    # served while row-level security is off.
    row_security_required: bool = False
    # The role users' queries run as (ROW_SECURITY_ROLE).
    row_security_role: str = APP_ROLE
    port: int = 8000
    # The blob store; without one the file, experiment, proposal and skill routes answer 404.
    s3: S3Settings | None = None
    max_upload_bytes: int = DEFAULT_MAX_UPLOAD_BYTES
    # Search by meaning; None leaves search to words (EMBEDDING_MODEL=off, and tests).
    embedding: EmbeddingSettings | None = None
    # The skill hub's admins (HUB_ADMINS, as given), whether skills' scripts run, and the built-in skills.
    hub_admins: str | None = None
    # Who may create workspaces (WORKSPACE_CREATORS, as given); None: every signed-in user.
    workspace_creators: str | None = None
    # The deployment's admins (PLATFORM_ADMINS, as given), and RECOVERY_IDLE_DAYS (platform.py).
    platform_admins: str | None = None
    recovery_idle_days: int = 90
    # Days a fixed or closed report keeps its screenshots and chat text (REPORT_RETENTION_DAYS,
    # reports.py).
    report_retention_days: int = 90
    skill_scripts: bool = False
    builtin_plugins_dir: Path = DEFAULT_BUILTIN_PLUGINS_DIR
    # Built-in skills in the layout before plugins, kept working for deployments that set it.
    builtin_skills_dir: Path | None = None
    # Personalized memory (MEMORY=on); off, /memory answers 404.
    memory: bool = False
    # With memory, learning from quiet chats (MEMORY_LEARN not off), and after how long (memory_learn.py).
    memory_learn: bool = True
    memory_idle_minutes: float = 10.0
    # Pipelines (PIPELINES=on) and the longest one of their keys may last (pipelines.py).
    pipelines: bool = False
    pipeline_key_max_days: int = 365
    # The "+" menu's tool servers (MCP_SERVERS); unset in the environment is an empty menu.
    # None (a Settings made without them, in tests) answers /tools 404.
    tools: ToolsSettings | None = None
    # Access tokens from the login provider for servers with tokenExchange; None when there are none.
    exchange: ExchangeSettings | None = None


def settings_from_env(env: Mapping[str, str]) -> Settings:
    port = env.get("API_PY_PORT") or "8000"
    if not port.isdigit() or not 0 < int(port) < 65536:
        raise ConfigError(f"API_PY_PORT must be a port number, not {port!r}")
    tools = _tools(env) or _tools({**env, "MCP_SERVERS": "{}"})
    secret = auth_secret(env)
    database_url = (env.get("DATABASE_URL") or "").strip() or None
    return Settings(
        database_url=database_url,
        auth_secret=secret,
        migrations_dir=Path(env.get("MIGRATIONS_DIR") or DEFAULT_MIGRATIONS_DIR),
        migrations=env.get("MIGRATIONS") != "off",
        row_security_required=row_security_required(env) or row_security_role(env) != APP_ROLE,
        row_security_role=row_security_role(env),
        host=env.get("API_PY_HOST") or "127.0.0.1",
        port=int(port),
        s3=S3Settings.from_env(env),
        max_upload_bytes=max_upload_bytes(env),
        embedding=embedding_settings(env),
        hub_admins=env.get("HUB_ADMINS"),
        workspace_creators=env.get("WORKSPACE_CREATORS"),
        platform_admins=env.get("PLATFORM_ADMINS"),
        recovery_idle_days=_recovery_idle_days(env),
        report_retention_days=_report_retention_days(env),
        skill_scripts=env.get("SKILL_SCRIPTS") == "on",
        builtin_plugins_dir=Path(env.get("BUILTIN_PLUGINS_DIR") or DEFAULT_BUILTIN_PLUGINS_DIR),
        builtin_skills_dir=Path(legacy) if (legacy := env.get("BUILTIN_SKILLS_DIR")) else None,
        tools=tools,
        exchange=_exchange(env, tools, secret, database_url),
        memory=bool(
            re.fullmatch(
                r"(on|1|true|yes)", (env.get("MEMORY") or "").strip(f"{JS_SPACE}"), re.IGNORECASE
            )
        ),
        memory_learn=not re.fullmatch(
            r"(off|0|false|no)", (env.get("MEMORY_LEARN") or "").strip(f"{JS_SPACE}"), re.IGNORECASE
        ),
        memory_idle_minutes=idle_minutes(env.get("MEMORY_IDLE_MINUTES")),
        pipelines=(env.get("PIPELINES") or "").strip().lower() == "on",
        pipeline_key_max_days=_pipeline_key_max_days(env),
    )


def _pipeline_key_max_days(env: Mapping[str, str]) -> int:
    """PIPELINE_KEY_MAX_DAYS: a whole number of days from 1 to 3650, else startup is refused."""
    value = (env.get("PIPELINE_KEY_MAX_DAYS") or "").strip()
    if not value:
        return 365
    if not value.isdigit() or not 1 <= int(value) <= 3650:
        raise ConfigError(
            f"PIPELINE_KEY_MAX_DAYS must be a whole number of days from 1 to 3650, not {value!r}"
        )
    return int(value)


def idle_minutes(value: str | None) -> float:
    """MEMORY_IDLE_MINUTES: a finite number >= 0 (read as JavaScript's Number(value) reads it), else 10."""
    if value is None:
        return 10.0
    text = value.strip()
    if not text:
        return 0.0  # Number("") is 0
    try:
        n = float(text)
    except ValueError:
        return 10.0
    return n if math.isfinite(n) and n >= 0 else 10.0


def _tools(env: Mapping[str, str]) -> ToolsSettings | None:
    from .tools import tools_settings_from_env

    try:
        return tools_settings_from_env(env)
    except ValueError as err:  # STORAGE_TOKEN_SECONDS
        raise ConfigError(str(err)) from err


def _exchange(
    env: Mapping[str, str],
    tools: ToolsSettings | None,
    secret: str | None,
    database_url: str | None,
) -> ExchangeSettings | None:
    from .token_exchange import exchange_settings

    try:
        return exchange_settings(env, tools.servers if tools else {}, secret, database_url)
    except ValueError as err:
        raise ConfigError(str(err)) from err


def max_upload_bytes(env: Mapping[str, str]) -> int:
    """MAX_UPLOAD_BYTES: a positive whole number of bytes."""
    raw = env.get("MAX_UPLOAD_BYTES") or str(DEFAULT_MAX_UPLOAD_BYTES)
    match = re.match(rf"[{JS_SPACE}]*([+-]?\d+)", raw)  # Number.parseInt
    if not match or int(match.group(1)) <= 0:
        raise ConfigError(f"MAX_UPLOAD_BYTES must be a number of bytes, not {raw!r}")
    return int(match.group(1))


def _recovery_idle_days(env: Mapping[str, str]) -> int:
    value = (env.get("RECOVERY_IDLE_DAYS") or "").strip()
    if not value:
        return 90
    if not value.isdigit() or int(value) < 1:
        raise ConfigError(f"RECOVERY_IDLE_DAYS must be a whole number of days, not {value!r}")
    return int(value)


def _report_retention_days(env: Mapping[str, str]) -> int:
    """REPORT_RETENTION_DAYS: a whole number of days from 1 to 36500, else startup is refused."""
    value = (env.get("REPORT_RETENTION_DAYS") or "").strip()
    if not value:
        return 90
    if not (value.isascii() and value.isdigit()) or not 1 <= int(value) <= 36500:
        raise ConfigError(
            f"REPORT_RETENTION_DAYS must be a whole number of days from 1 to 36500, not {value!r}"
        )
    return int(value)
