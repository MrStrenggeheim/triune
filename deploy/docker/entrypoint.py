# Modified for Triune.
"""OSS Docker entrypoint for the Triune server.

The shared container image uses SQLite or PostgreSQL for state and
local files or S3-compatible storage for artifacts.

Execution mode: external runners only. The server accepts runner
WebSocket connections at ``/v1/runner/tunnel`` and never spawns
harness subprocesses on its own. Users run ``triune run … --server
<url>`` on their own machine; that runner dials in.

Importing this module has **no side effects**: configuration loading,
DB migrations, store construction, and app building all live inside
``build_app()`` / ``run_migrations()`` / ``main()``. Nothing connects
to a database, reads config, or builds the app until ``main()`` runs —
which the ``if __name__ == "__main__":`` block (i.e. the Docker
``CMD ["python", "/app/entrypoint.py"]``) invokes. This keeps the
module importable for testing / tooling without a live database.

Configuration is via environment variables:

  DATABASE_URL          Required. SQLAlchemy URL. Both PaaS-style URLs
                        (``postgresql://<user>:<password>@host:5432/db``,
                        ``postgres://...``) and the explicit psycopg3
                        form (``postgresql+psycopg://...``) are accepted;
                        the prefix is normalized automatically.
  ARTIFACT_DIR          Directory for the local artifact store.
                        Defaults to ``/data/artifacts`` (the volume
                        mount point used by docker-compose).
  HOST, PORT            Bind address. Default ``0.0.0.0:8000``.
"""

from __future__ import annotations

import logging
import os
import sys
from dataclasses import dataclass
from pathlib import Path
from typing import TYPE_CHECKING, Any

if TYPE_CHECKING:
    from fastapi import FastAPI

    from triune.runtime.caps import RuntimeCaps
    from triune.server.managed_hosts import ManagedSandboxDeployment
    from triune.stores.artifact_store import ArtifactStore

logger = logging.getLogger("triune-docker")

# Defaults live as module-level constants — the Dockerfile and
# docker-compose.yaml both also set these, so the values here just
# document the contract for anyone running entrypoint.py outside the
# image. Source: deploy/docker/Dockerfile (ENV block) and
# deploy/docker/docker-compose.yaml.
_DEFAULT_HOST = "0.0.0.0"
# Pinned to 8000 by design (container/platform convention) — deliberately
# decoupled from the CLI's local-server default (6767 in host/local_server.py).
_DEFAULT_PORT = "8000"
_DEFAULT_ARTIFACT_DIR = "/data/artifacts"


@dataclass(frozen=True)
class _ResolvedConfig:
    """Configuration resolved before migrations and app construction."""

    cfg: dict[str, Any]
    caps: RuntimeCaps
    database_url: str
    artifact_dir: Path
    # When set (an ``s3://bucket[/prefix]`` URI), the artifact store is remote
    # (S3/R2) and ``artifact_dir`` is only a local scratch dir (cookie secret,
    # on-disk cache). ``None`` -> the local filesystem store at ``artifact_dir``.
    artifact_store_uri: str | None
    host: str
    port: int


@dataclass(frozen=True)
class _BuiltApp:
    """The FastAPI app plus resolved bind settings.

    ``_resolve_config`` handles config loading, database URL normalization,
    artifact directory setup, auth defaults, and HOST/PORT resolution before
    migrations run. ``main()`` then runs migrations explicitly and calls
    ``build_app`` to construct the app from that resolved config. Returning
    HOST/PORT with the app keeps the handoff to ``uvicorn.run`` explicit
    without requiring a second config-resolution pass.
    """

    app: FastAPI
    host: str
    port: int


def run_migrations(database_url: str) -> None:
    """Initialize or upgrade the schema at ``database_url``.

    The SQLAlchemy stores refuse to start on a stale schema, so this
    runs before any store boots. The central initializer preserves the
    normal Alembic path for existing backends and uses the safe fresh-schema
    bootstrap for CockroachDB.
    """
    from triune.db.utils import (
        _create_engine,
        _initialize_or_verify_schema,
        normalize_database_url,
    )

    database_url = normalize_database_url(database_url)
    migration_engine = _create_engine(database_url)
    try:
        _initialize_or_verify_schema(migration_engine, database_url)
    finally:
        migration_engine.dispose()


