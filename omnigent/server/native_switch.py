# Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
"""Permissions, runner stops and recovery for in-place native harness switches."""

from __future__ import annotations

import asyncio
import logging
from collections.abc import Mapping
from typing import Any

from fastapi import HTTPException

from omnigent.entities import Conversation
from omnigent.errors import ErrorCode, OmnigentError
from omnigent.runner.identity import (
    RUNNER_TUNNEL_TOKEN_HEADER,
    SWITCH_BRIDGE_HEADER,
    token_bound_runner_id,
)
from omnigent.runtime import session_change_signal, session_stream
from omnigent.server.host_registry import HostConnection, HostRegistry
from omnigent.stores import ConversationStore
from omnigent.stores.conversation_store.sqlalchemy_store import SqlAlchemyConversationStore

_logger = logging.getLogger(__name__)


def is_native_switch(conversation: Conversation | None) -> bool:
    """Whether a switch reserved this chat and has not settled yet."""
    state = conversation.workspace_transition if conversation else None
    return state is not None and state.get("kind") == "native_switch"


def approval_after_switch(conv: Conversation, target: str) -> tuple[str | None, bool]:
    """Approval mode a chat continues with in *target*, and whether that is broader.

    Claude's Manual mode asks before every edit and command. Codex does so only in Read
    Only: its next level already edits and runs commands in the workspace. ``None``
    starts a chat that had full access with the machine's own default.
    """
    from omnigent.codex_approval_modes import CODEX_NEXT_TURN_LABEL
    from omnigent.harnesses.claude_native.bridge import _arg_value
    from omnigent.server.routes._sessions.common import (
        _CLAUDE_NATIVE_PERMISSION_MODE_LABEL_KEY,
        _CODEX_NATIVE_COLLABORATION_MODE_LABEL_KEY,
    )
    from omnigent.server.routes._sessions.helpers import _strip_claude_permission_launch_arg

    labels, args = conv.labels, conv.terminal_launch_args or []
    if target == "claude-native":
        reported = labels.get(CODEX_NEXT_TURN_LABEL)
        # A flag, a config value and a permission profile all spell it this way.
        saved = "read-only" if any("read-only" in arg for arg in args) else None
        planning = labels.get(_CODEX_NATIVE_COLLABORATION_MODE_LABEL_KEY) == "plan"
        mode = "read-only" if planning else _agreed_mode(reported, saved)
        if mode == "full-access":
            return None, False
        return "plan" if mode == "read-only" else "default", False
    mode = _agreed_mode(
        labels.get(_CLAUDE_NATIVE_PERMISSION_MODE_LABEL_KEY),
        _arg_value(tuple(args), "--permission-mode"),
    )
    if mode == "plan":
        return "read-only", False
    # Other launch options may limit the chat, for example to fewer tools.
    options, _ = _strip_claude_permission_launch_arg(args)
    if not options and mode in {"auto", "bypassPermissions"}:
        return "approve-for-me" if mode == "auto" else None, False
    return "ask-for-approval", True


def continued_approval(conv: Conversation, target: str, *, confirmed: bool) -> list[str]:
    """Launch options that keep the chat's approval level in *target*, or a refusal."""
    from omnigent.server.execution_defaults import approval_launch

    mode, broader = approval_after_switch(conv, target)
    if broader and not confirmed:
        raise OmnigentError(
            "Codex can edit files and run commands in the workspace without asking. "
            "Confirm broader permissions to continue this chat there.",
            code=ErrorCode.PERMISSION_CONFIRMATION_REQUIRED,
        )
    return approval_launch(target, mode)[0]


def _agreed_mode(reported: str | None, saved: str | None) -> str | None:
    """The mode the harness last reported, unless its next launch would use another."""
    modes = {mode for mode in (reported, saved) if mode}
    return modes.pop() if len(modes) == 1 else None


