# Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
"""Coordinate host moves with event admission under the session relaunch lock."""

from __future__ import annotations

import asyncio
from collections.abc import Iterator
from contextlib import contextmanager

from fastapi import HTTPException, Request

from omnigent.db.workspace_cache import WorkspaceScopedCache
from omnigent.entities import Conversation
from omnigent.errors import ErrorCode, OmnigentError
from omnigent.runtime import pending_elicitations
from omnigent.stores import ConversationStore

_moving: WorkspaceScopedCache[str, bool] = WorkspaceScopedCache()


def host_move_in_progress(session_id: str) -> bool:
    return bool(_moving.get(session_id))


def require_host_ready(session_id: str) -> None:
    if host_move_in_progress(session_id):
        raise OmnigentError(
            "Host switch in progress. Wait for it to finish and try again.",
            code=ErrorCode.CONFLICT,
        )


@contextmanager
def moving_host(session_id: str) -> Iterator[None]:
    require_host_ready(session_id)
    _moving[session_id] = True
    try:
        yield
    finally:
        _moving.pop(session_id, None)


async def require_destination_ready(
    request: Request,
    store: ConversationStore,
    session_id: str,
    runner_id: str,
    host_id: str,
    workspace: str,
) -> object:
    """Wait for this exact spawn, without relaunching it or continuing a turn."""
    from omnigent.server.routes._sessions.common import _HOST_RELAUNCH_RUNNER_CONNECT_TIMEOUT_S
    from omnigent.server.routes._sessions.orchestration import (
        _ensure_native_terminal_ready,
        _ensure_runner_session_initialized,
        _is_native_terminal_session,
    )

    router = request.app.state.runner_router
    connected = await router.wait_for_runner(
        runner_id, timeout_s=_HOST_RELAUNCH_RUNNER_CONNECT_TIMEOUT_S
    )
    # A stop or replacement may have won while the host was spawning.
    current = await asyncio.to_thread(store.get_conversation, session_id)
    if current is None or (current.runner_id, current.host_id, current.workspace) != (
        runner_id,
        host_id,
        workspace,
    ):
        raise HTTPException(409, "Chat binding changed. Reopen Switch host.")
    if not connected:
        raise HTTPException(504, "The destination runner did not connect.")
    connection = router.runner_connection(runner_id)
    if connection is None or not current.agent_id:
        raise HTTPException(409, "The destination runner cannot initialize this chat.")
    routed = router.client_for_session_resources(session_id, conversation=current)
    ready = await _ensure_runner_session_initialized(
        session_id,
        current,
        routed.client,
        store,
        initializer=request.app.state.runner_session_initializer,
        suppress_recovery_turn=True,
        require_success=True,
        trigger="host_switch",
    )
    if not ready and _is_native_terminal_session(current):
        terminal = await _ensure_native_terminal_ready(
            routed.client, session_id, current, persist_resource_event=False, runner_router=router
        )
        if terminal.error:
            raise OmnigentError(terminal.error.message, code=ErrorCode.RUNNER_UNAVAILABLE)
    return connection


async def require_idle_host(conv: Conversation, store: ConversationStore) -> None:
    from omnigent.server.routes._sessions.common import (
        _has_working_background_task,
        _session_terminal_pending_cache,
    )
    from omnigent.server.routes._sessions.helpers import (
        _session_active_response_cache,
        _session_status_from_cache,
    )
    from omnigent.server.routes._sessions.orchestration import _session_is_starting
    from omnigent.server.startup_inputs import STARTUP_LABEL, is_failed_peer_input
    from omnigent.server.workspace_transition import require_workspace_ready

    require_workspace_ready(conv.id, conv)
    if (
        conv.archived
        or _session_status_from_cache(conv.id, conv.live_status) == "running"
        or _session_active_response_cache.get(conv.id)
        or _session_is_starting(conv.id)
        or _has_working_background_task(conv.id)
        or _session_terminal_pending_cache.get(conv.id)
        or conv.pending_elicitation_count
        or pending_elicitations.count_for(conv.id)
        or conv.labels.get(STARTUP_LABEL) == "pending"
        or any(
            not is_failed_peer_input(item)
            for item in await asyncio.to_thread(store.list_pending_inputs, conv.id)
        )
    ):
        raise OmnigentError("Finish pending chat activity first", code=ErrorCode.CONFLICT)
    if conv.runner_id:
        bound = await asyncio.to_thread(
            store.list_runner_session_statuses, conv.runner_id, limit=2
        )
        if any(other != conv.id for other, _ in bound):
            raise OmnigentError(
                "Close chats sharing this runner before switching hosts.",
                code=ErrorCode.CONFLICT,
            )
    if host_move_in_progress(conv.id):
        # Account and harness changes check this separately after parking revoked drafts.
        from omnigent.server.message_queue_store import MessageQueueStore

        await asyncio.to_thread(MessageQueueStore(store).require_empty_for_switch, conv.id)