def _resolve_config() -> _ResolvedConfig:
    """Load config and resolve startup settings before migrations run."""

    from triune.db.utils import normalize_database_url
    from triune.server.auth import resolve_auth_source, warn_if_single_user_exposed
    from triune.server.paas_env import detect_base_url, resolve_bind_host
    from triune.server.server_config import (
        ServerConfigError,
        load_server_config,
        resolve_config_path,
    )

    # ── Configuration ────────────────────────────────────────
    # Non-secret settings come from a YAML config file (default
    # <data_dir>/config.yaml, e.g. /data/config.yaml on the volume, or
    # TRIUNE_CONFIG) — the same experience a laptop gets from
    # `triune server -c`. Secrets stay in the environment:
    # DATABASE_URL (carries the password) and the cookie / OIDC secrets.
    config_path = resolve_config_path()
    cfg = load_server_config(config_path) if config_path is not None else {}

    # Containers default to login. Validate both settings before allowing a
    # local user, even if a stale single-user marker came from the parent.
    os.environ.setdefault("TRIUNE_AUTH_ENABLED", "1")
    source = resolve_auth_source()
    caps = _build_runtime_caps(cfg, config_path)
    local = source == "header" and not os.environ.get("TRIUNE_AUTH_PROVIDER", "").strip()
    if local:
        os.environ.setdefault("TRIUNE_LOCAL_SINGLE_USER", "1")
    else:
        os.environ["TRIUNE_LOCAL_SINGLE_USER"] = "0"

    # DATABASE_URL is env-first (compose/PaaS inject it; it's a secret),
    # with `database_uri:` in the config as a fallback for self-managed DBs.
    database_url = os.environ.get("DATABASE_URL") or cfg.get("database_uri")
    if not database_url:
        raise ServerConfigError("Set DATABASE_URL or database_uri in the server config.")
    # Normalize PaaS-style URLs (postgres:// or postgresql://) to the
    # psycopg3 dialect specifier that SQLAlchemy requires.
    database_url = normalize_database_url(database_url)

    # App settings are config-first, env fallback, then the built-in default.
    artifact_dir = Path(
        cfg.get("artifact_location") or os.environ.get("ARTIFACT_DIR") or _DEFAULT_ARTIFACT_DIR
    )
    # resolve_bind_host strips the bracketed IPv6 form some platforms inject
    # ("[::]") and coerces Railway's IPv6 wildcard to IPv4 (its edge is v4-only).
    host = resolve_bind_host(
        cfg.get("host") or os.environ.get("HOST"), os.environ, default=_DEFAULT_HOST
    )
    try:
        port = int(cfg.get("port") or os.environ.get("PORT") or _DEFAULT_PORT)
    except (ValueError, TypeError, OverflowError):
        raise ServerConfigError("Set port or PORT to an integer.") from None
    artifact_dir.mkdir(parents=True, exist_ok=True)

    # Optional remote artifact store (S3 / Cloudflare R2 / MinIO / …). When set,
    # the artifact STORE is remote and durable; artifact_dir stays local for the
    # cookie secret and on-disk cache. Mirrors how DATABASE_URL selects the DB.
    artifact_store_uri = cfg.get("artifact_store_uri") or os.environ.get("TRIUNE_ARTIFACT_URI")
    if artifact_store_uri and not artifact_store_uri.startswith("s3://"):
        raise ServerConfigError("TRIUNE_ARTIFACT_URI or artifact_store_uri must use s3://.")

    # Database and artifact URLs may contain credentials, including in query parameters.
    logger.info(
        "Config: PORT=%d remote_artifacts=%s auth=%s", port, bool(artifact_store_uri), source
    )

    if source == "accounts":
        from triune.server.accounts_secret import load_or_generate_cookie_secret

        # Empty-check, not setdefault: compose passes these as empty strings
        # ("${VAR:-}"), which setdefault would leave in place — defeating the default.
        if not os.environ.get("TRIUNE_ACCOUNTS_COOKIE_SECRET"):
            os.environ["TRIUNE_ACCOUNTS_COOKIE_SECRET"] = load_or_generate_cookie_secret(
                artifact_dir
            )
        if not os.environ.get("TRIUNE_ACCOUNTS_BASE_URL"):
            # Auto-detect the public URL from the PaaS env (Render / Railway /
            # Fly / HF Spaces) so a 1-click deploy needs zero manual config;
            # falls back to the bind address for local / Docker / EC2.
            os.environ["TRIUNE_ACCOUNTS_BASE_URL"] = detect_base_url(
                os.environ, host=host, port=port
            )

    if warn_if_single_user_exposed(host):
        logger.warning(
            "SECURITY: All callers can use the local identity without login. "
            "Keep this container private or set TRIUNE_AUTH_ENABLED=1."
        )

    return _ResolvedConfig(
        cfg=cfg,
        caps=caps,
        database_url=database_url,
        artifact_dir=artifact_dir,
        artifact_store_uri=artifact_store_uri,
        host=host,
        port=port,
    )


