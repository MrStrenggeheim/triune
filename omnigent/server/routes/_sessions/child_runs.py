# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
# Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
"""Turn a harness's evidence about a child agent's run into the state every view reads."""

from __future__ import annotations

import asyncio
from collections.abc import Mapping
from dataclasses import replace

from omnigent.entities import Conversation
from omnigent.runner.launch_failure import classify_native_turn_error
from omnigent.server.routes._sessions.common import (
    _EXTERNAL_SESSION_STATUS_TYPE,
    _session_active_response_cache,
)
from omnigent.server.routes._sessions.helpers import (
    _is_codex_native_subagent,
    _persist_session_status_error_labels,
    _publish_child_status_to_parent,
    _publish_status,
    _read_session_live_status,
)
from omnigent.server.routes._sessions.orchestration import _is_codex_turn_response
from omnigent.server.schemas import ErrorDetail
from omnigent.server.subagent_activity import (
    RUN_LABEL,
    ChildRun,
    begin_child_run,
    child_run_ended,
    end_child_run,
    native_subagent_terminal_status,
    parse_child_run,
)
from omnigent.stores import ConversationStore


def reported_run(
    child: Conversation, event_type: str, data: Mapping[str, object]
) -> ChildRun | None:
    """Read which run a status report is about. A native Codex child's turn is its run."""
    if child.kind != "sub_agent":
        return None
    is_status = event_type == _EXTERNAL_SESSION_STATUS_TYPE
    run = parse_child_run(data.get("run"), ended=not is_status)
    turn = data.get("response_id")
    if run is None and is_status and _is_codex_native_subagent(child):
        return ChildRun(turn) if _is_codex_turn_response(turn) else None
    return run


async def is_known_start(
    child: Conversation, run: ChildRun | None, store: ConversationStore
) -> bool:
    """Whether a reported start repeats what the child's state says, or arrives after the end."""
    if run is None:
        return False
    if child.labels.get(RUN_LABEL) == run.run_id and _is_running(child):
        turn = _session_active_response_cache.get(child.id)
        return turn == run.run_id or not _is_codex_native_subagent(child)
    return await asyncio.to_thread(child_run_ended, store, child, run.run_id)


async def stale_child_end(
    child: Conversation, run: ChildRun | None, response_id: str | None, store: ConversationStore
) -> bool:
    """Keep a delayed end from replacing a newer child run or a managed Codex turn."""
    active = _session_active_response_cache.get(child.id)
    if _is_codex_turn_response(active) and _is_codex_turn_response(response_id):
        if active != response_id:
            return True
    current = child.labels.get(RUN_LABEL)
    if not current:
        return False
    if run is None:
        # A legacy quiet-log notification cannot close a named run.
        return response_id is None and _is_running(child)
    if current == run.run_id:
        return False
    # A previously unseen run may start and finish between observations.
    return _is_running(child) or await asyncio.to_thread(child_run_ended, store, child, run.run_id)


async def begin_reported_run(
    child: Conversation, run: ChildRun | None, store: ConversationStore
) -> None:
    """Let the run that just started decide the child's state."""
    if run is None and _is_codex_native_subagent(child) and _is_running(child):
        return  # Codex also reports that a child works without naming its turn.
    await asyncio.to_thread(begin_child_run, store, child, run.run_id if run else "")


async def end_codex_turn(
    child: Conversation,
    run: ChildRun | None,
    status: str,
    turn_outcome: object,
    error: ErrorDetail | None,
    store: ConversationStore,
) -> None:
    """Record how a native Codex child's turn ended when *status* is an end."""
    outcome = native_subagent_terminal_status(
        status, harness="codex-native", turn_outcome=turn_outcome
    )
    if run is None or outcome is None or not _is_codex_native_subagent(child):
        return
    details = error.model_dump(exclude_none=True) if error else None
    await asyncio.to_thread(end_child_run, store, child, replace(run, outcome=outcome), details)


async def settle_replayed_turn(
    child: Conversation,
    run: ChildRun | None,
    data: Mapping[str, object],
    store: ConversationStore,
) -> None:
    """Apply an end whose live report got lost, unless the child already runs another turn."""
    outcome = native_subagent_terminal_status(
        str(data.get("status")), harness="codex-native", turn_outcome=data.get("turn_outcome")
    )
    if run is None or outcome is None or child.labels.get(RUN_LABEL) != run.run_id:
        return
    if await asyncio.to_thread(child_run_ended, store, child, run.run_id):
        return
    reason = data.get("failure_detail") or data.get("output") if outcome == "failed" else None
    ended = replace(run, outcome=outcome, reason=reason if isinstance(reason, str) else None)
    await publish_child_run_end(child, ended, store)


def _is_running(child: Conversation) -> bool:
    return _read_session_live_status(child.id, child.live_status) == "running"


async def publish_child_run_end(
    child: Conversation, run: ChildRun, store: ConversationStore
) -> None:
    """Record how *run* ended, then put the child at rest in its own and its parent's stream."""
    error = None
    if run.outcome == "failed":
        message = run.reason or "The agent stopped because of an error."
        code = classify_native_turn_error("native_turn_error", message)
        error = ErrorDetail(code=code, message=message)
    elif run.outcome == "cancelled" and run.reason:
        error = ErrorDetail(code="agent_stopped", message=run.reason)
    await asyncio.to_thread(
        end_child_run, store, child, run, error.model_dump(exclude_none=True) if error else None
    )
    previous = _read_session_live_status(child.id, child.live_status)
    if previous == "failed":
        # A lost connection left this behind, and an idle edge alone cannot clear it.
        await _persist_session_status_error_labels(child.id, None, store)
        _publish_status(child.id, "running")
    _publish_status(child.id, "idle")
    if previous == "idle":
        _publish_child_status_to_parent(child.id, None)
