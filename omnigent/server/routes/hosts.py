# Modified for Triune.
"""REST API routes for hosts (``/v1/hosts``).

Provides endpoints for listing connected hosts and launching
runners on them. The Web UI uses these to let users pick a host
for a new session and trigger runner spawning.

Per ``designs/DAEMON_API.md``, host registration is persisted in
the ``hosts`` DB table, which is the cross-replica source of
truth for ``status``. The in-memory ``HostRegistry`` is
per-replica and is used here only when a route needs the live
``HostConnection`` on the current replica (e.g. proxying a
``host.list_dir`` frame). The list/get endpoints answer purely
from the DB so a host connected to replica B reads back as
``"online"`` from replica A.
"""

from __future__ import annotations

import asyncio
import contextlib
import logging
import re
import secrets
import uuid
import weakref
from datetime import UTC, datetime
from typing import Annotated, Any, Literal, cast

import anyio
from fastapi import APIRouter, HTTPException, Query, Request, Response, WebSocket
from pydantic import BaseModel, ConfigDict, StrictBool, StringConstraints, model_validator

from omnigent.db.account_authority import account_generation
from omnigent.db.utils import now_epoch
from omnigent.debug_logging import (
    add_audit_attrs,
    debug_event,
    set_current_runner_id,
    set_current_session_id,
)
from omnigent.entities import Conversation
from omnigent.errors import ErrorCode, OmnigentError
from omnigent.harness_aliases import canonicalize_harness
from omnigent.harness_availability import HarnessAvailability
from omnigent.host.frames import (
    CAP_CLAUDE_LOGIN_TERMINAL,
    CAP_GUIDED_CLI_LOGIN,
    CAP_HARNESS_ACCOUNTS,
    CAP_HARNESS_LOGIN_TERMINAL,
    CAP_HARNESS_UPDATE,
    CAP_MANAGED_CLI_PREFIX,
    CAP_REFRESH_HARNESSES,
    CAP_VENDOR_INSTALLERS,
    HARNESS_NOT_CONFIGURED_ERROR_CODE,
    WORKSPACE_MISSING_ERROR_CODE,
    HostCreateDirFrame,
    HostDetectCredentialsFrame,
    HostInstallHarnessFrame,
    HostLaunchRunnerFrame,
    HostListDirFrame,
    HostRefreshHarnessesFrame,
    HostStoreSecretFrame,
    HostTerminalRequestFrame,
    classify_launch_refusal,
    encode_host_frame,
    optional_str_bool_map,
    workspace_missing_message,
)
from omnigent.onboarding.harness_install import (
    MANAGED_HARNESS_BINARIES,
    UI_LOGIN_COMMANDS,
    VENDOR_INSTALL_KEYS,
    ui_credential_configurable_harnesses,
    ui_install_key,
    ui_installable_harnesses,
)
from omnigent.runner.identity import token_bound_runner_id
from omnigent.runtime.agent_cache import AgentCache
from omnigent.server.auth import RESERVED_USER_LOCAL, AuthProvider
from omnigent.server.feature_flags import Feature, FeatureFlags, resolve_feature_flags
from omnigent.server.host_registry import (
    HARNESS_ACCOUNT_HARNESSES,
    HARNESS_ACCOUNT_ID_PATTERN,
    HostConnection,
    HostRegistry,
)
from omnigent.server.routes._auth_helpers import require_user
from omnigent.server.routes._host_launch import (
    LAUNCH_TIMEOUT_ENV_VAR,
    HostLaunchTarget,
    host_absent_error,
    resolve_host_launch,
    resolve_launch_timeout_s,
)
from omnigent.server.routes._workspace_validation import (
    _is_windows_absolute_path,
    restore_host_filesystem_url_path,
)
from omnigent.server.routes.sessions import announce_hosts_changed
from omnigent.server.routes.workbench_terminals import relay_host_terminal
from omnigent.server.schemas import SessionGitOptions
from omnigent.server.workbench_terminal_service import request_host_terminal
from omnigent.stores import AgentStore, ConversationStore
from omnigent.stores.harness_identity_store import Harness, IdentityList, Profile
from omnigent.stores.host_store import Host, HostStore, host_is_live
from omnigent.stores.permission_store import PermissionStore

_logger = logging.getLogger(__name__)


class RenameHostRequest(BaseModel):
    name: Annotated[
        str,
        StringConstraints(
            strip_whitespace=True, min_length=1, max_length=64, pattern=r"^[^\x00-\x1f\x7f]+$"
        ),
    ]


AccountName = Annotated[
    str,
    StringConstraints(
        strip_whitespace=True, min_length=1, max_length=64, pattern=r"^[^\x00-\x1f\x7f]+$"
    ),
]
ProfileId = Annotated[str, StringConstraints(pattern=rf"^{HARNESS_ACCOUNT_ID_PATTERN}$")]


class CreateHarnessAccountRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    name: AccountName


class LogoutHarnessAccountRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    confirm: StrictBool


class LinkProfileRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    host_id: ProfileId
    account_id: ProfileId | None


class CreateIdentityRequest(LinkProfileRequest):
    harness: Harness
    name: AccountName


class UpdateIdentityRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    name: AccountName | None = None
    preferred: StrictBool | None = None

    @model_validator(mode="after")
    def validate_changes(self) -> UpdateIdentityRequest:
        if not self.model_fields_set or None in self.model_dump(exclude_unset=True).values():
            raise ValueError("Supply a name or preference")
        return self


class HostHarnessAccount(BaseModel):
    id: str
    name: str
    signed_in: bool | None = None


class HostSummary(BaseModel):
    host_id: str
    name: str
    owner: str
    status: Literal["online", "offline"]
    last_seen_at: datetime | None = None
    version: str | None = None
    os: str | None = None
    arch: str | None = None
    sandbox_provider: str | None
    configured_harnesses: dict[str, HarnessAvailability] | None
    gateway_inference: dict[str, bool] | None
    interactive_shells: list[str] | None
    login_harnesses: list[str]
    managed_harnesses: list[str]
    vendor_installers: bool
    harness_update: bool
    harness_accounts: bool = False


class HostDetail(HostSummary):
    runners: list[dict[str, Any]]


# Managed `/hosts/{host_id}` requests are slice-keyed to the host-owning replica;
# self-hosted servers are single-replica. The database CAS remains the fallback.
# custom-lint: disable-next=workspace-scoped-cache -- lock; collision only serializes
_runner_launch_locks: weakref.WeakValueDictionary[str, asyncio.Lock] = (
    weakref.WeakValueDictionary()
)
# custom-lint: disable-next=workspace-scoped-cache -- set of Task objects
_runner_launch_cleanup_tasks: set[asyncio.Task[None]] = set()


def _track_runner_launch_cleanup(task: asyncio.Task[None]) -> None:
    """Keep detached launch cleanup alive and report failures."""
    _runner_launch_cleanup_tasks.add(task)

    def _done(completed: asyncio.Task[None]) -> None:
        _runner_launch_cleanup_tasks.discard(completed)
        if not completed.cancelled() and (error := completed.exception()) is not None:
            _logger.warning(
                "Detached runner launch cleanup failed",
                exc_info=(type(error), error, error.__traceback__),
            )

    task.add_done_callback(_done)


# Per-call timeout for host.list_dir round-trips. Listing is a single
# scandir + sort on the host side; 5s is generous for transient
# network slowness without making the picker feel hung.
_LIST_DIR_TIMEOUT_S = 5.0
_LIST_DIR_DEFAULT_LIMIT = 20
_LIST_DIR_MAX_LIMIT = 1000
# Per-call timeout for host.create_dir round-trips. mkdir is a single
# fast syscall on the host side; 5s matches list_dir and is generous
# for transient network slowness without making the picker feel hung.
_CREATE_DIR_TIMEOUT_S = 5.0
_MODEL_OPTIONS_TIMEOUT_S = 15.0
# Per-call timeout for host.install_harness round-trips. The host runs
# `npm install -g <pkg>` — install_harness_cli caps that subprocess at 300s —
# then recomputes readiness and sends the result back over the tunnel. The
# server must wait comfortably longer than the 300s subprocess ceiling, not
# just a hair over it: a cold npm install can run near the full cap, and the
# readiness recompute + tunnel round-trip add more on top. 420s (300s + 2min
# headroom) keeps a genuine slow install from timing out at the server while
# the host is still succeeding — a "504 but actually installed" outcome.
_INSTALL_HARNESS_TIMEOUT_S = 420.0
# A refresh only probes local CLI state; keep the UI responsive if a host stalls.
_REFRESH_HARNESSES_TIMEOUT_S = 30.0


# ``/v1/hosts/{id}/*`` routes share the wrong-replica-vs-offline classification
# with the runner-launch and import paths; the one implementation lives in
# ``_host_launch`` so the sites can't drift.
_host_absent_error = host_absent_error


async def _proxy_model_options(
    *,
    host_registry: HostRegistry,
    host_conn: HostConnection,
    harness: str,
) -> dict[str, Any]:
    """Ask a host for the model catalog it would use for a new session."""
    from omnigent.server.routes._host_model_options import request_host_model_options

    try:
        return await request_host_model_options(
            host_registry=host_registry,
            host_conn=host_conn,
            harness=harness,
            timeout_s=_MODEL_OPTIONS_TIMEOUT_S,
        )
    except ConnectionError as exc:
        raise HTTPException(
            status_code=502,
            detail=f"host '{host_conn.host_id}' connection lost",
        ) from exc
    except TimeoutError as exc:
        raise HTTPException(
            status_code=504,
            detail=(
                f"host '{host_conn.host_id}' did not resolve model options within "
                f"{_MODEL_OPTIONS_TIMEOUT_S:.0f}s"
            ),
        ) from exc


async def _proxy_list_dir(
    *,
    host_registry: HostRegistry,
    host_conn: HostConnection,
    path: str,
    limit: int,
    after: str | None,
    before: str | None,
) -> dict[str, Any]:
    """
    Send a ``host.list_dir`` frame and await the result.

    Mirrors the structure of the workspace validator's
    ``_ask_host_stat``: enqueue the frame, register a future on
    the host connection's ``pending_list_dirs`` map, await with a
    timeout, and clean up in a finally block. The host's WS
    receive loop in ``host_tunnel.py`` resolves the future when
    the result frame arrives.

    :param host_registry: Server-side registry; used to enqueue
        the outbound frame on the host's send queue.
    :param host_conn: Live host connection.
    :param path: Absolute or tilde-prefixed path. The host
        expands ``~`` itself.
    :param limit: Max entries per page; clamped by the route.
    :param after: Optional forward-pagination cursor (entry path).
    :param before: Optional backward-pagination cursor.
    :returns: Dict with the result fields:
        ``status`` (``"ok"`` or ``"failed"``), ``entries`` (list
        of dicts), ``has_more`` (bool), ``error`` (string or
        ``None``).
    :raises HTTPException: 504 on timeout, 502 on connection drop
        or unexpected I/O failure on the host.
    """
    request_id = secrets.token_hex(8)
    loop = asyncio.get_running_loop()
    future: asyncio.Future[dict[str, Any]] = loop.create_future()
    host_conn.pending_list_dirs[request_id] = future

    frame = encode_host_frame(
        HostListDirFrame(
            request_id=request_id,
            path=path,
            limit=limit,
            after=after,
            before=before,
        )
    )
    try:
        try:
            host_registry.send_text(host_conn, frame)
        except ConnectionError as exc:
            raise HTTPException(
                status_code=502,
                detail=f"host '{host_conn.host_id}' connection lost",
            ) from exc
        try:
            return await asyncio.wait_for(future, timeout=_LIST_DIR_TIMEOUT_S)
        except TimeoutError as exc:
            raise HTTPException(
                status_code=504,
                detail=(
                    f"host '{host_conn.host_id}' did not respond to list_dir "
                    f"within {_LIST_DIR_TIMEOUT_S:.0f}s"
                ),
            ) from exc
    finally:
        # Cleanup runs on every path so a cancelled caller doesn't
        # leave an orphan in the pending dict.
        host_conn.pending_list_dirs.pop(request_id, None)