async def require_switched_runner(
    store: ConversationStore,
    conv: Conversation,
    headers: Mapping[str, str],
    external_session_id: str | None,
) -> None:
    """Accept chat updates during a switch from the reserved runner alone.

    A runner that did not rebuild the chat's history must not record a native session,
    because the switch would then continue without the earlier messages.
    """
    token = headers.get(RUNNER_TUNNEL_TOKEN_HEADER)
    if not token or token_bound_runner_id(token) != conv.runner_id:
        raise HTTPException(409, "Chat harness is changing.")
    if external_session_id is None or conv.external_session_id is not None:
        return
    assert isinstance(store, SqlAlchemyConversationStore) and conv.workspace_transition
    bridge = f"{conv.id}:switch:{conv.workspace_transition['id']}"
    if headers.get(SWITCH_BRIDGE_HEADER) != bridge and await asyncio.to_thread(
        store.has_model_context, conv.id
    ):
        raise HTTPException(409, "Runner did not verify the new recording.")


async def stop_switch_runner(
    session_id: str,
    host_id: str,
    runner_id: str,
    *,
    store: SqlAlchemyConversationStore,
    registry: HostRegistry,
    router: Any,
    conn: HostConnection,
) -> None:
    """Return only once the machine confirms this runner is not running."""
    from omnigent.server.routes._sessions.helpers import _query_host_runner_status
    from omnigent.server.routes._sessions.orchestration import _stop_host_runner_intentionally

    if registry.get(host_id) is not conn:
        raise HTTPException(409, "Machine connection changed.")
    if await _stop_host_runner_intentionally(
        session_id, host_id, runner_id, registry, store, expected_connection=conn
    ):
        return
    # The host owns the process: it answers "unknown" for a runner it refused to
    # start, already reaped, or lost in its own restart.
    status = await _query_host_runner_status(conn, registry, runner_id)
    if status not in {"dead", "unknown"} or router.runner_is_online(runner_id):
        raise HTTPException(503, "Could not confirm the runner stopped.")


def publish_switch_settled(session_id: str, operation_id: str, *, restored: bool) -> None:
    """Release the reservation seen by clients that reconnected during startup."""
    from omnigent.server.workspace_transition import WorkspaceTransitionService

    WorkspaceTransitionService.publish(
        session_id,
        {"id": operation_id, "phase": "failed" if restored else "completed", "blocked": False},
    )


def publish_switch_change(session_id: str) -> None:
    """Drop state read from the previous runner and refresh open clients."""
    from omnigent.server.routes._sessions.helpers import _invalidate_runner_backed_snapshot_state

    _invalidate_runner_backed_snapshot_state(
        session_id, cancel_inflight=True, drop_model_options=True
    )
    session_change_signal.notify(session_id)
    session_stream.publish(
        session_id, {"type": "session.runtime_notices", "conversation_id": session_id}
    )


async def recover_native_switch(
    session_id: str, *, store: SqlAlchemyConversationStore, registry: HostRegistry, router: Any
) -> bool:
    """Restore the original harness of a switch whose server or machine went away.

    The caller holds the chat's relaunch lock, so no live switch owns the reservation.
    """
    conv = await asyncio.to_thread(store.get_conversation, session_id)
    if conv is None or not is_native_switch(conv):
        return False
    conn = registry.get(conv.host_id) if conv.host_id else None
    if conn is None or conv.host_id is None or conv.runner_id is None:
        raise HTTPException(409, "Reconnect this chat's machine to undo the interrupted switch.")
    await stop_switch_runner(
        session_id,
        conv.host_id,
        conv.runner_id,
        store=store,
        registry=registry,
        router=router,
        conn=conn,
    )
    assert conv.workspace_transition is not None
    await asyncio.to_thread(
        store.restore_native_switch,
        session_id,
        operation_id=conv.workspace_transition["id"],
        runner_id=conv.runner_id,
    )
    publish_switch_settled(session_id, conv.workspace_transition["id"], restored=True)
    publish_switch_change(session_id)
    _logger.info("Restored the original harness after an interrupted switch for %s", session_id)
    return True


async def recover_host_switches(
    host_id: str, *, store: SqlAlchemyConversationStore, registry: HostRegistry, router: Any
) -> None:
    """Undo every switch a restart or disconnect interrupted on a machine that is back."""
    from omnigent.server.routes._sessions.helpers import _relaunch_locks

    for session_id in await asyncio.to_thread(store.list_native_switches, host_id):
        lock = _relaunch_locks.setdefault(session_id, asyncio.Lock())
        async with lock:
            try:
                await recover_native_switch(
                    session_id, store=store, registry=registry, router=router
                )
            except Exception:
                # The chat stays blocked. A reconnect or another switch request retries.
                _logger.exception("Could not undo the interrupted switch for %s", session_id)
