# Modified for Triune.
"""Guard: importing the OSS Docker entrypoint has no side effects.

The Docker image runs ``python /app/entrypoint.py`` (see
``deploy/docker/Dockerfile``), so all of the boot work — config load,
Alembic migrations, store construction, ``create_app`` — lives behind
``main()`` and must not fire at import time. This test enforces that:
the module must import cleanly with ``DATABASE_URL`` unset and without
ever touching the database (``sqlalchemy.create_engine`` is wired to
blow up if called during import).
"""

from __future__ import annotations

import importlib
import logging
import os
import sys
import time
from pathlib import Path
from typing import NoReturn
from unittest.mock import AsyncMock, MagicMock

import pytest
import yaml
from starlette.requests import HTTPConnection

from triune.stores.artifact_store.local import LocalArtifactStore
from triune.stores.artifact_store.s3 import S3ArtifactStore

_ENTRYPOINT_MODULE = "deploy.docker.entrypoint"
_BOOT_MODULES = (
    "fastapi",
    "triune.db.utils",
    "triune.runtime",
    "triune.server.app",
    "triune.server.server_config",
    "triune.stores.agent_store.sqlalchemy_store",
    "triune.stores.artifact_store.local",
    "uvicorn",
)


@pytest.fixture
def _fresh_entrypoint_import(monkeypatch: pytest.MonkeyPatch) -> list[str]:
    """Force a from-scratch import of the entrypoint, DB-unset.

    Drops any cached copy of the module, clears ``DATABASE_URL`` so the
    import can't lean on an ambient one, and trip-wires
    ``sqlalchemy.create_engine`` so any import-time DB access fails the
    test loudly rather than silently connecting.
    """
    monkeypatch.delenv("DATABASE_URL", raising=False)
    monkeypatch.delitem(sys.modules, _ENTRYPOINT_MODULE, raising=False)
    for module_name in _BOOT_MODULES:
        monkeypatch.delitem(sys.modules, module_name, raising=False)

    import sqlalchemy

    create_engine_calls: list[str] = []

    def _no_engine_at_import(*args: object, **kwargs: object) -> NoReturn:
        create_engine_calls.append(repr((args, kwargs)))
        raise AssertionError(
            "sqlalchemy.create_engine() must not be called while importing "
            f"{_ENTRYPOINT_MODULE} — DB work belongs in main()/build_app()."
        )

    monkeypatch.setattr(sqlalchemy, "create_engine", _no_engine_at_import)
    return create_engine_calls


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-8249298ab5e85d"
)
def test_entrypoint_imports_without_side_effects(
    _fresh_entrypoint_import: list[str],
) -> None:
    # Importing must not raise (the old module-level code raised
    # RuntimeError here because DATABASE_URL was unset) and must not
    # have created an engine (the monkeypatched create_engine would
    # have raised AssertionError).
    module = importlib.import_module(_ENTRYPOINT_MODULE)

    # The boot entry points exist and the module is inert until called.
    assert callable(module.main)
    assert callable(module.build_app)
    assert callable(module.run_migrations)
    # No app was built at import time.
    assert not hasattr(module, "app")
    assert _fresh_entrypoint_import == []
    # Config, migrations, runtime/store wiring, and create_app all stay behind
    # build_app()/main() rather than being imported or executed at module import.
    for module_name in _BOOT_MODULES:
        assert module_name not in sys.modules


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-096264d0680435"
)
def test_run_migrations_uses_central_schema_initializer(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from deploy.docker.entrypoint import run_migrations
    from triune.db import utils

    engine = MagicMock()
    create_engine = MagicMock(return_value=engine)
    initialize = MagicMock()
    monkeypatch.setattr(utils, "_create_engine", create_engine)
    monkeypatch.setattr(utils, "_initialize_or_verify_schema", initialize)

    run_migrations("cockroachdb://root@db/triune")

    normalized = "cockroachdb+psycopg://root@db/triune"
    create_engine.assert_called_once_with(normalized)
    initialize.assert_called_once_with(engine, normalized)
    engine.dispose.assert_called_once_with()


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-f7dd086369f21c"
)
def test_run_migrations_preserves_sqlite_startup(tmp_path: Path) -> None:
    from sqlalchemy import create_engine

    from deploy.docker.entrypoint import run_migrations
    from triune.db.utils import _get_current_db_revision, _get_head_db_revision

    database_url = f"sqlite:///{tmp_path / 'entrypoint.db'}"
    run_migrations(database_url)

    engine = create_engine(database_url)
    try:
        assert _get_current_db_revision(engine) == _get_head_db_revision(database_url)
    finally:
        engine.dispose()