async def _proxy_create_dir(
    *,
    host_registry: HostRegistry,
    host_conn: HostConnection,
    path: str,
) -> dict[str, Any]:
    """
    Send a ``host.create_dir`` frame and await the result.

    Mirrors :func:`_proxy_list_dir`: enqueue the frame, register a
    future on the host connection's ``pending_create_dirs`` map, await
    with a timeout, and clean up in a finally block. The host's WS
    receive loop in ``host_tunnel.py`` resolves the future when the
    result frame arrives.

    :param host_registry: Server-side registry; used to enqueue the
        outbound frame on the host's send queue.
    :param host_conn: Live host connection.
    :param path: Absolute or tilde-prefixed directory to create. The
        host expands ``~`` itself.
    :returns: Dict with the result fields: ``status`` (``"ok"`` or
        ``"failed"``), ``path`` (created absolute path or ``None``),
        ``error`` (string or ``None``).
    :raises HTTPException: 504 on timeout, 502 on connection drop.
    """
    request_id = secrets.token_hex(8)
    loop = asyncio.get_running_loop()
    future: asyncio.Future[dict[str, Any]] = loop.create_future()
    host_conn.pending_create_dirs[request_id] = future

    frame = encode_host_frame(
        HostCreateDirFrame(
            request_id=request_id,
            path=path,
        )
    )
    try:
        try:
            host_registry.send_text(host_conn, frame)
        except ConnectionError as exc:
            raise HTTPException(
                status_code=502,
                detail=f"host '{host_conn.host_id}' connection lost",
            ) from exc
        try:
            return await asyncio.wait_for(future, timeout=_CREATE_DIR_TIMEOUT_S)
        except TimeoutError as exc:
            raise HTTPException(
                status_code=504,
                detail=(
                    f"host '{host_conn.host_id}' did not respond to create_dir "
                    f"within {_CREATE_DIR_TIMEOUT_S:.0f}s"
                ),
            ) from exc
    finally:
        # Cleanup runs on every path so a cancelled caller doesn't
        # leave an orphan in the pending dict.
        host_conn.pending_create_dirs.pop(request_id, None)


async def _proxy_install_harness(
    *,
    host_registry: HostRegistry,
    host_conn: HostConnection,
    harness: str,
    update: bool = False,
) -> dict[str, Any]:
    """
    Send a ``host.install_harness`` frame and await the result.

    Mirrors :func:`_proxy_create_dir`: register a future on the host
    connection's ``pending_installs`` map, enqueue the frame, await with a
    timeout, and clean up in a finally block. ``host_tunnel.py``'s receive
    loop resolves the future when the result frame arrives.

    :param host_registry: Server-side registry; used to enqueue the outbound
        frame on the host's send queue.
    :param host_conn: Live host connection.
    :param harness: The UI harness identifier to install, e.g. ``"claude"``.
    :returns: Dict with the result fields: ``status`` (``"ok"`` /
        ``"failed"``), ``configured_harnesses`` (the refreshed readiness map or
        ``None``), ``version`` (the installed CLI version or ``None``),
        ``gateway_inference`` (the refreshed per-harness
        AI-Gateway-backed inference map or ``None``), ``error`` (string or
        ``None``).
    :raises HTTPException: 504 on timeout, 502 on connection drop.
    """
    request_id = secrets.token_hex(8)
    loop = asyncio.get_running_loop()
    future: asyncio.Future[dict[str, Any]] = loop.create_future()
    host_conn.pending_installs[request_id] = future

    frame = encode_host_frame(
        HostInstallHarnessFrame(
            request_id=request_id,
            harness=harness,
            update=update,
        )
    )
    try:
        try:
            host_registry.send_text(host_conn, frame)
        except ConnectionError as exc:
            raise HTTPException(
                status_code=502,
                detail=f"host '{host_conn.host_id}' connection lost",
            ) from exc
        try:
            return await asyncio.wait_for(future, timeout=_INSTALL_HARNESS_TIMEOUT_S)
        except TimeoutError as exc:
            raise HTTPException(
                status_code=504,
                detail=(
                    f"host '{host_conn.host_id}' did not respond to install_harness "
                    f"within {_INSTALL_HARNESS_TIMEOUT_S:.0f}s"
                ),
            ) from exc
    finally:
        # Cleanup runs on every path so a cancelled caller doesn't
        # leave an orphan in the pending dict.
        host_conn.pending_installs.pop(request_id, None)


async def _proxy_refresh_harnesses(
    *,
    host_registry: HostRegistry,
    host_conn: HostConnection,
) -> dict[str, Any]:
    """Forward a forced harness-readiness probe and await its result."""
    request_id = secrets.token_hex(8)
    loop = asyncio.get_running_loop()
    future: asyncio.Future[dict[str, Any]] = loop.create_future()
    host_conn.pending_harness_refreshes[request_id] = future
    try:
        try:
            host_registry.send_text(
                host_conn,
                encode_host_frame(HostRefreshHarnessesFrame(request_id=request_id)),
            )
        except ConnectionError as exc:
            raise HTTPException(
                status_code=502,
                detail=f"host '{host_conn.host_id}' connection lost",
            ) from exc
        try:
            return await asyncio.wait_for(future, timeout=_REFRESH_HARNESSES_TIMEOUT_S)
        except TimeoutError as exc:
            raise HTTPException(
                status_code=504,
                detail=(
                    f"host '{host_conn.host_id}' did not respond to refresh_harnesses "
                    f"within {_REFRESH_HARNESSES_TIMEOUT_S:.0f}s"
                ),
            ) from exc
    finally:
        host_conn.pending_harness_refreshes.pop(request_id, None)


# The credential write is local keychain/file I/O on the host — fast, unlike the
# npm install — so a short timeout is plenty and surfaces a hung host quickly.
_STORE_SECRET_TIMEOUT_S = 30.0


async def _proxy_store_secret(
    *,
    host_registry: HostRegistry,
    host_conn: HostConnection,
    frame: HostStoreSecretFrame,
) -> dict[str, Any]:
    """Forward a ``host.store_secret`` frame and await the result.

    Mirrors :func:`_proxy_install_harness`: register a future on the host
    connection's ``pending_secret_writes`` map, enqueue the frame, await with a
    timeout, and clean up in a finally block. The server never inspects,
    persists, or logs the secret in *frame* — it is a pass-through to the host
    daemon, which does the write on the runner.

    :param host_registry: Server-side registry; used to enqueue the frame.
    :param host_conn: Live host connection.
    :param frame: The store-secret frame to forward (carries the secret).
    :returns: Dict with ``status`` / ``configured_harnesses`` /
        ``gateway_inference`` / ``error``.
    :raises HTTPException: 504 on timeout, 502 on connection drop.
    """
    request_id = frame.request_id
    loop = asyncio.get_running_loop()
    future: asyncio.Future[dict[str, Any]] = loop.create_future()
    host_conn.pending_secret_writes[request_id] = future
    try:
        try:
            host_registry.send_text(host_conn, encode_host_frame(frame))
        except ConnectionError as exc:
            raise HTTPException(
                status_code=502,
                detail=f"host '{host_conn.host_id}' connection lost",
            ) from exc
        try:
            return await asyncio.wait_for(future, timeout=_STORE_SECRET_TIMEOUT_S)
        except TimeoutError as exc:
            raise HTTPException(
                status_code=504,
                detail=(
                    f"host '{host_conn.host_id}' did not respond to store_secret "
                    f"within {_STORE_SECRET_TIMEOUT_S:.0f}s"
                ),
            ) from exc
    finally:
        host_conn.pending_secret_writes.pop(request_id, None)


async def _proxy_detect_credentials(
    *,
    host_registry: HostRegistry,
    host_conn: HostConnection,
) -> dict[str, Any]:
    """Forward a ``host.detect_credentials`` frame and await the result.

    Mirrors :func:`_proxy_store_secret`. The result carries only non-secret
    descriptors (family + source label + env var name).

    :param host_registry: Server-side registry; used to enqueue the frame.
    :param host_conn: Live host connection.
    :returns: Dict with a ``credentials`` list of non-secret descriptors.
    :raises HTTPException: 504 on timeout, 502 on connection drop.
    """
    request_id = secrets.token_hex(8)
    loop = asyncio.get_running_loop()
    future: asyncio.Future[dict[str, Any]] = loop.create_future()
    host_conn.pending_credential_detects[request_id] = future
    frame = encode_host_frame(HostDetectCredentialsFrame(request_id=request_id))
    try:
        try:
            host_registry.send_text(host_conn, frame)
        except ConnectionError as exc:
            raise HTTPException(
                status_code=502,
                detail=f"host '{host_conn.host_id}' connection lost",
            ) from exc
        try:
            return await asyncio.wait_for(future, timeout=_STORE_SECRET_TIMEOUT_S)
        except TimeoutError as exc:
            raise HTTPException(
                status_code=504,
                detail=(
                    f"host '{host_conn.host_id}' did not respond to detect_credentials "
                    f"within {_STORE_SECRET_TIMEOUT_S:.0f}s"
                ),
            ) from exc
    finally:
        host_conn.pending_credential_detects.pop(request_id, None)


class CreateDirectoryRequest(BaseModel):
    """Request body for ``POST /v1/hosts/{host_id}/directories``.

    :param path: Absolute path of the directory to create on the host
        machine, e.g. ``"/Users/corey/projects/new-app"``, or a
        tilde-prefixed path (``"~/scratch"``) the host expands against
        its own process owner. Missing parents are created.
    """

    path: str


class StoreHarnessCredentialRequest(BaseModel):
    """Request body for ``POST /v1/hosts/{id}/harnesses/{harness}/credential``.

    Carries the credential in the body (never the URL). The secret field is
    optional so the ``adopt`` kind — which references an existing host env var
    by name rather than sending a value — can omit it.

    :param kind: ``"key"`` (a vendor API key), ``"gateway"`` (a compatible
        proxy at ``base_url``), or ``"adopt"`` (reference host env ``env_var``).
    :param secret: The API key / gateway token for ``key`` / ``gateway``;
        ``None`` for ``adopt``.
    :param base_url: The gateway base URL, required for ``kind="gateway"``.
    :param default_model: Optional family default model id to pin.
    :param wire_api: Optional OpenAI wire protocol (``"chat"`` / ``"responses"``).
    :param env_var: For ``kind="adopt"``, the host env var to reference.
    """

    kind: str
    secret: str | None = None
    base_url: str | None = None
    default_model: str | None = None
    wire_api: str | None = None
    env_var: str | None = None