def _select_artifact_store(resolved_config: _ResolvedConfig) -> ArtifactStore:
    """
    Pick the artifact store implementation from the resolved config.

    An ``s3://bucket[/prefix]`` ``artifact_store_uri`` selects the remote,
    durable :class:`~triune.stores.artifact_store.s3.S3ArtifactStore` (AWS S3,
    Cloudflare R2, MinIO, …), which survives an ephemeral or multi-replica
    deploy. Otherwise the local-filesystem store at ``artifact_dir`` is used.
    Mirrors how ``DATABASE_URL`` selects the database backend.

    :param resolved_config: The resolved startup configuration.
    :returns: The selected
        :class:`~triune.stores.artifact_store.ArtifactStore`.
    """
    from triune.stores.artifact_store.local import LocalArtifactStore

    if resolved_config.artifact_store_uri:
        from triune.stores.artifact_store.s3 import S3ArtifactStore

        return S3ArtifactStore(resolved_config.artifact_store_uri)
    return LocalArtifactStore(str(resolved_config.artifact_dir))


def _build_runtime_caps(cfg: dict[str, Any], config_path: Path | None) -> RuntimeCaps:
    """Resolve the same routing pair as the CLI before opening the database."""
    import click

    from triune.cli import (
        _build_routing_backends,
        _validate_model_credentials,
        parse_routing_settings,
    )
    from triune.errors import TriuneError
    from triune.runtime.caps import RuntimeCaps
    from triune.server.server_config import ServerConfigError
    from triune.spec import parse_default_policies, parse_server_llm

    if cfg.get("llm") is not None and not isinstance(cfg["llm"], dict):
        raise ServerConfigError("llm must be a mapping.")
    try:
        if config_path is not None:
            _validate_model_credentials(cfg, config_path)
        server_llm = parse_server_llm(cfg.get("llm"))
        settings = parse_routing_settings(cfg.get("routing"))
        backends = _build_routing_backends(cfg, server_llm, settings)
        return RuntimeCaps(
            execution_timeout=_resolve_execution_timeout(cfg),
            default_policies=parse_default_policies(cfg.get("policies")),
            llm=server_llm,
            routing_client=backends.any(),
            routing_backends=backends,
            routing_settings=settings,
        )
    except (click.ClickException, TriuneError, ValueError, TypeError, OverflowError):
        raise ServerConfigError(
            "Invalid server settings. Check model credentials, llm, routing, policies "
            "and execution_timeout."
        ) from None


def _resolve_execution_timeout(cfg: dict[str, Any]) -> int:
    """Return the configured execution limit or the RuntimeCaps default."""
    return int(cfg.get("execution_timeout") or 7200)


def log_capabilities(
    sandbox_config: ManagedSandboxDeployment | None,
    github_config: object | None,
    github_store: object | None,
) -> None:
    """
    Log the same flags ``/v1/info`` exposes, so a missing ``sandbox:``
    block or GitHub App env shows up in pod logs without curling.

    Reads ``sandbox_config.default.provider``, not ``.provider``:
    :class:`ManagedSandboxDeployment` wraps one config PER PROVIDER and has
    no ``provider`` of its own, so the bare attribute raises
    ``AttributeError`` and kills the server at boot. Split out of
    :func:`build_app` so the expression is reachable from a test without
    standing up a database.

    :param sandbox_config: The resolved sandbox deployment, or ``None``.
    :param github_config: The GitHub App config, or ``None``.
    :param github_store: The GitHub connection store, or ``None``.
    """
    managed = sandbox_config is not None and sandbox_config.managed_launch_supported
    logger.info(
        "Capabilities: managed_sandboxes=%s provider=%s github_app=%s",
        managed,
        sandbox_config.default.provider if managed and sandbox_config else None,
        github_config is not None and github_store is not None,
    )