# ── artifact-store resolution + selection ────────────────────────────────
# TRIUNE_ARTIFACT_URI=s3://… selects the remote S3ArtifactStore (durable on an
# ephemeral/multi-replica deploy); anything else falls back to local. The URI is
# validated up front (must be s3://), mirroring how DATABASE_URL picks the DB.


@pytest.fixture
def _entrypoint_env(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    """Minimal env for ``_resolve_config``: a DB URL and a tmp artifact dir,
    auth disabled so it doesn't mint accounts secrets, and no ambient
    artifact-store URI (each test sets it as needed)."""
    # Point config at an empty file so the resolver doesn't read the developer's
    # ambient ~/.triune/config.yaml (keeps the test hermetic; CI has none).
    config_file = tmp_path / "config.yaml"
    config_file.write_text("{}\n")
    monkeypatch.setenv("TRIUNE_CONFIG", str(config_file))
    monkeypatch.setenv("DATABASE_URL", "postgresql://u:p@localhost:5432/triune")
    monkeypatch.setenv("ARTIFACT_DIR", str(tmp_path / "artifacts"))
    monkeypatch.setenv("TRIUNE_AUTH_ENABLED", "0")
    monkeypatch.setenv("TRIUNE_AUTH_PROVIDER", "")
    for name in list(os.environ):
        if name.startswith(("TRIUNE_ACCOUNTS_", "TRIUNE_OIDC_")):
            monkeypatch.delenv(name)
    # Restore the entrypoint's direct writes even when the marker was initially absent.
    monkeypatch.setenv("TRIUNE_LOCAL_SINGLE_USER", "0")
    monkeypatch.delenv("TRIUNE_LOCAL_SINGLE_USER")
    monkeypatch.setenv("TRIUNE_ACCOUNTS_COOKIE_SECRET", "aa" * 32)
    monkeypatch.setenv("TRIUNE_ACCOUNTS_BASE_URL", "https://accounts.invalid")
    monkeypatch.delenv("TRIUNE_ARTIFACT_URI", raising=False)


@pytest.mark.parametrize(
    ("switch", "provider", "issuer", "expected", "single_user"),
    [
        (None, "", "", "accounts", False),
        (None, "", "https://id.invalid", "oidc", False),
        ("yes", "", "", "accounts", False),
        (" TRUE ", "", "https://id.invalid", "oidc", False),
        ("1", "header", "", "header", False),
        ("0", "header", "", "header", False),
        ("0", "accounts", "", "accounts", False),
        ("0", "oidc", "https://id.invalid", "oidc", False),
        ("0", "", "", "header", True),
        (" FALSE ", "", "", "header", True),
        ("no", "", "", "header", True),
    ],
)
def test_docker_auth_selection(
    _entrypoint_env: None,
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
    switch: str | None,
    provider: str,
    issuer: str,
    expected: str,
    single_user: bool,
) -> None:
    from deploy.docker.entrypoint import _resolve_config
    from triune.server.auth import (
        auth_mode,
        create_auth_provider,
        local_single_user_enabled,
        resolve_auth_source,
    )

    if switch is None:
        monkeypatch.delenv("TRIUNE_AUTH_ENABLED")
    else:
        monkeypatch.setenv("TRIUNE_AUTH_ENABLED", switch)
    monkeypatch.setenv("TRIUNE_AUTH_PROVIDER", provider)
    monkeypatch.setenv("TRIUNE_OIDC_ISSUER", issuer)
    if issuer:
        monkeypatch.setenv("TRIUNE_OIDC_CLIENT_ID", "fixture")
        monkeypatch.setenv("TRIUNE_OIDC_TOKEN_ENDPOINT_AUTH_METHOD", "none")
        monkeypatch.setenv("TRIUNE_OIDC_REDIRECT_URI", "https://app.invalid/auth/callback")
        monkeypatch.setenv("TRIUNE_OIDC_COOKIE_SECRET", "bb" * 32)
        monkeypatch.setenv("TRIUNE_OIDC_AUTHORIZATION_ENDPOINT", f"{issuer}/authorize")
        monkeypatch.setenv("TRIUNE_OIDC_TOKEN_ENDPOINT", f"{issuer}/token")
        monkeypatch.setenv("TRIUNE_OIDC_JWKS_URI", f"{issuer}/keys")
    if not single_user:
        monkeypatch.setenv("TRIUNE_LOCAL_SINGLE_USER", "1")
    monkeypatch.setenv("HOST", "0.0.0.0")
    _resolve_config()
    assert resolve_auth_source() == expected
    assert local_single_user_enabled() is single_user
    assert ("without login" in caplog.text) is single_user
    auth = create_auth_provider()
    assert auth_mode(auth) == expected
    if expected == "header":
        request = HTTPConnection({"type": "http", "headers": []})
        assert auth.get_user_id(request) == ("local" if single_user else None)


def test_compose_trusted_identity(_entrypoint_env: None, monkeypatch: pytest.MonkeyPatch) -> None:
    from deploy.docker.entrypoint import _resolve_config
    from triune.server.auth import create_auth_provider

    compose = Path(__file__).parents[2] / "deploy/docker/docker-compose.yaml"
    service = yaml.safe_load(compose.read_text())["services"]["triune"]
    env = service["environment"]
    assert env["TRIUNE_AUTH_ENABLED"] == "${TRIUNE_AUTH_ENABLED-1}"
    assert env["TRIUNE_CONFIG"] is None
    assert env["TRIUNE_AUTH_HEADER"] == "${TRIUNE_AUTH_HEADER:-X-Forwarded-Email}"
    assert env["TRIUNE_AUTH_HEADER_STRIP_PREFIX"] == "${TRIUNE_AUTH_HEADER_STRIP_PREFIX:-}"
    assert service["ports"] == ["${TRIUNE_PUBLISH_HOST:-127.0.0.1}:${TRIUNE_PORT:-8000}:8000"]
    monkeypatch.setenv("TRIUNE_AUTH_PROVIDER", "header")
    monkeypatch.setenv("TRIUNE_AUTH_HEADER", "X-Proxy-User")
    monkeypatch.setenv("TRIUNE_AUTH_HEADER_STRIP_PREFIX", "fixture:")
    _resolve_config()
    provider = create_auth_provider()
    headers = [(b"x-forwarded-email", b"untrusted@outside.invalid")]
    assert provider.get_user_id(HTTPConnection({"type": "http", "headers": headers})) is None
    headers.append((b"x-proxy-user", b"fixture:member@fixture.invalid"))
    request = HTTPConnection({"type": "websocket", "headers": headers})
    assert provider.get_user_id(request) == "member@fixture.invalid"


@pytest.mark.parametrize(
    "fault", ["blank", "on", "provider", "missing", "yaml", "routing", "migration"]
)
def test_failed_boot_keeps_credentials_private(
    _entrypoint_env: None,
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
    fault: str,
) -> None:
    from deploy.docker import entrypoint

    caplog.set_level(logging.INFO)
    path = Path(os.environ["TRIUNE_CONFIG"])
    secret = "synthetic-private-value"
    monkeypatch.setenv("DATABASE_URL", f"postgresql://u:p@db.invalid/db?token={secret}")
    monkeypatch.setenv("TRIUNE_ARTIFACT_URI", f"s3://fixture/{secret}")
    monkeypatch.setenv("TRIUNE_OIDC_ISSUER", "https://id.invalid")
    if fault in ("blank", "on"):
        monkeypatch.setenv("TRIUNE_AUTH_ENABLED", "" if fault == "blank" else "on")
    elif fault == "provider":
        monkeypatch.setenv("TRIUNE_AUTH_PROVIDER", secret)
    elif fault == "missing":
        monkeypatch.setenv("TRIUNE_CONFIG", str(path.with_name("missing.yaml")))
    elif fault == "yaml":
        path.write_text(f"secret: ]{secret}\n")
    elif fault == "routing":
        path.write_text(f"routing: {{provider: {secret}}}\n")
    original = path.read_bytes()
    migrate = MagicMock(side_effect=RuntimeError(secret))
    monkeypatch.setattr(entrypoint, "run_migrations", migrate)
    monkeypatch.setattr(time, "sleep", MagicMock())
    with pytest.raises(SystemExit) as exited:
        entrypoint.main()
    assert exited.value.code == 1
    assert path.read_bytes() == original
    assert secret not in caplog.text
    if fault == "migration":
        migrate.assert_called_once()
        assert "database migration" in caplog.text
    else:
        migrate.assert_not_called()
        assert "configuration" in caplog.text
        assert "TRIUNE_LOCAL_SINGLE_USER" not in os.environ
    if fault == "yaml":
        assert str(path) in caplog.text and "line 1" in caplog.text


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-80728ec1b01af3"
)
def test_resolve_config_captures_s3_artifact_uri(
    _entrypoint_env: None, monkeypatch: pytest.MonkeyPatch
) -> None:
    from deploy.docker.entrypoint import _resolve_config

    monkeypatch.setenv("TRIUNE_ARTIFACT_URI", "s3://my-bucket/artifacts")
    assert _resolve_config().artifact_store_uri == "s3://my-bucket/artifacts"


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-c5eda9ec94c933"
)
def test_resolve_config_defaults_to_no_remote_store(_entrypoint_env: None) -> None:
    from deploy.docker.entrypoint import _resolve_config

    assert _resolve_config().artifact_store_uri is None


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-7c627eaa58efac"
)
def test_resolve_config_rejects_non_s3_artifact_uri(
    _entrypoint_env: None, monkeypatch: pytest.MonkeyPatch
) -> None:
    from deploy.docker.entrypoint import _resolve_config

    monkeypatch.setenv("TRIUNE_ARTIFACT_URI", "gs://my-bucket")
    with pytest.raises(RuntimeError, match="s3://"):
        _resolve_config()