class HostModelOptionsResponse(BaseModel):
    """Pre-launch model choices resolved by a host harness.

    ``error`` carries the host's reason for an empty catalog — a probe that
    failed on the host is not a transport failure, so the request still
    succeeds and the picker can say WHY it is empty instead of a generic
    "Models unavailable".
    """

    models: list[dict[str, Any]]
    routable_models: list[str]
    error: str | None = None


class LaunchRunnerRequest(BaseModel):
    """Request body for ``POST /v1/hosts/{host_id}/runners``.

    :param session_id: Session to bind the new runner to, e.g.
        ``"conv_abc123"``.
    :param workspace: Absolute path on the host machine to use
        as the runner's working directory, e.g.
        ``"/Users/corey/projects/frontend"``. When ``git`` is set,
        this is interpreted as the source repository directory and
        the runner starts in the created worktree instead.
    :param git: Optional git worktree options. In create mode the
        server creates a worktree for a new branch off ``workspace`` on
        the host and binds the runner to it (the fork-resume path;
        mirrors ``POST /v1/sessions``). In bind mode
        (``existing_worktree=True``) ``workspace`` already IS a
        worktree — no worktree is created; ``branch_name`` is recorded
        as the session's ``git_branch`` for display and opt-in cleanup.
        ``None`` binds ``workspace`` directly. ``host_id`` is always
        present (it is in the path), so no host check is needed here.
    """

    session_id: str
    workspace: str
    git: SessionGitOptions | None = None


class SwitchHostRequest(LaunchRunnerRequest):
    expected_host_id: str | None
    expected_runner_id: str | None
    expected_workspace: str | None


async def _resolve_agent_spec_cwd(
    conv: Conversation,
    agent_store: AgentStore,
    agent_cache: AgentCache,
) -> str | None:
    """
    Read the bound agent's ``os_env.cwd`` for workspace-boundary checks.

    :param conv: The session/conversation a runner is launching for.
    :param agent_store: Store to resolve ``conv.agent_id`` to an agent.
    :param agent_cache: Cache to load the agent's parsed spec.
    :returns: The agent's ``os_env.cwd`` (absolute or relative), or
        ``None`` when the session has no agent, no bundle, or no
        ``os_env`` block (headless / unconstrained boundary).
    """
    if conv.agent_id is None:
        return None
    agent = await asyncio.to_thread(agent_store.get, conv.agent_id)
    if agent is None or agent.bundle_location is None:
        return None
    loaded = await asyncio.to_thread(agent_cache.load, agent.id, agent.bundle_location)
    os_env = getattr(loaded.spec, "os_env", None)
    return getattr(os_env, "cwd", None) if os_env is not None else None


async def _resolve_agent_harness(
    conv: Conversation,
    agent_store: AgentStore,
    agent_cache: AgentCache,
) -> str | None:
    """
    Read the bound agent's canonical harness for the launch frame.

    Mirrors :func:`_resolve_agent_spec_cwd` — same resolution chain,
    different spec field. The harness rides on the
    ``host.launch_runner`` frame so the host can refuse an
    unconfigured harness before spawning.

    :param conv: The session/conversation a runner is launching for.
    :param agent_store: Store to resolve ``conv.agent_id`` to an agent.
    :param agent_cache: Cache to load the agent's parsed spec.
    :returns: The canonical harness id, e.g. ``"claude-sdk"``, or
        ``None`` when the session has no agent or no bundle (the host
        then skips the configuration check — fail open).
    """
    if conv.agent_id is None:
        return None
    agent = await asyncio.to_thread(agent_store.get, conv.agent_id)
    if agent is None or agent.bundle_location is None:
        return None
    loaded = await asyncio.to_thread(agent_cache.load, agent.id, agent.bundle_location)
    return canonicalize_harness(loaded.spec.executor.harness_kind)


