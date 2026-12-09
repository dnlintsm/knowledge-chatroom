from __future__ import annotations

import pytest

from api.config import DEFAULT_MIGRATIONS_DIR, ConfigError, auth_secret, settings_from_env

SECRET = "0123456789abcdef0123456789abcdef"


def test_defaults_put_this_server_where_the_app_looks():
    settings = settings_from_env({"AUTH_MODE": "local"})
    assert (settings.host, settings.port) == ("127.0.0.1", 8000)
    assert settings.tools is not None and settings.tools.servers == {}
    assert settings.database_url is None and settings.auth_secret is None
    assert (DEFAULT_MIGRATIONS_DIR / "001_init.sql").exists() or any(
        DEFAULT_MIGRATIONS_DIR.glob("001_*.sql")
    )
    # A leftover TS_AGENT_URL from an older release changes nothing: /tools is still served here.
    old = settings_from_env({"AUTH_MODE": "local", "TS_AGENT_URL": "http://agent:8000/"})
    assert old.tools is not None and old.tools.servers == {}


def test_login_follows_the_typescript_rules():
    assert auth_secret({"AUTH_SECRET": SECRET}) == SECRET
    assert auth_secret({"AUTH_MODE": "oidc", "AUTH_SECRET": SECRET}) == SECRET
    assert auth_secret({"AUTH_MODE": "local"}) is None
    for env in (
        {"AUTH_MODE": "oidc"},
        {"AUTH_MODE": "local", "AUTH_SECRET": SECRET},
        {"AUTH_SECRET": "short"},
        {"AUTH_MODE": "maybe"},
        # Neither set: refused everywhere, not only in production.
        {},
        {"NODE_ENV": "development"},
        {"AUTH_SECRET": ""},
    ):
        with pytest.raises(ConfigError):
            auth_secret(env)
    with pytest.raises(ConfigError):
        settings_from_env({"AUTH_MODE": "local", "API_PY_PORT": "eighty"})


def test_the_blob_store_reads_the_typescript_settings():
    s3 = settings_from_env({"AUTH_MODE": "local"}).s3
    assert s3 is not None
    assert (s3.endpoint, s3.region, s3.bucket, s3.force_path_style, s3.public_url) == (
        None,
        "us-east-1",
        "knowledge",
        True,
        None,
    )
    env = {
        "AUTH_MODE": "local",
        "S3_ENDPOINT": "http://s3:8333",
        "S3_FORCE_PATH_STYLE": "false",
        "S3_PUBLIC_URL": "https://files.example",
    }
    s3 = settings_from_env(env).s3
    assert s3 is not None and (s3.endpoint, s3.force_path_style, s3.public_url) == (
        "http://s3:8333",
        False,
        "https://files.example",
    )
    assert settings_from_env({"AUTH_MODE": "local"}).max_upload_bytes == 50 * 1024 * 1024
    # Number.parseInt, as the TypeScript server reads it.
    assert (
        settings_from_env(
            {"AUTH_MODE": "local", "MAX_UPLOAD_BYTES": " 1048576 bytes"}
        ).max_upload_bytes
        == 1048576
    )
    for bad in ("lots", "0", "-5"):
        with pytest.raises(ConfigError):
            settings_from_env({"AUTH_MODE": "local", "MAX_UPLOAD_BYTES": bad})


def test_row_security_is_optional_unless_required():
    base = {"AUTH_MODE": "local"}
    assert settings_from_env(base).row_security_required is False
    assert settings_from_env({**base, "ROW_SECURITY": "optional"}).row_security_required is False
    assert settings_from_env({**base, "ROW_SECURITY": " Required "}).row_security_required is True
    with pytest.raises(ConfigError, match="ROW_SECURITY must be required or optional"):
        settings_from_env({**base, "ROW_SECURITY": "on"})


def test_a_row_security_role_of_the_admins_is_required():
    base = {"AUTH_MODE": "local"}
    default = settings_from_env(base)
    assert (default.row_security_role, default.row_security_required) == ("knowledge_user", False)
    theirs = settings_from_env({**base, "ROW_SECURITY_ROLE": " app_files_rw "})
    assert (theirs.row_security_role, theirs.row_security_required) == ("app_files_rw", True)
    named = settings_from_env({**base, "ROW_SECURITY_ROLE": "knowledge_user"})
    assert named.row_security_required is False
    for bad in ("App_RW", "rw; DROP TABLE nodes", "1rw", "x" * 64):
        with pytest.raises(ConfigError, match="ROW_SECURITY_ROLE must be a role name"):
            settings_from_env({**base, "ROW_SECURITY_ROLE": bad})
