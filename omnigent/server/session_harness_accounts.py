# Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
"""Server-owned account selection for personal native harness sessions."""

from __future__ import annotations

import asyncio
import re
from collections.abc import Mapping
from typing import Any

from fastapi import HTTPException, Request

from omnigent.db.workspace_cache import WorkspaceScopedCache
from omnigent.errors import ErrorCode, OmnigentError
from omnigent.harness_aliases import canonicalize_harness
from omnigent.harness_availability import HARNESS_NEEDS_AUTH, reported_harness_availability
from omnigent.host.frames import CAP_HARNESS_ACCOUNTS, CAP_REFRESH_HARNESSES
from omnigent.server.auth import RESERVED_USER_LOCAL
from omnigent.server.host_registry import HARNESS_ACCOUNT_HARNESSES, HostConnection, HostRegistry
from omnigent.server.routes._host_launch import host_absent_error, resolve_host_owner

HARNESS_ACCOUNT_LABEL = "omnigent.harness_account_id"
FORK_ACCOUNT_HOST_LABEL = "omnigent.fork.account_host_id"
account_switches: WorkspaceScopedCache[str, bool] = WorkspaceScopedCache()


def selected_harness_account(labels: Mapping[str, str]) -> str | None:
    """Read the server-owned launch selector and fail closed on invalid stored state."""
    account_id = labels.get(HARNESS_ACCOUNT_LABEL)
    if account_id is not None and not re.fullmatch(r"[0-9a-f]{32}", account_id):
        raise OmnigentError("Invalid stored harness account", code=ErrorCode.CONFLICT)
    return account_id


def require_harness_account_idle_transition(session_id: str) -> None:
    if account_switches.get(session_id):
        raise OmnigentError("Harness account change in progress", code=ErrorCode.CONFLICT)


async def validate_harness_account_on_connection(
    registry: HostRegistry,
    conn: HostConnection,
    harness: str | None,
    account_id: str | None,
) -> None:
    """Validate the account against the exact host tunnel used for the launch."""
    harness = canonicalize_harness(harness)
    if (
        harness is None
        or harness not in HARNESS_ACCOUNT_HARNESSES
        or conn.registered_with_managed_token
    ):
        raise OmnigentError(
            "Harness accounts require a personal native host", code=ErrorCode.CONFLICT
        )
    if CAP_HARNESS_ACCOUNTS not in conn.hello.capabilities:
        raise OmnigentError("Machine does not support harness accounts", code=ErrorCode.CONFLICT)
    if registry.get(conn.host_id) is not conn:
        raise OmnigentError("Machine connection changed", code=ErrorCode.CONFLICT)
    if account_id is None:
        return
    try:
        await registry.request_harness_accounts(conn, harness, "check", account_id=account_id)
    except HTTPException as exc:
        if registry.get(conn.host_id) is not conn:
            raise OmnigentError("Machine connection changed", code=ErrorCode.CONFLICT) from exc
        if exc.status_code == 404:
            raise OmnigentError(
                "Harness account not found on this machine", code=ErrorCode.NOT_FOUND
            ) from exc
        if exc.status_code == 400:
            raise OmnigentError(
                "Invalid or unavailable managed harness account", code=ErrorCode.CONFLICT
            ) from exc
        if exc.status_code == 409:
            raise OmnigentError(
                "Sign in to the selected harness account first", code=ErrorCode.CONFLICT
            ) from exc
        raise OmnigentError(
            "Machine did not confirm harness account sign-in", code=ErrorCode.RUNNER_UNAVAILABLE
        ) from exc
    except (ConnectionError, TimeoutError) as exc:
        raise OmnigentError(
            "Machine did not confirm harness account sign-in", code=ErrorCode.RUNNER_UNAVAILABLE
        ) from exc
    if registry.get(conn.host_id) is not conn:
        raise OmnigentError("Machine connection changed", code=ErrorCode.CONFLICT)