@pytest.mark.parametrize(
    ("artifact_store_uri", "expected_type"),
    [
        ("s3://my-bucket/artifacts", S3ArtifactStore),
        (None, LocalArtifactStore),
    ],
)
@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-414c2d1c52c759"
)
def test_select_artifact_store(
    tmp_path: Path,
    artifact_store_uri: str | None,
    expected_type: type,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from deploy.docker.entrypoint import _ResolvedConfig, _select_artifact_store
    from triune.runtime.caps import RuntimeCaps
    from triune.stores.artifact_store import s3

    monkeypatch.setattr(s3, "_make_client", MagicMock())
    resolved = _ResolvedConfig(
        cfg={},
        caps=RuntimeCaps(),
        database_url="postgresql://u:p@localhost/triune",
        artifact_dir=tmp_path,
        artifact_store_uri=artifact_store_uri,
        host="0.0.0.0",
        port=8000,
    )
    assert isinstance(_select_artifact_store(resolved), expected_type)


# ── routing wiring ────────────────────────────────────────────────────────
# A Docker deploy must honour its own `routing:` block rather than running on
# all-default knobs, so the settings that reach RuntimeCaps are the parsed ones.


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-6d2376f0b9b503"
)
def test_build_routing_carries_the_configured_settings() -> None:
    from deploy.docker.entrypoint import _build_runtime_caps

    cfg = {
        "routing": {
            "provider": "external",
            "base_url": "https://router.example.test/v1",
            "router_name": "task_v1",
            "model_prefix": ["internal-", "public."],
        }
    }
    caps = _build_runtime_caps(cfg, None)
    client, settings = caps.routing_client, caps.routing_settings

    assert settings.model_prefixes == ("internal-", "public.")
    assert client is not None
    assert client._model_prefixes == ["internal-", "public."]


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-65ffac16a202dc"
)
def test_build_routing_defaults_without_a_routing_block() -> None:
    from deploy.docker.entrypoint import _build_runtime_caps
    from triune.server.smart_routing import RoutingSettings

    caps = _build_runtime_caps({}, None)
    assert caps.routing_client is None
    assert caps.routing_settings == RoutingSettings()