def build_app(resolved_config: _ResolvedConfig | None = None) -> _BuiltApp:
    """Resolve config if needed, wire the stores, and build the app.

    This function intentionally does not run migrations; ``main()`` runs
    them explicitly after config resolution and before store construction.
    """
    from triune.server.app import create_app
    from triune.server.server_config import config_str_list

    if resolved_config is None:
        resolved_config = _resolve_config()

    cfg = resolved_config.cfg
    database_url = resolved_config.database_url
    artifact_dir = resolved_config.artifact_dir

    # ── Stores ───────────────────────────────────────────────

    from triune.runtime import init as init_runtime
    from triune.runtime import telemetry
    from triune.runtime.agent_cache import AgentCache
    from triune.server.managed_hosts import parse_sandbox_config
    from triune.stores.agent_store.sqlalchemy_store import SqlAlchemyAgentStore
    from triune.stores.comment_store.sqlalchemy_store import (
        SqlAlchemyCommentStore,
    )
    from triune.stores.conversation_store.sqlalchemy_store import (
        SqlAlchemyConversationStore,
    )
    from triune.stores.file_store.sqlalchemy_store import SqlAlchemyFileStore
    from triune.stores.host_store import HostStore
    from triune.stores.permission_store.sqlalchemy_store import (
        SqlAlchemyPermissionStore,
    )
    from triune.stores.policy_store.sqlalchemy_store import SqlAlchemyPolicyStore
    from triune.stores.project_store.sqlalchemy_store import SqlAlchemyProjectStore
    from triune.stores.scheduled_task_store.sqlalchemy_store import (
        SqlAlchemyScheduledTaskStore,
    )

    telemetry.init()

    agent_store = SqlAlchemyAgentStore(database_url)
    file_store = SqlAlchemyFileStore(database_url)
    conversation_store = SqlAlchemyConversationStore(database_url)
    comment_store = SqlAlchemyCommentStore(database_url)
    permission_store = SqlAlchemyPermissionStore(database_url)
    host_store = HostStore(database_url)
    policy_store = SqlAlchemyPolicyStore(database_url)
    scheduled_task_store = SqlAlchemyScheduledTaskStore(database_url)
    project_store = SqlAlchemyProjectStore(database_url)
    # Fail startup loud on a malformed `sandbox:` section (an operator
    # typo should not surface as a runtime 502 on the first managed
    # session); the startup catch-all below logs it.
    sandbox_config = parse_sandbox_config(cfg.get("sandbox"))
    artifact_store = _select_artifact_store(resolved_config)

    agent_cache = AgentCache(
        artifact_store=artifact_store,
        cache_dir=artifact_dir / ".cache",
    )

    init_runtime(
        agent_cache=agent_cache,
        caps=resolved_config.caps,
        agent_store=agent_store,
        file_store=file_store,
        conversation_store=conversation_store,
        artifact_store=artifact_store,
        comment_store=comment_store,
        policy_store=policy_store,
    )

    # Build the auth provider from the live env (header/oidc/accounts).
    # Accounts mode also needs an AccountStore explicitly wired — the
    # entrypoint constructs it here rather than letting create_app do
    # so internally, so this same code path can opt out by passing
    # None for non-accounts deploys (matching the structural
    # contract used on the hosted product).
    from triune.server.auth import UnifiedAuthProvider as _UAP
    from triune.server.auth import create_auth_provider

    auth_provider = create_auth_provider()
    account_store = None
    if isinstance(auth_provider, _UAP) and auth_provider._source == "accounts":
        from triune.server.accounts_store import SqlAlchemyAccountStore

        account_store = SqlAlchemyAccountStore(database_url)

    # GitHub App: same env-driven wiring as `triune server`
    # (triune/cli.py). Without these kwargs the Docker image silently
    # leaves Connect GitHub disabled even when the TRIUNE_GITHUB_APP_*
    # env vars are set.
    from triune.server.github_app import GitHubAppConfig

    github_config = GitHubAppConfig.from_env()
    github_store = None
    if github_config is not None:
        from triune.stores.credential_store import build_secret_cipher

        cipher = build_secret_cipher()
        if cipher is None:
            logger.error(
                "GitHub App is configured but disabled: set TRIUNE_CREDENTIAL_ENC_KEY "
                "(the credential store's encryption key) to enable it."
            )
        else:
            from triune.connections.github import GithubConnectionStore

            github_store = GithubConnectionStore(database_url, cipher)

    app = create_app(
        agent_store=agent_store,
        file_store=file_store,
        conversation_store=conversation_store,
        artifact_store=artifact_store,
        agent_cache=agent_cache,
        comment_store=comment_store,
        permission_store=permission_store,
        policy_store=policy_store,
        host_store=host_store,
        scheduled_task_store=scheduled_task_store,
        project_store=project_store,
        auth_provider=auth_provider,
        account_store=account_store,
        # Non-secret auth settings from the config file (admins are the
        # canonical, declarative roster; allowed_domains gates OIDC). Both
        # union with their runtime-editable files under <data_dir>.
        admins=config_str_list(cfg.get("admins")),
        allowed_domains=config_str_list(cfg.get("allowed_domains")),
        sandbox_config=sandbox_config,
        server_config=cfg,
        github_config=github_config,
        github_store=github_store,
    )

    log_capabilities(sandbox_config, github_config, github_store)

    return _BuiltApp(app=app, host=resolved_config.host, port=resolved_config.port)