async def require_default_harness_ready(
    registry: HostRegistry, conn: HostConnection, harness: str | None
) -> None:
    """Use fresh default credentials readiness before retiring a named runner."""
    from omnigent.server.routes.hosts import _proxy_refresh_harnesses

    if CAP_REFRESH_HARNESSES not in conn.hello.capabilities:
        raise OmnigentError(
            "Machine cannot check default harness sign-in", code=ErrorCode.CONFLICT
        )
    try:
        result = await _proxy_refresh_harnesses(host_registry=registry, host_conn=conn)
    except (HTTPException, ConnectionError, TimeoutError) as exc:
        raise OmnigentError(
            "Machine did not confirm default harness readiness", code=ErrorCode.RUNNER_UNAVAILABLE
        ) from exc
    if registry.get(conn.host_id) is not conn:
        raise OmnigentError("Machine connection changed", code=ErrorCode.CONFLICT)
    readiness = result.get("configured_harnesses")
    if result.get("status") != "ok" or not isinstance(readiness, dict):
        raise OmnigentError(
            "Machine did not confirm default harness readiness", code=ErrorCode.RUNNER_UNAVAILABLE
        )
    available, reason = reported_harness_availability(harness, readiness)
    if reason == HARNESS_NEEDS_AUTH:
        raise OmnigentError("Sign in to the default harness first", code=ErrorCode.CONFLICT)
    if available is not True:
        raise OmnigentError(
            "Machine did not confirm default harness readiness", code=ErrorCode.RUNNER_UNAVAILABLE
        )


async def require_native_machine_login(
    registry: HostRegistry, conn: HostConnection, harness: str
) -> None:
    """Verify the original login chosen for a harness switch or fork."""
    await require_default_harness_ready(registry, conn, harness)
    if harness == "claude-native":
        login = await registry.request_harness_accounts(conn, harness, "check_default")
        if login.get("signed_in") is not True:
            raise HTTPException(409, "Sign in to Claude on this machine first.")


async def validate_session_harness_account(
    request: Request,
    *,
    user_id: str | None,
    host_id: str | None,
    host_type: str,
    parent_session_id: str | None,
    harness: str | None,
    account_id: str | None,
) -> HostConnection:
    """Authorize the personal host before requesting its account inventory."""
    return await validate_personal_profile(
        host_store=getattr(request.app.state, "host_store", None),
        registry=getattr(request.app.state, "host_registry", None),
        user_id=user_id,
        host_id=host_id,
        host_type=host_type,
        parent_session_id=parent_session_id,
        harness=harness,
        account_id=account_id,
    )


async def validate_personal_profile(
    *,
    host_store: Any,
    registry: HostRegistry | None,
    user_id: str | None,
    host_id: str | None,
    host_type: str,
    parent_session_id: str | None,
    harness: str | None,
    account_id: str | None,
) -> HostConnection:
    """Apply identical owner and registration checks to chats and unattended launches."""
    if (
        host_id is None
        or host_type != "external"
        or parent_session_id is not None
        or host_store is None
        or registry is None
    ):
        raise OmnigentError(
            "Harness accounts require a personal host session", code=ErrorCode.CONFLICT
        )
    owner = RESERVED_USER_LOCAL if user_id is None else user_id
    host = await asyncio.to_thread(
        resolve_host_owner, user_id=owner, host_id=host_id, host_store=host_store
    )
    if host.sandbox_provider is not None:
        raise OmnigentError("Harness accounts require a personal machine", code=ErrorCode.CONFLICT)
    conn = registry.get(host_id)
    if conn is None:
        raise host_absent_error(host)
    if conn.owner != owner or conn.account_generation != host.account_generation:
        raise OmnigentError("Machine connection ownership changed", code=ErrorCode.CONFLICT)
    await validate_harness_account_on_connection(registry, conn, harness, account_id)
    return conn