@pytest.mark.parametrize(
    ("provider", "has_llm", "external", "judge"),
    [
        ("none", True, False, False),
        ("judge", True, False, True),
        ("external", False, True, False),
        ("external", True, True, True),
    ],
)
async def test_docker_routing_backends(
    monkeypatch: pytest.MonkeyPatch, provider: str, has_llm: bool, external: bool, judge: bool
) -> None:
    from deploy.docker.entrypoint import _build_runtime_caps
    from triune import cli
    from triune.server.routing_backend import route_with_fallback, routing_sources

    local_client = MagicMock(route=AsyncMock())
    external_client = MagicMock(permanently_unavailable=False, route=AsyncMock(return_value=None))
    build_local = MagicMock(return_value=local_client if has_llm else None)
    build_external = MagicMock(return_value=external_client)
    monkeypatch.setattr(cli, "_build_local_llm_routing_client", build_local)
    monkeypatch.setattr(cli, "_build_external_routing_client", build_external)
    cfg = {
        "llm": {"model": "fixture"} if has_llm else None,
        "routing": {"provider": provider},
    }
    caps = _build_runtime_caps(cfg, None)
    assert (caps.llm is not None) is has_llm
    assert routing_sources(caps) == {"external": external, "oss": judge}
    assert caps.routing_backends is not None
    assert caps.routing_client is caps.routing_backends.any()
    result = await route_with_fallback(caps.routing_backends, "fixture", {})
    assert external_client.route.await_count == int(external)
    assert local_client.route.await_count == int(judge)
    if provider == "none":
        assert result is None and caps.routing_client is None
        build_local.assert_not_called()
        build_external.assert_not_called()


@pytest.mark.parametrize(
    ("cfg", "expected_timeout"),
    [
        ({"execution_timeout": 86_400}, 86_400),
        ({}, 7_200),
    ],
)
@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-368decb0074c2a"
)
def test_resolve_execution_timeout(cfg: dict[str, int], expected_timeout: int) -> None:
    from deploy.docker.entrypoint import _resolve_execution_timeout

    assert _resolve_execution_timeout(cfg) == expected_timeout