def main() -> None:
    """Boot the server: build the app and hand it to uvicorn.

    Wraps the whole boot in the startup catch-all so any failure
    (config, migrations, store wiring) lands in the container logs and
    the process holds open briefly for log capture before exiting
    non-zero — the orchestrator then restarts us.
    """
    from triune.server.auth import AuthConfigurationError
    from triune.server.server_config import ServerConfigError

    stage = "configuration"
    try:
        resolved_config = _resolve_config()

        # ── Migrations ───────────────────────────────────────────
        # Alembic upgrade runs before the stores boot — the SQLAlchemy
        # stores refuse to start on a stale schema.
        stage = "database migration"
        run_migrations(resolved_config.database_url)

        stage = "application setup"
        resolved = build_app(resolved_config)

        import uvicorn

        from triune.server.graceful_shutdown import SERVER_GRACEFUL_SHUTDOWN_TIMEOUT_S, serve
        from triune.util.tunnel_limits import uvicorn_tunnel_kwargs

        stage = "server startup"
        logger.info("Starting triune server on port %d", resolved.port)
        config = uvicorn.Config(
            resolved.app,
            host=resolved.host,
            port=resolved.port,
            # This image serves external runners only, so every session rides a
            # tunnel: without the keepalive budget uvicorn's 20 s default closes
            # a busy-but-healthy one with 1011 after a client-path stall.
            **uvicorn_tunnel_kwargs(),
            # Bound the graceful wait and drain SSE streams so a held session
            # stream can't keep the container alive until the orchestrator
            # SIGKILLs it. Matches `triune server`.
            timeout_graceful_shutdown=SERVER_GRACEFUL_SHUTDOWN_TIMEOUT_S,
        )
        serve(config)
    except Exception as exc:  # noqa: BLE001 — contain startup failures at the process boundary
        # Third-party errors and chained exceptions can include credentials or raw YAML.
        detail = (
            str(exc)
            if isinstance(exc, (ServerConfigError, AuthConfigurationError))
            else type(exc).__name__
        )
        logger.error("FATAL: triune server failed during %s. %s", stage, detail)
        # Keep the process alive briefly so the container log capture has time
        # to flush before the orchestrator restarts us.
        import time  # deferred — keeps module inert

        time.sleep(30)
        sys.exit(1)


if __name__ == "__main__":
    logging.basicConfig(level=logging.INFO, stream=sys.stderr, force=True)
    main()