def create_hosts_router(
    host_registry: HostRegistry,
    host_store: HostStore,
    conversation_store: ConversationStore,
    *,
    auth_provider: AuthProvider | None = None,
    permission_store: PermissionStore | None = None,
    agent_store: AgentStore | None = None,
    agent_cache: AgentCache | None = None,
    feature_flags: FeatureFlags | None = None,
) -> APIRouter:
    """Build the router for host REST endpoints.

    Mounted with ``prefix="/v1"`` so paths are ``/v1/hosts/...``.

    :param host_registry: In-memory registry of live host
        connections on this replica.
    :param host_store: Persistent store for host registrations.
    :param conversation_store: Conversation store for reading and
        updating session rows (runner_id, host_id).
    :param auth_provider: Optional auth provider for user identity.
    :param permission_store: Session permission store, used to verify
        the caller owns the session a runner is launched for. ``None``
        disables the session-owner check (single-user/local).
    :param agent_store: Agent store used to resolve a session's agent
        for workspace-boundary validation on runner launch (W6). When
        ``None`` (non-production wiring), the boundary check is skipped;
        :func:`omnigent.server.app.create_app` always supplies it.
    :param agent_cache: Agent-spec cache used to read the agent's
        ``os_env.cwd`` boundary. Paired with ``agent_store``.
    :param feature_flags: Immutable deployment release-feature snapshot.
        When omitted, resolves ``OMNIGENT_FEATURES`` at router construction.
    :returns: A FastAPI router with host endpoints.
    """
    flags = feature_flags or resolve_feature_flags()
    router = APIRouter()

    def supports_harness_accounts(host: Host, conn: HostConnection | None) -> bool:
        return (
            conn is not None
            and host.sandbox_provider is None
            and not conn.registered_with_managed_token
            and conn.owner == host.user_id
            and conn.account_generation == host.account_generation
            and CAP_HARNESS_ACCOUNTS in conn.hello.capabilities
        )

    def setup_capabilities(host: Host, conn: HostConnection | None) -> dict[str, Any]:
        """Only advertise actions this connection can serve for its current owner."""
        if (
            not flags.enabled(Feature.HARNESS_INSTALL)
            or host.sandbox_provider
            or conn is None
            or conn.owner not in {None, host.user_id}
            or conn.account_generation != host.account_generation
        ):
            return {
                "login_harnesses": [],
                "managed_harnesses": [],
                "vendor_installers": False,
                "harness_update": False,
            }
        capabilities = conn.hello.capabilities
        return {
            "managed_harnesses": [
                name
                for name, binary in MANAGED_HARNESS_BINARIES.items()
                if f"{CAP_MANAGED_CLI_PREFIX}{binary}" in capabilities
            ],
            "login_harnesses": [
                slug
                for slug in UI_LOGIN_COMMANDS
                if (CAP_CLAUDE_LOGIN_TERMINAL if slug == "claude" else CAP_HARNESS_LOGIN_TERMINAL)
                in capabilities
                and (slug not in {"antigravity", "goose"} or CAP_GUIDED_CLI_LOGIN in capabilities)
            ],
            "vendor_installers": CAP_VENDOR_INSTALLERS in capabilities,
            "harness_update": CAP_HARNESS_UPDATE in capabilities,
        }

    def host_fields(host: Host, *, now: int | None = None) -> dict[str, Any]:
        # Liveness is cross-replica. Setup capabilities come from the local tunnel.
        conn = host_registry.get(host.host_id)
        return {
            "host_id": host.host_id,
            "name": host.display_name or host.name,
            "owner": host.user_id,
            "status": "online" if host_is_live(host, now=now) else "offline",
            "last_seen_at": datetime.fromtimestamp(host.updated_at, UTC)
            if host.updated_at
            else None,
            "version": host.version,
            "os": host.os,
            "arch": host.arch,
            "sandbox_provider": host.sandbox_provider,
            "configured_harnesses": host.configured_harnesses,
            "gateway_inference": host_registry.gateway_inference(host.host_id),
            "interactive_shells": host_registry.interactive_shells(host.host_id),
            "harness_accounts": supports_harness_accounts(host, conn),
            **setup_capabilities(host, conn),
        }

    def account_owner(request: Request) -> str:
        user_id = require_user(request, auth_provider)
        return RESERVED_USER_LOCAL if user_id is None else user_id

    async def harness_accounts_connection(
        owner: str, host_id: str, harness: str
    ) -> HostConnection:
        if harness not in HARNESS_ACCOUNT_HARNESSES:
            raise HTTPException(404, "Harness accounts are unavailable for this harness")
        host = await asyncio.to_thread(host_store.get_host, host_id)
        if host is None:
            raise HTTPException(404, "Host not found")
        if host.user_id != owner or host.sandbox_provider is not None:
            raise HTTPException(403, "Harness accounts require an owned personal host")
        conn = host_registry.get(host_id)
        if conn is None:
            raise host_absent_error(host)
        if (
            conn.owner != owner
            or conn.account_generation != host.account_generation
            or conn.account_generation != account_generation(owner)
        ):
            raise HTTPException(403, "Host connection ownership changed")
        if not supports_harness_accounts(host, conn):
            raise HTTPException(409, "Host does not support harness accounts")
        return conn

    @router.get("/harness-identities")
    async def list_identities(request: Request) -> IdentityList:
        return await asyncio.to_thread(host_store.harness_identities.read, account_owner(request))

    async def link_profile(
        owner: str, body: LinkProfileRequest, identity_id: str | None
    ) -> IdentityList:
        store = host_store.harness_identities
        snapshot = await asyncio.to_thread(store.read, owner)
        if isinstance(body, CreateIdentityRequest):
            harness = body.harness
            name = body.name
        else:
            assert identity_id is not None
            harness = snapshot.find(identity_id).harness
            name = None
        conn = await harness_accounts_connection(owner, body.host_id, harness)
        # The machine login has no entry in the named profile inventory.
        if body.account_id is not None:
            reply = await host_registry.request_harness_accounts(conn, harness, "list")
            if not any(account["id"] == body.account_id for account in reply["accounts"]):
                raise HTTPException(404, "Named profile unavailable on this host")
        profile = Profile(host_id=body.host_id, account_id=body.account_id)
        return await asyncio.to_thread(
            store.link,
            owner,
            snapshot.revision,
            harness,
            profile,
            identity_id=identity_id,
            name=name,
        )

    @router.post("/harness-identities")
    async def create_identity(request: Request, body: CreateIdentityRequest) -> IdentityList:
        return await link_profile(account_owner(request), body, None)

    @router.post("/harness-identities/{identity_id}/profiles")
    async def link_identity(
        request: Request, identity_id: str, body: LinkProfileRequest
    ) -> IdentityList:
        return await link_profile(account_owner(request), body, identity_id)

    @router.patch("/harness-identities/{identity_id}")
    async def update_identity(
        request: Request, identity_id: str, body: UpdateIdentityRequest
    ) -> IdentityList:
        return await asyncio.to_thread(
            host_store.harness_identities.update,
            account_owner(request),
            identity_id,
            body.name,
            body.preferred,
        )

    @router.delete("/harness-identities/{identity_id}/profiles/{host_id}")
    async def unlink_identity(request: Request, identity_id: str, host_id: str) -> IdentityList:
        return await asyncio.to_thread(
            host_store.harness_identities.unlink, account_owner(request), identity_id, host_id
        )

    @router.get("/hosts/{host_id}/harnesses/{harness}/accounts")
    async def list_harness_accounts(
        request: Request, host_id: str, harness: str
    ) -> dict[str, list[HostHarnessAccount]]:
        """List the named accounts configured on the owner's machine."""
        conn = await harness_accounts_connection(account_owner(request), host_id, harness)
        reply = await host_registry.request_harness_accounts(conn, harness, "list")
        return {"accounts": [HostHarnessAccount(**account) for account in reply["accounts"]]}

    @router.post("/hosts/{host_id}/harnesses/{harness}/accounts", status_code=201)
    async def create_harness_account(
        request: Request, host_id: str, harness: str, body: CreateHarnessAccountRequest
    ) -> HostHarnessAccount:
        """Create a named local profile without starting a sign-in."""
        conn = await harness_accounts_connection(account_owner(request), host_id, harness)
        reply = await host_registry.request_harness_accounts(
            conn, harness, "create", name=body.name
        )
        return HostHarnessAccount(**reply)

    @router.post("/hosts/{host_id}/harnesses/claude-native/accounts/default/check")
    async def check_default_claude_account(request: Request, host_id: str) -> dict[str, bool]:
        """Check Claude's local status even when a provider makes the harness ready."""
        conn = await harness_accounts_connection(account_owner(request), host_id, "claude-native")
        return await host_registry.request_harness_accounts(conn, "claude-native", "check_default")

    @router.post("/hosts/{host_id}/harnesses/{harness}/accounts/{account_id}/check")
    async def check_harness_account(
        request: Request, host_id: str, harness: str, account_id: ProfileId
    ) -> dict[str, bool]:
        """Check the selected local login without returning host diagnostics."""
        conn = await harness_accounts_connection(account_owner(request), host_id, harness)
        await host_registry.request_harness_accounts(conn, harness, "check", account_id=account_id)
        return {"signed_in": True}

    @router.post("/hosts/{host_id}/harnesses/{harness}/accounts/{account_id}/logout")
    async def logout_harness_account(
        request: Request,
        host_id: str,
        harness: str,
        account_id: ProfileId | Literal["default"],
        body: LogoutHarnessAccountRequest,
    ) -> dict[str, bool]:
        """Sign out one local login while retaining its profile and identity links."""
        conn = await harness_accounts_connection(account_owner(request), host_id, harness)
        if not body.confirm:
            raise HTTPException(422, "Confirm harness sign-out")
        result = await host_registry.request_harness_accounts(
            conn, harness, "logout", account_id=account_id
        )
        await asyncio.to_thread(
            host_store.harness_identities.forget_login,
            account_owner(request),
            harness,
            Profile(host_id=host_id, account_id=None if account_id == "default" else account_id),
        )
        return result

    @router.delete(
        "/hosts/{host_id}/harnesses/{harness}/accounts/{account_id}",
        status_code=204,
        response_class=Response,
    )
    async def remove_harness_account(
        request: Request, host_id: str, harness: str, account_id: str
    ) -> None:
        """Remove a named managed profile on the owner's machine."""
        owner = account_owner(request)
        conn = await harness_accounts_connection(owner, host_id, harness)
        if not re.fullmatch(HARNESS_ACCOUNT_ID_PATTERN, account_id):
            raise HTTPException(422, "Invalid harness account ID")
        store = host_store.harness_identities
        profile = Profile(host_id=conn.host_id, account_id=account_id)
        token = await asyncio.to_thread(
            store.begin_removal, owner, cast(Harness, harness), profile
        )
        try:
            await host_registry.request_harness_accounts(
                conn, harness, "remove", account_id=account_id
            )
        finally:
            await asyncio.to_thread(store.end_removal, owner, token)

    @router.get("/hosts")
    async def list_hosts(request: Request) -> dict[str, list[HostSummary]]:
        """List online and offline hosts owned by the authenticated user."""
        user_id = require_user(request, auth_provider)
        owner = RESERVED_USER_LOCAL if user_id is None else user_id
        hosts = await asyncio.to_thread(host_store.list_hosts, owner)
        now = now_epoch()
        return {"hosts": [HostSummary(**host_fields(host, now=now)) for host in hosts]}

    @router.get("/hosts/{host_id}")
    async def get_host(request: Request, host_id: str) -> HostDetail:
        """Get details for a single host.

        :param request: The incoming request (for auth).
        :param host_id: Host identifier, e.g.
            ``"host_a1b2c3d4..."``.
        :returns: Host details dict — the ``list_hosts`` fields (including
            ``gateway_inference``, ``None`` when unreported) plus ``runners``.
        :raises HTTPException: 404 if the host does not exist.
        """
        # require_user: with an auth provider configured, an
        # unauthenticated caller must get 401 here — get_user_id would
        # return None and the ownership check below would be skipped,
        # exposing another user's host. user_id is None only when auth
        # is disabled entirely (single-user server).
        user_id = require_user(request, auth_provider)
        host = await asyncio.to_thread(host_store.get_host, host_id)
        if host is None:
            raise HTTPException(status_code=404, detail="host not found")
        if user_id is not None and host.user_id != user_id:
            raise HTTPException(status_code=403, detail="not your host")

        return HostDetail(**host_fields(host), runners=[])

    @router.patch(
        "/hosts/{host_id}",
        responses={
            401: {"description": "Authentication required"},
            403: {"description": "Host belongs to another user or is a managed sandbox"},
            404: {"description": "Host not found"},
        },
    )
    async def rename_host(request: Request, host_id: str, body: RenameHostRequest) -> HostDetail:
        """Rename an owned personal host without changing its local configuration."""
        user_id = require_user(request, auth_provider)
        owner = RESERVED_USER_LOCAL if user_id is None else user_id
        host = await asyncio.to_thread(host_store.rename_personal_host, host_id, owner, body.name)
        announce_hosts_changed(user_id)
        return HostDetail(**host_fields(host), runners=[])

    @router.delete(
        "/hosts/{host_id}",
        status_code=204,
        response_class=Response,
        responses={
            401: {"description": "Authentication required"},
            403: {"description": "Host belongs to another user or is a managed sandbox"},
            404: {"description": "Host not found"},
            409: {"description": "Host is online"},
        },
    )
    async def remove_host(request: Request, host_id: str) -> None:
        """Remove an offline personal host registration and retain its conversations."""
        user_id = require_user(request, auth_provider)
        owner = RESERVED_USER_LOCAL if user_id is None else user_id
        await asyncio.to_thread(
            host_store.remove_personal_host,
            host_id,
            owner,
            is_connected=lambda: host_registry.get(host_id) is not None,
        )
        announce_hosts_changed(user_id)

    @router.get("/hosts/{host_id}/harnesses/{harness}/model-options")
    async def get_host_model_options(
        request: Request,
        host_id: str,
        harness: str,
    ) -> HostModelOptionsResponse:
        """Return pre-launch model choices resolved by the selected host.

        A preview of the host's ambient default catalog, not a binding
        snapshot: launch re-resolves with the session's agent spec, and the
        in-session picker reflects that launch snapshot once the runner is up.

        :raises HTTPException: 404 when the host is unknown, 403 when not the
            owner, 409 when offline or the host daemon is too old to list model
            options, 502 on host-side failure, 504 on timeout.
        """
        user_id = require_user(request, auth_provider)
        host = await asyncio.to_thread(host_store.get_host, host_id)
        if host is None:
            raise HTTPException(status_code=404, detail="host not found")
        if user_id is not None and host.user_id != user_id:
            raise HTTPException(status_code=403, detail="not your host")
        conn = host_registry.get(host.host_id)
        if conn is None:
            raise _host_absent_error(host)

        result = await _proxy_model_options(
            host_registry=host_registry,
            host_conn=conn,
            harness=canonicalize_harness(harness) or harness,
        )
        if result.get("status") != "ok":
            raise HTTPException(
                status_code=502,
                detail=str(result.get("error") or "host model-options lookup failed"),
            )
        models = result.get("models")
        routable = result.get("routable_models")
        error = result.get("error")
        return HostModelOptionsResponse(
            models=(
                [model for model in models if isinstance(model, dict)]
                if isinstance(models, list)
                else []
            ),
            # Every id the harness's endpoint routes: the picker names one
            # row per model, while a launch takes an exact id.
            routable_models=(
                [m for m in routable if isinstance(m, str)] if isinstance(routable, list) else []
            ),
            error=error if isinstance(error, str) and error else None,
        )

    @router.post("/hosts/{host_id}/switch")
    async def switch_host(
        request: Request, host_id: str, body: SwitchHostRequest
    ) -> dict[str, Any]:
        from omnigent.server.routes._sessions.helpers import _relaunch_locks

        user_id = require_user(request, auth_provider)
        lock = _relaunch_locks.setdefault(body.session_id, asyncio.Lock())
        async with lock:
            return await launch_runner_locked(request, host_id, body, user_id)

    @router.post("/hosts/{host_id}/runners")
    async def launch_runner(
        request: Request,
        host_id: str,
        body: LaunchRunnerRequest,
    ) -> dict[str, Any]:
        """Launch a runner on a host for a session.

        Generates a binding token, writes the expected runner_id
        to the session row, sends the launch command to the host,
        and waits for the host's acknowledgement.

        :param request: The incoming request (for auth).
        :param host_id: Target host, e.g. ``"host_a1b2c3d4..."``.
        :param body: Launch request with ``session_id`` and
            ``workspace``.
        :returns: ``{"runner_id": ..., "status": "launching"}``.
        :raises HTTPException: 404 if host not found, 409 if host
            offline, 403 if caller doesn't own the host, 400 if
            session already has a runner.
        """
        # require_user: resolve_host_launch skips its ownership checks
        # for user_id=None (the auth-disabled single-user case), so an
        # unauthenticated caller slipping through as None could launch
        # a runner on another user's host. 401 instead.
        user_id = require_user(request, auth_provider)
        from omnigent.server.routes._sessions.helpers import _relaunch_locks

        lock = _relaunch_locks.setdefault(body.session_id, asyncio.Lock())
        async with lock:
            return await launch_runner_locked(request, host_id, body, user_id)

    async def launch_runner_locked(
        request: Request, host_id: str, body: LaunchRunnerRequest, user_id: str | None
    ) -> dict[str, Any]:
        # Authorize against BOTH the host and the session before
        # spawning anything (see _host_launch for the threat model).
        target = await asyncio.to_thread(
            resolve_host_launch,
            user_id=user_id,
            host_id=host_id,
            session_id=body.session_id,
            host_store=host_store,
            host_registry=host_registry,
            conversation_store=conversation_store,
            permission_store=permission_store,
        )
        from omnigent.server.workspace_transition import require_workspace_ready

        require_workspace_ready(body.session_id, target.conv)
        if isinstance(body, SwitchHostRequest):
            from omnigent.server.host_transition import moving_host, require_idle_host
            from omnigent.stores.conversation_store.sqlalchemy_store import (
                SqlAlchemyConversationStore,
            )

            conv = target.conv
            if (conv.host_id, conv.runner_id, conv.workspace) != (
                body.expected_host_id,
                body.expected_runner_id,
                body.expected_workspace,
            ):
                raise HTTPException(409, "Chat binding changed. Reopen Switch host.")
            if body.git or conv.host_id == host_id:
                raise HTTPException(400, "Choose a directory on another host.")
            if (
                conv.parent_conversation_id
                or conv.inference_snapshot
                or target.host.sandbox_provider
                or conv.labels.get("omnigent.host_type") == "managed"
            ):
                raise HTTPException(409, "This chat cannot switch hosts.")
            if (
                agent_store is None
                or agent_cache is None
                or not isinstance(conversation_store, SqlAlchemyConversationStore)
                or not conversation_store.supports_atomic_host_switch()
            ):
                raise HTTPException(409, "Atomic host switching is unavailable.")
            with moving_host(conv.id):
                await require_idle_host(conv, conversation_store)
                return await prepare_launch(request, target, body)
        return await prepare_launch(request, target, body)

    async def prepare_launch(
        request: Request, target: HostLaunchTarget, body: LaunchRunnerRequest
    ) -> dict[str, Any]:
        host_id = target.host.host_id
        conn = target.conn
        if agent_store is not None and agent_cache is not None:
            from omnigent.server.mcp_compatibility import require_session_registry_mcp_support

            await asyncio.to_thread(
                require_session_registry_mcp_support,
                target.conv,
                conn.hello.capabilities,
                component="host",
                agent_store=agent_store,
                agent_cache=agent_cache,
            )
        set_current_session_id(body.session_id)
        add_audit_attrs(session_id=body.session_id, host_id=host_id)

        # W6: validate the requested workspace against the agent's
        # os_env.cwd sandbox boundary BEFORE binding — the same check
        # POST /v1/sessions enforces. Without it, an owner could bind a
        # workspace outside the agent's declared boundary via this
        # shortcut and escape the sandbox. validate_workspace also
        # canonicalizes the path (realpath) for storage. Skipped only
        # when the router was wired without an agent cache (non-prod
        # test wiring); create_app always supplies one.
        workspace = body.workspace
        if agent_store is not None and agent_cache is not None:
            from omnigent.server.routes._workspace_validation import (
                WorkspaceValidationError,
                validate_workspace,
            )

            spec_cwd = await _resolve_agent_spec_cwd(target.conv, agent_store, agent_cache)
            try:
                workspace = await validate_workspace(
                    host_registry=host_registry,
                    host_id=host_id,
                    workspace=body.workspace,
                    spec_cwd=spec_cwd,
                    host_name_for_errors=target.host.name,
                )
            except WorkspaceValidationError as exc:
                raise HTTPException(status_code=400, detail=exc.message) from exc
        else:
            _logger.warning(
                "launch_runner: workspace boundary validation skipped for "
                "session %s (router built without an agent cache)",
                body.session_id,
            )

        if body.git is not None:
            from omnigent.host.git_worktree import WorktreeError, validate_branch_name

            try:
                validate_branch_name(body.git.branch_name)
            except WorktreeError as exc:
                raise HTTPException(status_code=400, detail=exc.message) from exc

        # Resolve the harness before creating host-side state.
        harness: str | None = None
        if agent_store is not None and agent_cache is not None:
            harness = await _resolve_agent_harness(target.conv, agent_store, agent_cache)

        from omnigent.server.session_harness_accounts import (
            require_harness_account_idle_transition,
            selected_harness_account,
            validate_harness_account_on_connection,
        )

        require_harness_account_idle_transition(body.session_id)
        harness_account_id = selected_harness_account(target.conv.labels)
        if harness_account_id is not None:
            if not supports_harness_accounts(target.host, conn):
                raise HTTPException(409, "Host does not support harness accounts")
            await validate_harness_account_on_connection(
                host_registry, conn, harness, harness_account_id
            )

        if isinstance(body, SwitchHostRequest):
            return await move_runner(
                request,
                target,
                workspace,
                target.conv.harness_override or harness,
                harness_account_id,
            )

        git_branch: str | None = None
        worktree = None

        async def _rollback_worktree() -> None:
            """Remove a worktree created by this request."""
            if worktree is None:
                return
            from omnigent.server.routes._host_worktree import (
                WorktreeProxyError,
                remove_worktree_on_host,
            )

            try:
                await remove_worktree_on_host(
                    host_registry=host_registry,
                    host_conn=conn,
                    worktree_path=worktree.worktree_path,
                    branch=worktree.branch,
                    delete_branch=body.git is None or not body.git.existing_branch,
                )
            except WorktreeProxyError:
                _logger.warning(
                    "Best-effort worktree rollback failed for session %s (%s)",
                    body.session_id,
                    worktree.worktree_path,
                    exc_info=True,
                )

        async def _rollback_failed_launch() -> None:
            """Clear state created by a failed runner launch."""
            _logger.error(
                "Runner launch failed; clearing binding",
                extra=debug_event(
                    "runner_launch_failed",
                    session_id=body.session_id,
                    runner_id=runner_id,
                    stage="runner_launch",
                ),
            )
            await asyncio.to_thread(conversation_store.clear_host_binding, body.session_id)
            try:
                if worktree is not None or (body.git is not None and body.git.existing_worktree):
                    from omnigent.server.routes._host_worktree import WORKTREE_ROOT_LABEL_KEY

                    previous_root = target.conv.labels.get(WORKTREE_ROOT_LABEL_KEY)
                    if previous_root is None:
                        await asyncio.to_thread(
                            conversation_store.delete_label,
                            body.session_id,
                            WORKTREE_ROOT_LABEL_KEY,
                        )
                    else:
                        await asyncio.to_thread(
                            conversation_store.set_labels,
                            body.session_id,
                            {WORKTREE_ROOT_LABEL_KEY: previous_root},
                        )
            finally:
                await _rollback_worktree()

        binding_token = secrets.token_urlsafe(32)
        runner_id = token_bound_runner_id(binding_token)

        launch_lock = _runner_launch_locks.setdefault(body.session_id, asyncio.Lock())
        waited_for_launch = launch_lock.locked()
        async with launch_lock:
            if waited_for_launch:
                current = await asyncio.to_thread(
                    conversation_store.get_conversation,
                    body.session_id,
                )
                if current is None:
                    raise HTTPException(status_code=404, detail="session not found")
                if current.runner_id is not None:
                    raise HTTPException(
                        status_code=400,
                        detail="session already has a runner bound",
                    )

            if body.git is not None:
                if body.git.existing_worktree:
                    git_branch = body.git.branch_name
                else:
                    from omnigent.server.routes._host_worktree import (
                        WorktreeHostUnavailableError,
                        WorktreeProxyError,
                        create_worktree_on_host,
                    )

                    try:
                        worktree = await create_worktree_on_host(
                            host_registry=host_registry,
                            host_conn=conn,
                            repo_path=workspace,
                            branch_name=body.git.branch_name,
                            base_branch=body.git.base_branch,
                            existing_branch=body.git.existing_branch,
                        )
                    except WorktreeHostUnavailableError as exc:
                        raise HTTPException(status_code=409, detail=exc.message) from exc
                    except WorktreeProxyError as exc:
                        raise HTTPException(status_code=400, detail=exc.message) from exc
                    workspace = worktree.workspace or worktree.worktree_path
                    git_branch = worktree.branch

            try:
                await host_registry.admit_launch(
                    conn,
                    body.session_id,
                    allow_unbound=True,
                    transfer_from_host_id=target.conv.host_id,
                )
            except BaseException:
                await _rollback_worktree()
                raise

            bound = await asyncio.to_thread(
                conversation_store.set_runner_id,
                body.session_id,
                runner_id,
            )
            if not bound:
                await _rollback_worktree()
                raise HTTPException(
                    status_code=400,
                    detail="session already has a runner bound",
                )

            async def persist_binding() -> None:
                """Record cleanup identity before making the new binding visible."""
                if worktree is not None:
                    from omnigent.server.routes._host_worktree import (
                        WORKTREE_ROOT_LABEL_KEY,
                        worktree_root_fingerprint,
                    )

                    root = worktree.worktree_path
                    await asyncio.to_thread(
                        conversation_store.set_labels,
                        body.session_id,
                        {WORKTREE_ROOT_LABEL_KEY: worktree_root_fingerprint(root)},
                    )
                elif body.git is not None and body.git.existing_worktree:
                    from omnigent.server.routes._host_worktree import (
                        WORKTREE_ROOT_LABEL_KEY,
                        recorded_worktree_root,
                    )

                    fingerprint = target.conv.labels.get(WORKTREE_ROOT_LABEL_KEY)
                    if (
                        fingerprint is not None
                        and recorded_worktree_root(workspace, fingerprint) is None
                    ):
                        await asyncio.to_thread(
                            conversation_store.delete_label,
                            body.session_id,
                            WORKTREE_ROOT_LABEL_KEY,
                        )
                await asyncio.to_thread(
                    conversation_store.set_host_id,
                    body.session_id,
                    host_id,
                    workspace,
                    git_branch,
                )

            persist_task = asyncio.create_task(persist_binding())
            try:
                await asyncio.shield(persist_task)
            except BaseException as exc:

                async def _settle_and_rollback() -> None:
                    with contextlib.suppress(BaseException):
                        _ = await persist_task
                    await _rollback_failed_launch()

                if isinstance(exc, asyncio.CancelledError):
                    cleanup_task = asyncio.create_task(_settle_and_rollback())
                    _track_runner_launch_cleanup(cleanup_task)
                else:
                    await _settle_and_rollback()
                raise

        set_current_runner_id(runner_id)
        add_audit_attrs(runner_id=runner_id)
        _logger.info(
            "Session bound to runner",
            extra=debug_event(
                "session_runner_bound",
                session_id=body.session_id,
                runner_id=runner_id,
                operation="launch",
                stage="runner_launch",
            ),
        )
        try:
            await request_launch(
                target.conv, conn, workspace, binding_token, harness, harness_account_id
            )
        except (HTTPException, OmnigentError):
            await _rollback_failed_launch()
            raise

        # The runner is bound to a session carried in the body (not the request
        # path); the middleware promotes a bag session_id to the audit row's
        # session_id column. Host is an attribute.
        add_audit_attrs(session_id=body.session_id, host_id=host_id, runner_id=runner_id)
        return {
            "runner_id": runner_id,
            "status": "launching",
        }

    async def move_runner(
        request: Request,
        target: HostLaunchTarget,
        workspace: str,
        harness: str | None,
        harness_account_id: str | None,
    ) -> dict[str, Any]:
        from omnigent.harness_availability import harness_launch_availability
        from omnigent.server.host_transition import require_destination_ready, require_idle_host
        from omnigent.server.routes._host_worktree import WORKTREE_ROOT_LABEL_KEY
        from omnigent.server.routes._sessions.helpers import _spawn_superseded_runner_stop
        from omnigent.stores.conversation_store.sqlalchemy_store import (
            SqlAlchemyConversationStore,
        )

        conv, conn = target.conv, target.conn
        readiness = target.host.configured_harnesses
        if harness and CAP_REFRESH_HARNESSES in conn.hello.capabilities:
            refreshed = await _proxy_refresh_harnesses(host_registry=host_registry, host_conn=conn)
            if refreshed.get("status") != "ok":
                raise HTTPException(409, "Could not check the destination harness.")
            readiness = refreshed.get("configured_harnesses")
        if harness_launch_availability(harness, readiness)[0] is False:
            raise OmnigentError(
                "Configure this agent harness on the destination host first.",
                code=ErrorCode.HARNESS_NOT_CONFIGURED,
            )

        async def admit() -> None:
            await host_registry.admit_launch(
                conn,
                conv.id,
                allow_unbound=conv.host_id is None,
                transfer_from_host_id=conv.host_id,
            )
            if host_registry.get(conn.host_id) is not conn:
                raise HTTPException(409, "Destination host connection changed.")

        await admit()
        # Workspace validation and host admission can outlive the initial idle check.
        await require_idle_host(conv, conversation_store)
        token = secrets.token_urlsafe(32)
        runner_id = token_bound_runner_id(token)
        store = cast(SqlAlchemyConversationStore, conversation_store)

        async def change(phase: Literal["reserve", "confirm", "restore"]) -> bool:
            return await asyncio.to_thread(
                store.switch_host_if_unchanged,
                conv,
                phase=phase,
                runner_id=runner_id,
                host_id=conn.host_id,
                workspace=workspace,
                worktree_label=WORKTREE_ROOT_LABEL_KEY,
            )

        async def rollback() -> None:
            try:
                await change("restore")
            finally:
                _spawn_superseded_runner_stop(conv.id, conn.host_id, runner_id, host_registry)

        # Owner token minting and the tunnel handshake both resolve the session by runner ID.
        reservation = asyncio.create_task(change("reserve"))
        try:
            if not await asyncio.shield(reservation):
                raise HTTPException(409, "Chat binding changed. Reopen Switch host.")
            launched = await request_launch(
                conv, conn, workspace, token, harness, harness_account_id
            )
            if launched != runner_id:
                raise HTTPException(502, "Destination did not confirm the requested runner.")
            connection = await require_destination_ready(
                request, store, conv.id, runner_id, conn.host_id, workspace
            )
            await admit()
        except BaseException:
            with anyio.CancelScope(shield=True):
                if await reservation:
                    await rollback()
            raise

        async def settle() -> None:
            try:
                if not await change("confirm"):
                    raise HTTPException(409, "Chat binding changed. Reopen Switch host.")
                # Check for inputs that arrived while the destination was provisional,
                # including writes that raced the binding check itself.
                await require_idle_host(conv, conversation_store)
                if request.app.state.runner_router.runner_connection(runner_id) is not connection:
                    raise HTTPException(409, "Destination runner disconnected during setup.")
            except BaseException:
                await rollback()
                raise
            if conv.host_id and conv.runner_id:
                _spawn_superseded_runner_stop(conv.id, conv.host_id, conv.runner_id, host_registry)

        task = asyncio.create_task(settle())
        try:
            await asyncio.shield(task)
        except asyncio.CancelledError:
            with anyio.CancelScope(shield=True):
                await task
            raise
        set_current_runner_id(runner_id)
        add_audit_attrs(runner_id=runner_id)
        return {"runner_id": runner_id, "status": "ready"}

    async def request_launch(
        conv: Conversation,
        conn: HostConnection,
        workspace: str,
        binding_token: str,
        harness: str | None,
        harness_account_id: str | None,
    ) -> str | None:
        request_id = secrets.token_hex(8)
        future: asyncio.Future[dict[str, str | None]] = asyncio.get_running_loop().create_future()
        conn.pending_launches[request_id] = future

        launch_frame = encode_host_frame(
            HostLaunchRunnerFrame(
                request_id=request_id,
                binding_token=binding_token,
                workspace=workspace,
                session_id=conv.id,
                harness=harness,
                harness_account_id=harness_account_id,
                inference_config=(
                    conv.inference_snapshot["runtime_config"] if conv.inference_snapshot else None
                ),
                superseded_runner_ids=(),
            )
        )
        try:
            host_registry.send_text(conn, launch_frame)
        except ConnectionError:
            conn.pending_launches.pop(request_id, None)
            raise HTTPException(
                status_code=409,
                detail="host connection was replaced",
            ) from None

        launch_timeout_s = resolve_launch_timeout_s()
        try:
            result = await asyncio.wait_for(
                future,
                timeout=launch_timeout_s,
            )
        except TimeoutError:
            raise HTTPException(
                status_code=504,
                detail=(
                    f"host did not respond to launch request within "
                    f"{launch_timeout_s:g}s (raise {LAUNCH_TIMEOUT_ENV_VAR} "
                    f"if this launch needs longer)"
                ),
            ) from None

        finally:
            conn.pending_launches.pop(request_id, None)

        if result.get("status") == "failed":
            refusal_code = classify_launch_refusal(
                result.get("error_code"),
                result.get("error"),
                workspace,
            )
            if refusal_code == HARNESS_NOT_CONFIGURED_ERROR_CODE:
                # Categorical refusal: the harness isn't configured on
                # the host, so a retry can't succeed without user action
                # (`omnigent setup` on the host machine). Surface the
                # specific code (412) instead of the generic 502.
                raise OmnigentError(
                    f"host failed to launch runner: {result.get('error')}",
                    code=ErrorCode.HARNESS_NOT_CONFIGURED,
                )
            if refusal_code == WORKSPACE_MISSING_ERROR_CODE:
                # Rebuild the message from the authorized, canonical
                # workspace rather than reflecting arbitrary host output.
                raise OmnigentError(
                    f"host failed to launch runner: {workspace_missing_message(workspace)}",
                    code=ErrorCode.WORKSPACE_MISSING,
                )
            raise HTTPException(
                status_code=502,
                detail=f"host failed to launch runner: {result.get('error')}",
            )
        return result.get("runner_id") if result.get("status") == "launched" else None

    @router.get("/hosts/{host_id}/filesystem")
    async def list_host_filesystem_root(
        request: Request,
        host_id: str,
        limit: int = Query(default=_LIST_DIR_DEFAULT_LIMIT, ge=1, le=_LIST_DIR_MAX_LIMIT),
        after: str | None = Query(default=None),
        before: str | None = Query(default=None),
    ) -> dict[str, Any]:
        """
        List the contents of the host daemon's home directory.

        Empty trailing path → forward ``~`` to the host (the host
        expands against its own process owner). Used by the
        Web UI's directory picker to show the "root" view.

        :param request: FastAPI request (for auth).
        :param host_id: Host identifier, e.g.
            ``"host_a1b2c3d4..."``.
        :param limit: Max entries per page.
        :param after: Optional forward pagination cursor (entry
            path), e.g. ``"/Users/corey/projects/m"``.
        :param before: Optional backward pagination cursor.
        :returns: ``{"object": "list", "data": [...], "has_more": bool}``
            mirroring the existing session-scoped filesystem
            endpoint shape.
        :raises HTTPException: 404 if host not found, 403 if not
            owned by caller, 409 if host is offline, 504 on host
            timeout, 502 on host I/O failure.
        """
        return await _list_host_filesystem(
            request=request,
            host_id=host_id,
            path="~",
            limit=limit,
            after=after,
            before=before,
        )

    @router.get("/hosts/{host_id}/filesystem/{path:path}")
    async def list_host_filesystem(
        request: Request,
        host_id: str,
        path: str,
        limit: int = Query(default=_LIST_DIR_DEFAULT_LIMIT, ge=1, le=_LIST_DIR_MAX_LIMIT),
        after: str | None = Query(default=None),
        before: str | None = Query(default=None),
    ) -> dict[str, Any]:
        """
        List the contents of a directory on a host.

        Used by the Web UI's directory picker (and stat-style
        existence checks) to render the host's filesystem before
        any runner exists. Owner-scoped: only the host owner can
        browse. NOT scoped to a session — this endpoint exposes
        the entire host filesystem to the authenticated host owner
        per ``designs/SESSION_WORKSPACE_SELECTION.md`` "Security
        surface".

        :param request: FastAPI request (for auth).
        :param host_id: Host identifier.
        :param path: Absolute path on the host (e.g.
            ``"/Users/corey/universe"``) OR a tilde-prefixed
            path (``"~/foo"``). The host expands ``~`` itself.
            FastAPI's ``:path`` converter strips the leading
            ``/`` from the URL, so we re-add it for absolute paths.
        :param limit: Max entries per page.
        :param after: Optional forward pagination cursor.
        :param before: Optional backward pagination cursor.
        :returns: ``{"object": "list", "data": [...], "has_more": bool}``.
        :raises HTTPException: 404 (host or path missing), 403
            (not owner), 409 (offline), 400 (path validation),
            504 (timeout), 502 (host I/O).
        """
        # FastAPI's :path converter strips the leading slash from
        # the URL match. Re-add it for POSIX paths; leave tilde,
        # Windows drive-letter, and UNC paths alone (prefixing /
        # would turn C:/Users/me into /C:/Users/me).
        path = restore_host_filesystem_url_path(path)
        return await _list_host_filesystem(
            request=request,
            host_id=host_id,
            path=path,
            limit=limit,
            after=after,
            before=before,
        )

    async def _list_host_filesystem(
        *,
        request: Request,
        host_id: str,
        path: str,
        limit: int,
        after: str | None,
        before: str | None,
    ) -> dict[str, Any]:
        """
        Shared implementation for the filesystem endpoints.

        Authorizes (owner check), looks up the live host, validates
        the path shape, sends ``host.list_dir``, and returns the
        result in the runner-compatible response shape.

        :param request: FastAPI request (for auth).
        :param host_id: Host identifier.
        :param path: Already-normalized path (absolute or tilde).
        :param limit: Max entries.
        :param after: Forward cursor.
        :param before: Backward cursor.
        :returns: Listing dict with ``object``, ``data``, ``has_more``.
        :raises HTTPException: See per-route docstrings for codes.
        """
        # require_user: unauthenticated callers 401 instead of slipping
        # past the owner check below as None (see get_host above).
        user_id = require_user(request, auth_provider)

        # Owner check: load the host record, fail with 404 if it
        # doesn't exist (don't leak existence to non-owners), fail
        # with 403 only when an authenticated caller doesn't own it.
        host = await asyncio.to_thread(host_store.get_host, host_id)
        if host is None:
            raise HTTPException(status_code=404, detail="host not found")
        if user_id is not None and host.user_id != user_id:
            raise HTTPException(status_code=403, detail="not your host")

        if "\x00" in path:
            raise HTTPException(
                status_code=400,
                detail="path must not contain NUL bytes",
            )

        conn = host_registry.get(host.host_id)
        if conn is None:
            raise _host_absent_error(host)

        result = await _proxy_list_dir(
            host_registry=host_registry,
            host_conn=conn,
            path=path,
            limit=limit,
            after=after,
            before=before,
        )

        if result.get("status") == "failed":
            # Unexpected I/O failure on the host.
            raise HTTPException(
                status_code=502,
                detail=f"host list_dir failed: {result.get('error') or 'unknown error'}",
            )

        # Missing path (host returned ok with an error message) maps
        # to 404 so the Web UI can distinguish "browse a path that
        # doesn't exist" from "host is broken".
        if result.get("error") and not result.get("entries"):
            raise HTTPException(
                status_code=404,
                detail=str(result.get("error")),
            )

        # Shape mirrors GET /v1/sessions/{id}/resources/environments/default/filesystem
        # so the Web UI can reuse fetchWorkspaceDirectory etc.
        return {
            "object": "list",
            "data": result.get("entries", []),
            "has_more": bool(result.get("has_more", False)),
        }

    @router.post("/hosts/{host_id}/directories")
    async def create_host_directory(
        request: Request,
        host_id: str,
        body: CreateDirectoryRequest,
    ) -> dict[str, Any]:
        """
        Create a new directory on a host.

        Backs the Web UI workspace picker's "New folder" action so a
        user can make a fresh directory to start a session in without
        dropping to a terminal. Owner-scoped exactly like the
        filesystem browse endpoints (``GET /v1/hosts/{id}/filesystem``):
        only the host owner can create directories, and — like browse —
        this is NOT scoped to a session. The workspace-boundary check
        still runs at session-create time, so creating a directory here
        does not by itself grant an agent access to it.

        :param request: FastAPI request (for auth).
        :param host_id: Host identifier, e.g. ``"host_a1b2c3d4..."``.
        :param body: Request body carrying the absolute (or
            tilde-prefixed) ``path`` to create.
        :returns: ``{"object": "directory", "path": "<created abs path>"}``.
        :raises HTTPException: 404 if host not found, 403 if not owned
            by caller, 409 if host is offline or the directory could not
            be created (already exists / permission denied), 400 on path
            validation, 504 on host timeout, 502 on host I/O failure.
        """
        # require_user: unauthenticated callers 401 instead of slipping
        # past the owner check below as None.
        user_id = require_user(request, auth_provider)

        host = await asyncio.to_thread(host_store.get_host, host_id)
        if host is None:
            raise HTTPException(status_code=404, detail="host not found")
        if user_id is not None and host.user_id != user_id:
            raise HTTPException(status_code=403, detail="not your host")

        path = body.path
        if not path.strip():
            raise HTTPException(status_code=400, detail="path must not be empty")
        if "\x00" in path:
            raise HTTPException(
                status_code=400,
                detail="path must not contain NUL bytes",
            )
        # Absolute or tilde-prefixed only — the host needs a path it can
        # resolve on its own; a relative path has no stable meaning here.
        if not (path.startswith(("/", "~", "\\\\")) or _is_windows_absolute_path(path)):
            raise HTTPException(
                status_code=400,
                detail="path must be absolute or tilde-prefixed",
            )

        conn = host_registry.get(host.host_id)
        if conn is None:
            raise _host_absent_error(host)

        result = await _proxy_create_dir(
            host_registry=host_registry,
            host_conn=conn,
            path=path,
        )

        if result.get("status") == "failed":
            # Unexpected I/O failure on the host.
            raise HTTPException(
                status_code=502,
                detail=f"host create_dir failed: {result.get('error') or 'unknown error'}",
            )
        # Expected filesystem error (already exists / permission denied /
        # parent is a file) → 409 Conflict with the host's message, so
        # the picker can show "directory already exists" inline.
        if result.get("error"):
            raise HTTPException(
                status_code=409,
                detail=str(result.get("error")),
            )

        return {
            "object": "directory",
            "path": result.get("path"),
        }

    @router.websocket("/hosts/{host_id}/harnesses/{harness}/login")
    async def harness_login_terminal(websocket: WebSocket, host_id: str, harness: str) -> None:
        """Open an owner-only interactive sign-in on the selected host."""
        account_id = websocket.query_params.get("account_id")
        if account_id is not None:
            if not re.fullmatch(HARNESS_ACCOUNT_ID_PATTERN, account_id):
                await websocket.close(code=4400)
                return
            harness = harness.removesuffix("-native")
            if f"{harness}-native" not in HARNESS_ACCOUNT_HARNESSES:
                await websocket.close(code=4404)
                return
        elif not flags.enabled(Feature.HARNESS_INSTALL) or harness not in UI_LOGIN_COMMANDS:
            await websocket.close(code=4404)
            return
        try:
            user_id = require_user(cast(Request, websocket), auth_provider)
        except OmnigentError:
            await websocket.close(code=4403)
            return
        host = await asyncio.to_thread(host_store.get_host, host_id)
        if host is None:
            await websocket.close(code=4404)
            return
        owner = RESERVED_USER_LOCAL if user_id is None else user_id
        if host.sandbox_provider is not None or (
            (user_id is not None or account_id is not None) and host.user_id != owner
        ):
            await websocket.close(code=4403)
            return
        conn = host_registry.get(host.host_id)
        if conn is None:
            await websocket.close(code=4404)
            return
        if (
            conn.owner not in {None, host.user_id}
            or conn.account_generation != host.account_generation
            or conn.account_generation != account_generation(owner)
        ):
            await websocket.close(code=4403)
            return
        if account_id is not None:
            if not supports_harness_accounts(host, conn):
                await websocket.close(code=4404)
                return
        elif harness not in setup_capabilities(host, conn)["login_harnesses"]:
            await websocket.close(code=4404)
            return

        async def open_login(channel_id: str) -> None:
            # Keep the existing Claude operation compatible with older hosts.
            params: dict[str, object] = {"channel_id": channel_id}
            if harness != "claude":
                params["harness"] = harness
            if account_id is not None:
                params["account_id"] = account_id
            await request_host_terminal(
                host_registry,
                conn,
                HostTerminalRequestFrame(
                    uuid.uuid4().hex,
                    f"{harness}-login",
                    "~",
                    "claude_login" if harness == "claude" else "harness_login",
                    params,
                ),
            )
            if f"{harness}-native" in HARNESS_ACCOUNT_HARNESSES:
                await asyncio.to_thread(
                    host_store.harness_identities.forget_login,
                    owner,
                    f"{harness}-native",
                    Profile(host_id=host.host_id, account_id=account_id),
                )

        await relay_host_terminal(websocket, conn, host_registry, open_login)

    @router.post("/hosts/{host_id}/harnesses/refresh")
    async def refresh_host_harnesses(
        request: Request,
        host_id: str,
    ) -> dict[str, Any]:
        """Force an immediate full harness-readiness probe on a host."""
        if not flags.enabled(Feature.HARNESS_INSTALL):
            raise HTTPException(status_code=404, detail="not found")

        user_id = require_user(request, auth_provider)
        host = await asyncio.to_thread(host_store.get_host, host_id)
        if host is None:
            raise HTTPException(status_code=404, detail="host not found")
        if user_id is not None and host.user_id != user_id:
            raise HTTPException(status_code=403, detail="not your host")

        conn = host_registry.get(host.host_id)
        if conn is None:
            raise _host_absent_error(host)
        if CAP_REFRESH_HARNESSES not in conn.hello.capabilities:
            raise OmnigentError(
                (
                    f"host '{conn.hello.name}' does not support immediate harness refresh; "
                    "use the latest readiness reported by the host"
                ),
                code=ErrorCode.REFRESH_UNSUPPORTED,
            )

        result = await _proxy_refresh_harnesses(
            host_registry=host_registry,
            host_conn=conn,
        )
        if result.get("status") == "failed":
            raise HTTPException(
                status_code=502,
                detail=f"host readiness refresh failed: {result.get('error') or 'unknown error'}",
            )

        refreshed_gateway = optional_str_bool_map(result, "gateway_inference")
        if refreshed_gateway is not None:
            host_registry.record_gateway_inference(host.host_id, refreshed_gateway)
        return {
            "configured_harnesses": result.get("configured_harnesses") or {},
            "gateway_inference": refreshed_gateway,
        }

    @router.post("/hosts/{host_id}/harnesses/{harness}/install")
    async def install_host_harness(
        request: Request,
        host_id: str,
        harness: str,
        update: bool = False,
    ) -> dict[str, Any]:
        """
        Install or update an allowlisted harness CLI on a host.

        Backs the Web UI's New Chat dialog "Install" action so a user can
        install a harness the connected host is missing without dropping to a
        terminal. Owner-scoped like the other host actions: only the host owner
        may install onto it. The host resolves the installer from a built-in
        key and never accepts a command from the client. The route is gated behind
        ``harness_install`` in ``OMNIGENT_FEATURES`` (default off): when
        disabled it returns 404 so the feature is invisible until opted in.

        Concurrent requests for the same (host, harness) coalesce onto one
        in-flight install so a double-click can't fire two global npm installs.

        :param request: FastAPI request (for auth).
        :param host_id: Host identifier, e.g. ``"host_a1b2c3d4..."``.
        :param harness: Harness identifier to install, e.g. ``"claude"``.
        :param update: Run the installer even for a compatible installed harness.
        :returns: ``{"object": "harness_install", "harness": ...,
            "configured_harnesses": {...}, "version": str | None,
            "gateway_inference": {...} | None}``
            — the host's refreshed readiness map so the UI can flip the badge
            without a reconnect, plus its refreshed gateway-inference map
            (``None`` when the host didn't report one).
        :raises HTTPException: 404 when the feature is disabled or the host is
            unknown, 400 when the harness is not UI-installable, 403 when the
            caller is not the host owner, 409 when the host is offline or its
            daemon is too old to install harnesses, 502 on a host-side install
            failure, 504 on host timeout.
        """
        # A disabled route is indistinguishable from a non-existent one, so
        # the feature is fully dark until the deployment opts in.
        if not flags.enabled(Feature.HARNESS_INSTALL):
            raise HTTPException(status_code=404, detail="not found")

        # Allowlist (400) is checked before the ownership check (403) so error
        # codes can't be used to enumerate host ownership. Never trust the
        # client: the server is the source of truth for what is installable.
        if harness not in ui_installable_harnesses():
            raise HTTPException(
                status_code=400,
                detail=f"harness {harness!r} is not installable from the UI",
            )

        # require_user: unauthenticated callers 401 instead of slipping past
        # the owner check below as None.
        user_id = require_user(request, auth_provider)

        host = await asyncio.to_thread(host_store.get_host, host_id)
        if host is None:
            raise HTTPException(status_code=404, detail="host not found")
        if user_id is not None and host.user_id != user_id:
            raise HTTPException(status_code=403, detail="not your host")

        conn = host_registry.get(host.host_id)
        if conn is None:
            raise _host_absent_error(host)

        # Coalesce concurrent installs of the same harness FAMILY onto one
        # in-flight request so a double-click (or `codex` + `codex-native`, which
        # resolve to the same npm package) can't launch two global npm installs
        # (npm's global writes aren't race-safe). Keyed on the resolved install
        # key, not the raw spelling. The map lives on the connection, so it's
        # discarded when the host disconnects.
        #
        # Cleanup is tied to the task's completion (add_done_callback), not the
        # awaiter, and every caller awaits under a shield: if this request is
        # cancelled (client disconnect) mid-install, the shared task keeps
        # running to completion and stays in the map, so a follow-up request
        # coalesces onto it instead of starting a second npm install.
        actions = setup_capabilities(host, conn)
        if update and not actions["harness_update"]:
            raise HTTPException(409, "update the host to update installed harnesses")

        install_key = ui_install_key(harness) or harness
        if harness in MANAGED_HARNESS_BINARIES and harness not in actions["managed_harnesses"]:
            raise HTTPException(409, "Use the manual instructions for this harness on this host.")
        if install_key in VENDOR_INSTALL_KEYS and not actions["vendor_installers"]:
            raise HTTPException(409, "This host does not support managed vendor installs.")
        update_key = f"update:{install_key}"
        if update and (installing := conn.inflight_installs.get(install_key)) is not None:
            await asyncio.shield(installing)
        existing = conn.inflight_installs.get(update_key) or conn.inflight_installs.get(
            install_key
        )
        if existing is None:
            key = update_key if update else install_key
            existing = asyncio.create_task(
                _proxy_install_harness(
                    host_registry=host_registry,
                    host_conn=conn,
                    harness=harness,
                    update=update,
                )
            )
            conn.inflight_installs[key] = existing
            existing.add_done_callback(lambda _t: conn.inflight_installs.pop(key, None))
        result = await asyncio.shield(existing)

        if result.get("status") == "failed":
            raise HTTPException(
                status_code=502,
                detail=f"host install failed: {result.get('error') or 'unknown error'}",
            )

        # An install can flip gateway backing (a freshly installed CLI now
        # resolves the workspace gateway), so take the map the host just
        # recomputed instead of waiting for its next readiness push.
        # Decoded through the same tolerant reader the tunnel path uses: this
        # is a host-supplied reply body, so a non-mapping is "unknown", not a
        # 500 out of ``dict(...)``.
        installed_gateway = optional_str_bool_map(result, "gateway_inference")
        if installed_gateway is not None:
            host_registry.record_gateway_inference(host.host_id, installed_gateway)

        return {
            "object": "harness_install",
            "harness": harness,
            "configured_harnesses": result.get("configured_harnesses") or {},
            "version": result.get("version"),
            # Passed through as-is: ``None`` is "unknown", not "none backed".
            "gateway_inference": installed_gateway,
        }

    @router.post("/hosts/{host_id}/harnesses/{harness}/credential")
    async def store_host_harness_credential(
        request: Request,
        host_id: str,
        harness: str,
        body: StoreHarnessCredentialRequest,
    ) -> dict[str, Any]:
        """
        Write a harness provider credential onto a connected host.

        Backs the Web UI setup dialog's "Add a credential" action so a user can
        configure a Claude / Codex / Pi credential on a connected host without a
        terminal. Owner-scoped, allowlisted, and gated behind
        ``harness_install`` release feature exactly like the install route
        (404 when disabled). The host daemon does the write with the same
        non-interactive core the ``omnigent setup`` wizard uses.

        Security: the server is an authz'd pass-through — it validates
        ownership + the allowlist and forwards the secret over the (TLS) tunnel;
        it never persists the secret or logs it. The secret rides in the request
        body (not the URL), and the frame field is redaction-named so it never
        lands on a telemetry span.

        :param request: FastAPI request (for auth).
        :param host_id: Host identifier.
        :param harness: Harness being configured, e.g. ``"claude"``.
        :param body: The credential payload (kind + secret / gateway / adopt).
        :returns: ``{"object": "harness_credential", "harness": ...,
            "configured_harnesses": {...}, "gateway_inference": {...} | None}``
            — refreshed readiness so the UI can flip the badge without a
            reconnect, plus the refreshed gateway-inference map (``None`` when
            the host didn't report one).
        :raises HTTPException: 404 when disabled or host unknown, 400 when the
            harness isn't UI-configurable or the body is invalid, 403 when not
            the owner, 409 when offline or the host daemon is too old to store
            credentials, 502 on host-side failure, 504 on timeout.
        """
        if not flags.enabled(Feature.HARNESS_INSTALL):
            raise HTTPException(status_code=404, detail="not found")

        # Allowlist before ownership (403) so error codes can't enumerate
        # ownership. Gate on the credential-CONFIGURABLE set (Claude/Codex/Pi),
        # not merely installable — opencode/qwen are installable but env-auth,
        # so the host can't write a credential for them. Rejecting here gives a
        # clean 400 instead of forwarding a frame the host bounces as a 502.
        if harness not in ui_credential_configurable_harnesses():
            raise HTTPException(
                status_code=400,
                detail=f"harness {harness!r} is not configurable from the UI",
            )
        if harness == "deepseek-harness" and body.kind != "key":
            raise HTTPException(status_code=400, detail="DeepSeek Harness requires an API key.")
        if body.kind not in ("key", "gateway", "adopt"):
            raise HTTPException(status_code=400, detail=f"unknown credential kind {body.kind!r}")

        user_id = require_user(request, auth_provider)

        host = await asyncio.to_thread(host_store.get_host, host_id)
        if host is None:
            raise HTTPException(status_code=404, detail="host not found")
        if user_id is not None and host.user_id != user_id:
            raise HTTPException(status_code=403, detail="not your host")

        conn = host_registry.get(host.host_id)
        if conn is None:
            raise _host_absent_error(host)

        frame = HostStoreSecretFrame(
            request_id=secrets.token_hex(8),
            harness=harness,
            kind=body.kind,
            secret_value=body.secret,
            base_url=body.base_url,
            default_model=body.default_model,
            wire_api=body.wire_api,
            env_var=body.env_var,
        )
        # Serialize credential writes to this host: the daemon's write is a
        # non-atomic load→merge→save of config.yaml (twice — entry, then
        # default), so two overlapping writes (a double-click, or key + gateway
        # in quick succession) could interleave and clobber a sibling providers:
        # entry. The lock lives on the connection, so it's discarded when the
        # host disconnects.
        async with conn.credential_write_lock:
            result = await _proxy_store_secret(
                host_registry=host_registry,
                host_conn=conn,
                frame=frame,
            )

        if result.get("status") == "failed":
            # The host's reason is non-secret (validation / write failure).
            raise HTTPException(
                status_code=502,
                detail=f"host credential write failed: {result.get('error') or 'unknown error'}",
            )

        # Pointing a family at the workspace gateway is exactly what this write
        # does, so record the recomputed map now rather than on the host's next
        # readiness push.
        # Same tolerant decode as the install route above.
        written_gateway = optional_str_bool_map(result, "gateway_inference")
        if written_gateway is not None:
            host_registry.record_gateway_inference(host.host_id, written_gateway)

        return {
            "object": "harness_credential",
            "harness": harness,
            "configured_harnesses": result.get("configured_harnesses") or {},
            # Passed through as-is: ``None`` is "unknown", not "none backed".
            "gateway_inference": written_gateway,
        }

    @router.get("/hosts/{host_id}/credentials/detected")
    async def detect_host_credentials(
        request: Request,
        host_id: str,
    ) -> dict[str, Any]:
        """List adoptable credentials already present on a connected host.

        Backs the setup dialog's "adopt an existing credential" affordance: the
        host reports which UI-auth-family credentials it already has as
        NON-secret descriptors (family + source label + env var name), so the UI
        can offer a one-click "Use it". Owner-scoped and flag-gated like the
        credential-write route (404 when disabled). Never returns a secret value.

        :param request: FastAPI request (for auth).
        :param host_id: Host identifier.
        :returns: ``{"object": "detected_credentials", "credentials": [...]}``.
        :raises HTTPException: 404 when disabled or host unknown, 403 when not
            the owner, 409 when offline or the host daemon is too old to detect
            credentials, 502/504 on host failure/timeout.
        """
        if not flags.enabled(Feature.HARNESS_INSTALL):
            raise HTTPException(status_code=404, detail="not found")

        user_id = require_user(request, auth_provider)

        host = await asyncio.to_thread(host_store.get_host, host_id)
        if host is None:
            raise HTTPException(status_code=404, detail="host not found")
        if user_id is not None and host.user_id != user_id:
            raise HTTPException(status_code=403, detail="not your host")

        conn = host_registry.get(host.host_id)
        if conn is None:
            raise _host_absent_error(host)

        result = await _proxy_detect_credentials(host_registry=host_registry, host_conn=conn)
        return {
            "object": "detected_credentials",
            "credentials": result.get("credentials") or [],
        }

    @router.get("/hosts/{host_id}/worktrees")
    async def list_host_worktrees(
        request: Request,
        host_id: str,
        path: str = Query(...),
    ) -> dict[str, Any]:
        """
        List the git worktrees of a repository on a host.

        Used by the Web UI's new-session worktree picker to show the
        worktrees a session can start in directly. Owner-scoped exactly
        like the filesystem browse endpoints; NOT scoped to a session.
        A path that is not a git repository is reported as 400 so the
        picker can quietly fall back to "no worktrees".

        :param request: FastAPI request (for auth).
        :param host_id: Host identifier, e.g. ``"host_a1b2c3d4..."``.
        :param path: Absolute path inside the repo on the host to list
            worktrees for, e.g. ``"/Users/alice/myrepo"``.
        :returns: ``{"object": "list", "data": [{path, branch,
            is_main, detached, updated_at?}, ...]}`` (main first).
        :raises HTTPException: 404 if host not found, 403 if not owned
            by caller, 409 if host is offline/unresponsive, 400 on path
            validation or a non-git path.
        """
        from omnigent.server.routes._host_worktree import (
            WorktreeHostUnavailableError,
            WorktreeProxyError,
            list_worktrees_on_host,
        )

        # require_user: unauthenticated callers 401 instead of slipping
        # past the owner check below as None.
        user_id = require_user(request, auth_provider)

        host = await asyncio.to_thread(host_store.get_host, host_id)
        if host is None:
            raise HTTPException(status_code=404, detail="host not found")
        if user_id is not None and host.user_id != user_id:
            raise HTTPException(status_code=403, detail="not your host")

        if not path.strip():
            raise HTTPException(status_code=400, detail="path must not be empty")
        if "\x00" in path:
            raise HTTPException(status_code=400, detail="path must not contain NUL bytes")

        conn = host_registry.get(host.host_id)
        if conn is None:
            raise _host_absent_error(host)

        try:
            worktrees = await list_worktrees_on_host(
                host_registry=host_registry,
                host_conn=conn,
                repo_path=path,
            )
        except WorktreeHostUnavailableError as exc:
            raise HTTPException(status_code=409, detail=exc.message) from exc
        except WorktreeProxyError as exc:
            # Not a git repo / git failure — user-correctable; the picker
            # treats this as "no worktrees here".
            raise HTTPException(status_code=400, detail=exc.message) from exc

        return {"object": "list", "data": worktrees}

    return router
