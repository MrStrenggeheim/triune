# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
# Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
"""Keep the state of Codex child agents true to what Codex says about their turns.

An app-server hosts its child agents, so they end with it. A later app-server reads the turn
such a child was in as interrupted, and only a live turn as in progress.
"""

from __future__ import annotations

import logging
from collections.abc import Callable, Mapping

import httpx
from websockets.exceptions import WebSocketException

from omnigent.harnesses.claude_native.bridge import url_component
from omnigent.harnesses.codex_native.app_server import CodexAppServerClient
from omnigent.util.json_types import JsonObject

_logger = logging.getLogger(__name__)

RUN_REPEAT_S = 15.0
ENDED_REASON = "Codex was closed or restarted while this agent was working."
_THREAD_LABEL = "omnigent.codex_native.subagent_thread_id"
_TURN_OUTCOMES = {"completed": "completed", "interrupted": "cancelled", "failed": "failed"}


async def watch_child_runs(
    client: httpx.AsyncClient,
    native: CodexAppServerClient,
    parent_session_id: str,
    open_turns: Callable[[], Mapping[str, str]],
) -> None:
    """Settle the children of an earlier app-server, then repeat which turns are still open.

    A repeated start costs the server nothing, and brings back a child it had to show as
    disconnected.

    :param open_turns: Returns the open turn id of each child session, read before every repeat.
    """
    from omnigent.harnesses.codex_native import forwarder as _fwd

    try:
        await _settle_former_children(client, native, parent_session_id)
    except (httpx.HTTPError, ValueError):
        _logger.warning("Could not look up earlier Codex child agents", exc_info=True)
    while True:
        await _fwd._sleep(RUN_REPEAT_S)
        for session_id, turn_id in open_turns().items():
            data: JsonObject = {"status": "running", "response_id": f"codex_{turn_id}"}
            await _report(client, session_id, "external_session_status", data)


async def end_child_runs(client: httpx.AsyncClient, open_turns: Mapping[str, str]) -> None:
    """Report that the app-server is gone and took these child turns with it."""
    for session_id, turn_id in open_turns.items():
        await _report_end(client, session_id, turn_id, "cancelled", ENDED_REASON)


async def _settle_former_children(
    client: httpx.AsyncClient, native: CodexAppServerClient, parent_session_id: str
) -> None:
    """Ask Codex how each child ended that the server still shows as working or disconnected."""
    path = f"/v1/sessions/{url_component(parent_session_id)}/child_sessions"
    response = await client.get(path, params={"limit": "1000"})
    response.raise_for_status()
    for child in response.json()["data"]:
        thread_id = (child.get("labels") or {}).get(_THREAD_LABEL)
        error = child.get("last_task_error") or {}
        if not thread_id or not (child["busy"] or error.get("code") == "runner_disconnected"):
            continue
        try:
            read = await native.request(
                "thread/read", {"threadId": thread_id, "includeTurns": True}
            )
        except (RuntimeError, WebSocketException) as unreadable:
            _logger.info("Codex cannot read child thread %s: %s", thread_id, unreadable)
            continue
        result = read.get("result")
        thread = result.get("thread") if isinstance(result, dict) else None
        if not isinstance(thread, dict):
            continue
        turn = (thread.get("turns") or [{}])[-1]
        failure = turn.get("error")
        outcome = "failed" if failure else _TURN_OUTCOMES.get(turn.get("status"))
        if outcome is None:
            continue
        reason = failure.get("message") if isinstance(failure, dict) else None
        if outcome == "cancelled" and thread.get("status") == {"type": "notLoaded"}:
            reason = ENDED_REASON
        await _report_end(client, child["id"], turn["id"], outcome, reason)


async def _report_end(
    client: httpx.AsyncClient, session_id: str, turn_id: str, outcome: str, reason: str | None
) -> None:
    run: JsonObject = {"id": f"codex_{turn_id}", "outcome": outcome}
    if reason:
        run["reason"] = reason
    await _report(client, session_id, "subagent.status", {"idle": True, "run": run})


async def _report(
    client: httpx.AsyncClient, session_id: str, event_type: str, data: JsonObject
) -> None:
    from omnigent.harnesses.codex_native import forwarder as _fwd

    response = await _fwd._post_session_event(client, session_id, event_type=event_type, data=data)
    _fwd._log_failed_session_event_post(event_type, response)
