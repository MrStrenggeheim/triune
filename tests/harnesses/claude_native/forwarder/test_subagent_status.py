# Modified for Triune.
"""Subagent status tests for Claude-native forwarding."""

from __future__ import annotations

import asyncio
import contextlib
import json
import logging
import os
from pathlib import Path
from typing import Any

import httpx
import pytest

import omnigent.harnesses.claude_native.forwarder as forwarder
from omnigent.harnesses.claude_native.bridge import (
    ClaudeHookRecord,
    record_hook_event,
)
from tests.harnesses.claude_native.forwarder._support import (
    _get_recorded_request,
    _seed_subagent_on_disk,
    _start_recording_server,
)

_FINISHED_RUN: list[dict[str, Any]] = [
    {
        "isSidechain": True,
        "type": "user",
        "uuid": "prompt",
        "timestamp": "2026-01-01T00:00:00Z",
        "message": {"role": "user", "content": "Explore"},
    },
    {
        "isSidechain": True,
        "type": "assistant",
        "uuid": "answer",
        "timestamp": "2026-01-01T00:00:01Z",
        "message": {
            "role": "assistant",
            "content": [{"type": "text", "text": "Done"}],
            "stop_reason": "end_turn",
        },
    },
]


@pytest.mark.asyncio
@pytest.mark.parametrize("failure", ["502", "request_error", "read_timeout"])
async def test_production_loop_recovers_child_after_prolonged_transient_failures(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
    failure: str,
) -> None:
    """The live loop keeps a failed child item pending until AP recovers."""
    caplog.set_level(logging.CRITICAL, logger=forwarder.__name__)
    bridge_dir = tmp_path / "bridge"
    bridge_dir.mkdir()
    transcript_path = tmp_path / "session.jsonl"
    transcript_path.write_text("", encoding="utf-8")
    _seed_subagent_on_disk(
        transcript_path=transcript_path,
        subagent_id="main-loop-recovery",
        agent_type="Explore",
        description="main loop transient recovery",
        tool_use_id="toolu_main_loop_recovery",
        transcript_records=[
            {
                "isSidechain": True,
                "type": "assistant",
                "uuid": "main-loop-message",
                "message": {
                    "role": "assistant",
                    "content": [{"type": "text", "text": "recover me"}],
                },
            }
        ],
    )
    record_hook_event(
        bridge_dir,
        {
            "hook_event_name": "SessionStart",
            "session_id": "claude-main-loop",
            "transcript_path": str(transcript_path),
        },
    )
    child_attempts = 0
    failed_attempts = 0
    delivered_source_ids: list[str] = []
    prolonged_outage = asyncio.Event()
    recovery_gate = asyncio.Event()
    delivered = asyncio.Event()
    recovery_scan = asyncio.Event()
    second_scan = asyncio.Event()
    outage = True
    restart_phase = False
    retry_gate_calls = 0

    async def handler(request: httpx.Request) -> httpx.Response:
        nonlocal child_attempts, failed_attempts
        body = json.loads(request.content.decode("utf-8")) if request.content else {}
        is_batch = isinstance(body, list)
        is_child_item = isinstance(body, dict) and body.get("type") == "external_conversation_item"
        if is_batch or is_child_item:
            child_attempts += 1
            if outage:
                failed_attempts += 1
                if failed_attempts >= 30:
                    prolonged_outage.set()
                    await recovery_gate.wait()
                if failure == "request_error":
                    raise httpx.RequestError("AP unavailable", request=request)
                if failure == "read_timeout":
                    raise httpx.ReadTimeout("AP response lost", request=request)
                return httpx.Response(502, text="bad gateway")
            if is_batch:
                delivered_source_ids.extend(row["data"]["source_id"] for row in body)
            else:
                delivered_source_ids.append(body["data"]["source_id"])
            delivered.set()
            if is_batch:
                return httpx.Response(
                    202,
                    json=[{"queued": False, "item_id": row["data"]["source_id"]} for row in body],
                )
            return httpx.Response(202, json={"queued": False, "item_id": "recovered"})
        if isinstance(body, dict) and body.get("type") == "external_subagent_start":
            return httpx.Response(202, json={"child_session_id": "conv_main_loop_child"})
        return httpx.Response(202, json={})

    original_retry_delay = forwarder._PostRetryTracker.retry_delay_s
    original_pending_prefix = forwarder._PostRetryTracker.has_pending_retry_prefix

    def release_child_backoff(self: forwarder._PostRetryTracker, key: str) -> float | None:
        nonlocal retry_gate_calls
        retry_gate_calls += 1
        if key.startswith(("subagent_batch:", "subagent_item:")):
            return None
        return original_retry_delay(self, key)

    def release_child_pending_prefix(self: forwarder._PostRetryTracker, prefix: str) -> bool:
        if prefix.startswith(("subagent_batch:", "subagent_item:")):
            return False
        return original_pending_prefix(self, prefix)

    monkeypatch.setattr(forwarder._PostRetryTracker, "retry_delay_s", release_child_backoff)
    monkeypatch.setattr(
        forwarder._PostRetryTracker,
        "has_pending_retry_prefix",
        release_child_pending_prefix,
    )

    async def skip_pane_signals(*_args: Any, **_kwargs: Any) -> None:
        return None

    monkeypatch.setattr(forwarder, "_forward_pane_signals", skip_pane_signals)

    async def passthrough_state(**kwargs: Any) -> Any:
        return kwargs["state"]

    monkeypatch.setattr(forwarder, "_forward_available_deltas", passthrough_state)
    monkeypatch.setattr(forwarder, "_forward_available_items", passthrough_state)
    monkeypatch.setattr(forwarder, "_forward_available_status_events", passthrough_state)

    async def skip_cost(*_args: Any, **_kwargs: Any) -> None:
        return None

    monkeypatch.setattr(forwarder, "_forward_session_cost", skip_cost)
    monkeypatch.setattr(forwarder, "_forward_model_from_status", skip_cost)
    original_scan = forwarder._forward_available_subagents

    async def observe_scan(**kwargs: Any) -> forwarder.SubagentForwardState:
        result = await original_scan(**kwargs)
        if restart_phase:
            second_scan.set()
        elif delivered.is_set():
            recovery_scan.set()
        return result

    monkeypatch.setattr(forwarder, "_forward_available_subagents", observe_scan)

    @contextlib.asynccontextmanager
    async def open_mock_client(*_args: Any, **_kwargs: Any) -> Any:
        async with httpx.AsyncClient(
            transport=httpx.MockTransport(handler), base_url="http://ap"
        ) as client:
            yield client

    monkeypatch.setattr("omnigent.cli_auth.open_server_client", open_mock_client)

    async def run_forwarder() -> asyncio.Task[None]:
        return asyncio.create_task(
            forwarder.forward_claude_transcript_to_session(
                base_url="http://ap",
                headers={},
                session_id="conv_main_loop_parent",
                bridge_dir=bridge_dir,
                agent_name="claude-native-ui",
                start_at_end=False,
                poll_interval_s=0.0,
            )
        )

    task = await run_forwarder()
    try:
        try:
            await asyncio.wait_for(prolonged_outage.wait(), timeout=30.0)
        except TimeoutError as exc:
            raise AssertionError(
                f"child attempts={child_attempts}, retry gate calls={retry_gate_calls}"
            ) from exc
        outage = False
        recovery_gate.set()
        await asyncio.wait_for(delivered.wait(), timeout=10.0)
        await asyncio.wait_for(recovery_scan.wait(), timeout=10.0)
        assert failed_attempts >= 30
        assert delivered_source_ids == ["main-loop-message:0:message"]

        restart_phase = True
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task
        task = await run_forwarder()
        await asyncio.wait_for(second_scan.wait(), timeout=10.0)
    finally:
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task

    assert delivered_source_ids == ["main-loop-message:0:message"]


@pytest.mark.asyncio
async def test_forwarder_ignores_subagent_stop_failure_hook(
    tmp_path: Path,
    caplog: pytest.LogCaptureFixture,
) -> None:
    """
    A subagent's ``StopFailure`` must not flip the parent session failed.

    Claude Code subagents (spawned via the Agent tool for e.g. Explore)
    inherit the parent's hook settings and write to the same
    ``hooks.jsonl``. A subagent failing must not mark the *parent* turn
    failed — the parent is still running while it awaits the Agent tool
    result. Subagent transcripts live under a ``subagents/`` directory,
    which the forwarder uses to distinguish them from parent events.
    (Running/idle are no longer hook-derived; ``StopFailure`` →
    ``failed`` is the only mapped status left, so this is the surviving
    subagent-skip case.)
    """
    caplog.set_level(logging.INFO, logger=forwarder.__name__)
    bridge_dir = tmp_path / "bridge"
    transcript_path = tmp_path / "session.jsonl"
    transcript_path.write_text("", encoding="utf-8")
    subagent_transcript = tmp_path / "session" / "subagents" / "agent-abc.jsonl"
    subagent_transcript.parent.mkdir(parents=True, exist_ok=True)
    subagent_transcript.write_text("", encoding="utf-8")

    record_hook_event(
        bridge_dir,
        {
            "hook_event_name": "SessionStart",
            "session_id": "parent-session",
            "transcript_path": str(transcript_path),
        },
    )
    # Subagent fails first — this must NOT surface as the parent failing.
    record_hook_event(
        bridge_dir,
        {
            "hook_event_name": "StopFailure",
            "session_id": "subagent-session",
            "transcript_path": str(subagent_transcript),
            "error": "server_error",
        },
    )
    # Parent turn fails — this SHOULD surface as the one failed edge.
    record_hook_event(
        bridge_dir,
        {
            "hook_event_name": "StopFailure",
            "session_id": "parent-session",
            "transcript_path": str(transcript_path),
        },
    )

    server, thread, base_url = _start_recording_server()
    task = asyncio.create_task(
        forwarder.forward_claude_transcript_to_session(
            base_url=base_url,
            headers={},
            session_id="conv_abc",
            bridge_dir=bridge_dir,
            agent_name="claude-native-ui",
            start_at_end=False,
            poll_interval_s=0.01,
        )
    )
    try:
        # Exactly one status POST: the parent's failed. The subagent
        # StopFailure (recorded first) must be skipped, so no second
        # status POST ever arrives — the bounded wait below must time out.
        first = await _get_recorded_request(server)
        with pytest.raises(AssertionError):
            await _get_recorded_request(server, timeout_s=0.5)
    finally:
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task
        server.shutdown()
        server.server_close()
        thread.join(timeout=5.0)

    context = first["body"]["data"].pop("failure_context")
    assert context["native_session_id"] == "parent-session"
    assert first["body"] == {
        "type": "external_session_status",
        "data": {"status": "failed"},
    }
    observations = [
        r for r in caplog.records if getattr(r, "event_name", None) == "native_failure_observed"
    ]
    assert len(observations) == 1
    attrs = observations[0].attributes
    assert attrs["native_session_id"] == "subagent-session"
    assert attrs["native_parent_session_id"] == "parent-session"
    assert attrs["native_error_category"] == "server_error"
    assert attrs["failure_decision"] == "suppressed"
    assert attrs["suppression_reason"] == "foreign_native_session_id"


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("subagent_session_id", "subagent_transcript_name", "subagent_fields"),
    [
        # Background subagent: foreign session id, non-``subagents/`` path.
        pytest.param("bg-agent-session", "bg-agent.jsonl", {}, id="background-by-session-id"),
        # In-process subagent: parent's session id and path; only ``agent_id`` marks it.
        pytest.param(
            "parent-session",
            "session.jsonl",
            {
                "agent_id": "a4892977eed616593",
                "agent_type": "general-purpose",
                "error": "unknown",
                "last_assistant_message": 'API Error: 499 {"error_code":"CANCELLED","message":""}',
            },
            id="in-process-by-agent-id",
        ),
    ],
)
async def test_forwarder_ignores_subagent_stop_failure_without_subagents_path(
    tmp_path: Path,
    subagent_session_id: str,
    subagent_transcript_name: str,
    subagent_fields: dict[str, str],
) -> None:
    """
    A subagent's ``StopFailure`` must not flip the parent to ``failed``.

    The subsequent parent ``Stop`` acts as an anchor: the forwarder must
    emit exactly one POST (``idle``), proving it ran and that the
    subagent's ``StopFailure`` was silently skipped.
    """
    bridge_dir = tmp_path / "bridge"
    parent_transcript = tmp_path / "session.jsonl"
    parent_transcript.write_text("", encoding="utf-8")
    subagent_transcript = tmp_path / subagent_transcript_name
    subagent_transcript.write_text("", encoding="utf-8")

    record_hook_event(
        bridge_dir,
        {
            "hook_event_name": "SessionStart",
            "session_id": "parent-session",
            "transcript_path": str(parent_transcript),
        },
    )
    record_hook_event(
        bridge_dir,
        {
            "hook_event_name": "StopFailure",
            "session_id": subagent_session_id,
            "transcript_path": str(subagent_transcript),
            **subagent_fields,
        },
    )
    # Parent turn ends normally — anchor that proves the forwarder ran.
    record_hook_event(
        bridge_dir,
        {
            "hook_event_name": "Stop",
            "session_id": "parent-session",
            "transcript_path": str(parent_transcript),
        },
    )

    server, thread, base_url = _start_recording_server()
    task = asyncio.create_task(
        forwarder.forward_claude_transcript_to_session(
            base_url=base_url,
            headers={},
            session_id="conv_abc",
            bridge_dir=bridge_dir,
            agent_name="claude-native-ui",
            start_at_end=False,
            poll_interval_s=0.01,
        )
    )
    try:
        first = await _get_recorded_request(server)
        with pytest.raises(AssertionError):
            await _get_recorded_request(server, timeout_s=0.5)
    finally:
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task
        server.shutdown()
        server.server_close()
        thread.join(timeout=5.0)

    # If the subagent StopFailure was wrongly forwarded, first would be
    # ``failed``; only the parent's ``idle`` should arrive.
    assert first["body"] == {
        "type": "external_session_status",
        "data": {"status": "idle", "background_task_count": 0, "turn_completed": True},
    }


@pytest.mark.asyncio
async def test_forwarder_parent_stop_failure_not_affected_by_background_session_check(
    tmp_path: Path,
) -> None:
    """
    A ``StopFailure`` carrying the parent's own session id is still
    forwarded as ``failed`` when the session id check is active.
    """
    bridge_dir = tmp_path / "bridge"
    parent_transcript = tmp_path / "session.jsonl"
    parent_transcript.write_text("", encoding="utf-8")

    record_hook_event(
        bridge_dir,
        {
            "hook_event_name": "SessionStart",
            "session_id": "parent-session",
            "transcript_path": str(parent_transcript),
        },
    )
    record_hook_event(
        bridge_dir,
        {
            "hook_event_name": "StopFailure",
            "session_id": "parent-session",
            "transcript_path": str(parent_transcript),
        },
    )

    server, thread, base_url = _start_recording_server()
    task = asyncio.create_task(
        forwarder.forward_claude_transcript_to_session(
            base_url=base_url,
            headers={},
            session_id="conv_abc",
            bridge_dir=bridge_dir,
            agent_name="claude-native-ui",
            start_at_end=False,
            poll_interval_s=0.01,
        )
    )
    try:
        first = await _get_recorded_request(server)
        with pytest.raises(AssertionError):
            await _get_recorded_request(server, timeout_s=0.5)
    finally:
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task
        server.shutdown()
        server.server_close()
        thread.join(timeout=5.0)

    context = first["body"]["data"].pop("failure_context")
    assert context["native_agent_role"] == "session_agent"
    assert first["body"] == {
        "type": "external_session_status",
        "data": {"status": "failed"},
    }


def test_is_subagent_hook_record_rotation_race(tmp_path: Path) -> None:
    """
    A StopFailure with an old (pre-rotation) parent session id must NOT be
    classified as a subagent when the seen set includes that old id.
    """
    record = ClaudeHookRecord(
        event_cursor=1,
        byte_offset=100,
        event_name="StopFailure",
        claude_session_id="parent-old",
        transcript_path=tmp_path / "session.jsonl",
    )
    # Both old and new ids are seen — old is still a parent id.
    assert not forwarder._is_subagent_hook_record(
        record, parent_claude_session_ids={"parent-old", "parent-new"}
    )
    # Only the new id is seen — old id would be wrongly dropped without
    # the seen set.
    assert forwarder._is_subagent_hook_record(record, parent_claude_session_ids={"parent-new"})


def test_is_subagent_hook_record_empty_seen_set_uses_path(tmp_path: Path) -> None:
    """
    When the seen set is empty (no pin yet), the path check alone decides.
    """
    subagent_path = tmp_path / "session" / "subagents" / "agent-abc.jsonl"
    parent_path = tmp_path / "session.jsonl"

    # Subagent path → True (path check catches it).
    assert forwarder._is_subagent_hook_record(
        ClaudeHookRecord(
            event_cursor=1,
            byte_offset=50,
            event_name="StopFailure",
            claude_session_id="any",
            transcript_path=subagent_path,
        ),
        parent_claude_session_ids=set(),
    )
    # Non-subagent path → False (conservative).
    assert not forwarder._is_subagent_hook_record(
        ClaudeHookRecord(
            event_cursor=2,
            byte_offset=100,
            event_name="StopFailure",
            claude_session_id="any",
            transcript_path=parent_path,
        ),
        parent_claude_session_ids=set(),
    )
    # No path → False (conservative).
    assert not forwarder._is_subagent_hook_record(
        ClaudeHookRecord(
            event_cursor=3,
            byte_offset=150,
            event_name="StopFailure",
            claude_session_id="any",
            transcript_path=None,
        ),
        parent_claude_session_ids=set(),
    )


@pytest.mark.asyncio
async def test_forwarder_ignores_subagent_stop_hook(
    tmp_path: Path,
) -> None:
    """
    A subagent's ``Stop`` must not deliver the parent session as idle.

    Claude Code Task subagents inherit the parent's hook settings and write to
    the same ``hooks.jsonl``. A subagent finishing must NOT post ``idle`` for
    the parent — the parent turn is still running while it awaits the Agent
    tool result, and a parent ``idle`` triggers terminal sub-agent delivery.
    Subagent transcripts live under a ``subagents/`` directory, which the
    forwarder uses to skip them. We record a subagent ``Stop`` ahead of the
    parent ``Stop``: the one and only idle POST must be the parent's.
    """
    bridge_dir = tmp_path / "bridge"
    transcript_path = tmp_path / "session.jsonl"
    transcript_path.write_text("", encoding="utf-8")
    subagent_transcript = tmp_path / "session" / "subagents" / "agent-abc.jsonl"
    subagent_transcript.parent.mkdir(parents=True, exist_ok=True)
    subagent_transcript.write_text("", encoding="utf-8")

    record_hook_event(
        bridge_dir,
        {
            "hook_event_name": "SessionStart",
            "session_id": "parent-session",
            "transcript_path": str(transcript_path),
        },
    )
    # Subagent stops first — this must NOT surface as the parent going idle.
    record_hook_event(
        bridge_dir,
        {
            "hook_event_name": "Stop",
            "session_id": "subagent-session",
            "transcript_path": str(subagent_transcript),
        },
    )
    # Parent turn ends — this SHOULD surface as the one idle edge.
    record_hook_event(
        bridge_dir,
        {
            "hook_event_name": "Stop",
            "session_id": "parent-session",
            "transcript_path": str(transcript_path),
        },
    )

    server, thread, base_url = _start_recording_server()
    task = asyncio.create_task(
        forwarder.forward_claude_transcript_to_session(
            base_url=base_url,
            headers={},
            session_id="conv_abc",
            bridge_dir=bridge_dir,
            agent_name="claude-native-ui",
            start_at_end=False,
            poll_interval_s=0.01,
        )
    )
    try:
        # Exactly one status POST: the parent's idle. The subagent ``Stop``
        # (recorded first) must be skipped, so no second status POST arrives —
        # the bounded wait below must time out.
        first = await _get_recorded_request(server)
        with pytest.raises(AssertionError):
            await _get_recorded_request(server, timeout_s=0.5)
    finally:
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task
        server.shutdown()
        server.server_close()
        thread.join(timeout=5.0)

    assert first["body"] == {
        "type": "external_session_status",
        "data": {"status": "idle", "background_task_count": 0, "turn_completed": True},
    }


async def test_unsupported_run_end_cache_covers_other_children(tmp_path: Path) -> None:
    """One old-server rejection suppresses the event for every child, not their start."""
    transcript_path = tmp_path / "session.jsonl"
    transcript_path.touch()
    bridge_dir = tmp_path / "bridge"
    capability = forwarder._SubagentStatusCapability()
    state = forwarder.SubagentForwardState(subagents={})
    events: list[dict[str, Any]] = []

    def handler(request: httpx.Request) -> httpx.Response:
        body = json.loads(request.content)
        if isinstance(body, list):
            return httpx.Response(202, json=[{"item_id": "item"} for _ in body])
        events.append(body)
        if body["type"] == "subagent.status":
            return httpx.Response(
                400,
                json={
                    "error": {
                        "code": "invalid_input",
                        "message": "Unknown event type: 'subagent.status'. Allowed types: []",
                    }
                },
            )
        return httpx.Response(202, json={})

    async with httpx.AsyncClient(
        transport=httpx.MockTransport(handler), base_url="http://ap"
    ) as client:
        for child_id in ("first", "second"):
            _seed_subagent_on_disk(
                transcript_path=transcript_path,
                subagent_id=child_id,
                agent_type="Explore",
                description="worker",
                tool_use_id=f"toolu_{child_id}",
                transcript_records=_FINISHED_RUN,
            )
            state.subagents[child_id] = forwarder.SubagentEntry(
                subagent_id=child_id, child_conversation_id=f"conv_{child_id}"
            )
            state = await forwarder._forward_available_subagents(
                client=client,
                parent_session_id="conv_parent",
                bridge_dir=bridge_dir,
                transcript_path=transcript_path,
                state=state,
                agent_name="claude-native-ui",
                start_retry_tracker=forwarder._PostRetryTracker(),
                item_retry_tracker=forwarder._PostRetryTracker(),
                status_retry_tracker=forwarder._PostRetryTracker(),
                status_capability=capability,
            )
    run = {"id": "prompt", "outcome": "completed"}
    assert events == [{"type": "subagent.status", "data": {"idle": True, "run": run}}]
    assert {entry.last_status for entry in state.subagents.values()} == {"completed"}


async def test_lost_output_turns_a_completed_run_into_a_failure(tmp_path: Path) -> None:
    transcript_path = tmp_path / "session.jsonl"
    transcript_path.touch()
    _seed_subagent_on_disk(
        transcript_path=transcript_path,
        subagent_id="worker",
        agent_type="Explore",
        description="worker",
        tool_use_id="toolu_worker",
        transcript_records=_FINISHED_RUN,
    )
    entry = forwarder.SubagentEntry(
        subagent_id="worker", child_conversation_id="conv_worker", delivery_error="lost output"
    )
    events: list[Any] = []

    def handler(request: httpx.Request) -> httpx.Response:
        body = json.loads(request.content)
        if isinstance(body, list):
            return httpx.Response(202, json=[{"item_id": "item"} for _ in body])
        events.append(body)
        return httpx.Response(202, json={})

    async with httpx.AsyncClient(
        transport=httpx.MockTransport(handler), base_url="http://ap"
    ) as client:
        await forwarder._forward_available_subagents(
            client=client,
            parent_session_id="conv_parent",
            bridge_dir=tmp_path / "bridge",
            transcript_path=transcript_path,
            state=forwarder.SubagentForwardState(subagents={"worker": entry}),
            agent_name="claude-native-ui",
            start_retry_tracker=forwarder._PostRetryTracker(),
            item_retry_tracker=forwarder._PostRetryTracker(),
            status_retry_tracker=forwarder._PostRetryTracker(),
        )
    assert [event["data"]["run"] for event in events] == [
        {"id": "prompt", "outcome": "failed", "reason": "lost output"}
    ]


@pytest.mark.parametrize(
    ("status", "payload"),
    [
        (400, {"error": {"code": "invalid_input", "message": "Invalid idle payload"}}),
        (400, {"error": {"code": "invalid_input", "message": "Unknown event type: 'other'."}}),
        (400, {"error": {"code": "invalid_input", "message": None}}),
        (400, ["malformed error"]),
        (400, "not json"),
        (401, {"error": {"code": "unauthorized"}}),
        (403, {"error": {"code": "forbidden"}}),
        (503, {"error": {"code": "unavailable"}}),
    ],
)
async def test_other_run_end_errors_are_not_suppressed(status: int, payload: Any) -> None:
    """A malformed request, auth failure, or outage must still reach normal retry handling."""
    events: list[dict[str, Any]] = []

    def handler(request: httpx.Request) -> httpx.Response:
        events.append(json.loads(request.content))
        if isinstance(payload, str):
            return httpx.Response(status, text=payload)
        return httpx.Response(status, json=payload)

    capability = forwarder._SubagentStatusCapability()
    async with httpx.AsyncClient(
        transport=httpx.MockTransport(handler), base_url="http://ap"
    ) as client:
        for _ in range(2):
            with pytest.raises(httpx.HTTPStatusError):
                await capability.post_end(client, session_id="conv_child", run={"id": "run"})
    assert (
        events == [{"type": "subagent.status", "data": {"idle": True, "run": {"id": "run"}}}] * 2
    )


@pytest.mark.asyncio
async def test_transient_subagent_502_stays_pending_past_batch_budget(
    tmp_path: Path,
) -> None:
    """A child item stays pending past twelve attempts and recovers."""
    bridge_dir = tmp_path / "bridge"
    bridge_dir.mkdir()
    transcript_path = tmp_path / "session.jsonl"
    transcript_path.write_text("", encoding="utf-8")
    subagent_id = "recoverable-502"
    _seed_subagent_on_disk(
        transcript_path=transcript_path,
        subagent_id=subagent_id,
        agent_type="Explore",
        description="temporary outage",
        tool_use_id="toolu_recoverable_502",
        transcript_records=[
            {
                "isSidechain": True,
                "type": "assistant",
                "uuid": "recoverable-message",
                "message": {
                    "role": "assistant",
                    "content": [{"type": "text", "text": "recoverable output"}],
                },
            }
        ],
    )
    state = forwarder.SubagentForwardState(
        subagents={
            subagent_id: forwarder.SubagentEntry(
                subagent_id=subagent_id,
                child_conversation_id="conv_recoverable_502",
            )
        }
    )
    outage = True
    batch_attempts = 0
    item_attempts = 0
    delivered: list[str] = []
    statuses: list[dict[str, Any]] = []

    def handler(request: httpx.Request) -> httpx.Response:
        nonlocal batch_attempts, item_attempts
        body = json.loads(request.content.decode("utf-8"))
        if isinstance(body, list):
            batch_attempts += 1
            if outage:
                return httpx.Response(502, text="bad gateway")
            delivered.extend(row["data"]["source_id"] for row in body)
            return httpx.Response(
                202,
                json=[{"queued": False, "item_id": row["data"]["source_id"]} for row in body],
            )
        if body.get("type") == "external_conversation_item":
            item_attempts += 1
            if outage:
                return httpx.Response(502, text="bad gateway")
            delivered.append(body["data"]["source_id"])
            return httpx.Response(202, json={"queued": False, "item_id": "recovered"})
        if body.get("type") in {"external_session_status", "subagent.status"}:
            statuses.append(body["data"])
        return httpx.Response(202, json={})

    tracker = forwarder._PostRetryTracker(base_delay_s=0.0)
    async with httpx.AsyncClient(
        transport=httpx.MockTransport(handler), base_url="http://ap"
    ) as client:
        for _ in range(24):
            state = await forwarder._forward_available_subagents(
                client=client,
                parent_session_id="conv_parent",
                bridge_dir=bridge_dir,
                transcript_path=transcript_path,
                state=state,
                agent_name="claude-native-ui",
                start_retry_tracker=forwarder._PostRetryTracker(base_delay_s=0.0),
                item_retry_tracker=tracker,
                status_retry_tracker=forwarder._PostRetryTracker(base_delay_s=0.0),
            )
        assert batch_attempts == forwarder._SUBAGENT_BATCH_MAX_TRANSIENT_ATTEMPTS
        assert item_attempts == 13
        assert delivered == []
        entry = state.subagents[subagent_id]
        assert entry.byte_offset == 0
        assert entry.seen_source_ids == ()
        assert entry.delivery_error is None
        assert not (bridge_dir / "dead_letter.jsonl").exists()
        state = forwarder._read_subagent_forward_state(bridge_dir)
        tracker = forwarder._PostRetryTracker(base_delay_s=0.0)
        outage = False
        state = await forwarder._forward_available_subagents(
            client=client,
            parent_session_id="conv_parent",
            bridge_dir=bridge_dir,
            transcript_path=transcript_path,
            state=state,
            agent_name="claude-native-ui",
            start_retry_tracker=forwarder._PostRetryTracker(base_delay_s=0.0),
            item_retry_tracker=tracker,
            status_retry_tracker=forwarder._PostRetryTracker(base_delay_s=0.0),
        )

    assert delivered == ["recoverable-message:0:message"]
    entry = state.subagents[subagent_id]
    assert entry.seen_source_ids == ("recoverable-message:0:message",)
    assert entry.delivery_error is None
    assert all(status.get("status") != "failed" for status in statuses)


@pytest.mark.asyncio
@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-4a0a3ed6c1620f"
)
async def test_subagent_client_gets_a_longer_post_timeout_than_the_live_client(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Child-history batches get more time than latency-sensitive live posts."""
    bridge_dir = tmp_path / "bridge"
    bridge_dir.mkdir()
    recorded_timeouts: list[httpx.Timeout] = []
    both_clients_opened = asyncio.Event()

    @contextlib.asynccontextmanager
    async def open_mock_client(*_args: Any, **kwargs: Any) -> Any:
        recorded_timeouts.append(kwargs["timeout"])
        if len(recorded_timeouts) >= 2:
            both_clients_opened.set()
        async with httpx.AsyncClient(
            transport=httpx.MockTransport(lambda request: httpx.Response(202, json={})),
            base_url="http://ap",
        ) as client:
            yield client

    monkeypatch.setattr("omnigent.cli_auth.open_server_client", open_mock_client)
    task = asyncio.create_task(
        forwarder.forward_claude_transcript_to_session(
            base_url="http://ap",
            headers={},
            session_id="conv_parent",
            bridge_dir=bridge_dir,
            agent_name="claude-native-ui",
            start_at_end=False,
            poll_interval_s=0.01,
        )
    )
    try:
        await asyncio.wait_for(both_clients_opened.wait(), timeout=2.0)
    finally:
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task

    live_timeout, subagent_timeout = recorded_timeouts
    assert live_timeout.read == 10.0
    assert subagent_timeout.read == 30.0


@pytest.mark.asyncio
async def test_parent_output_forwards_while_child_history_is_blocked(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """A stuck child request cannot prevent the next live parent poll."""
    bridge_dir = tmp_path / "bridge"
    bridge_dir.mkdir()
    transcript_path = tmp_path / "session.jsonl"
    transcript_path.write_text("", encoding="utf-8")
    _seed_subagent_on_disk(
        transcript_path=transcript_path,
        subagent_id="blocked-child",
        agent_type="Explore",
        description="blocked history",
        tool_use_id="toolu_blocked_child",
        transcript_records=[
            {
                "isSidechain": True,
                "type": "assistant",
                "uuid": "blocked-child-item",
                "message": {
                    "role": "assistant",
                    "content": [{"type": "text", "text": "old output"}],
                },
            }
        ],
    )
    forwarder._write_subagent_forward_state(
        bridge_dir,
        forwarder.SubagentForwardState(
            subagents={
                "blocked-child": forwarder.SubagentEntry(
                    subagent_id="blocked-child",
                    child_conversation_id="conv_blocked_child",
                )
            }
        ),
    )
    record_hook_event(
        bridge_dir,
        {
            "hook_event_name": "SessionStart",
            "session_id": "claude-session",
            "transcript_path": str(transcript_path),
        },
    )
    child_request_started = asyncio.Event()
    release_child = asyncio.Event()
    parent_item_forwarded = asyncio.Event()

    async def handler(request: httpx.Request) -> httpx.Response:
        body = json.loads(request.content.decode("utf-8")) if request.content else {}
        if isinstance(body, list):
            child_request_started.set()
            await release_child.wait()
            return httpx.Response(
                202,
                json=[
                    {"queued": False, "item_id": f"item-{index}"} for index, _ in enumerate(body)
                ],
            )
        if (
            request.url.path == "/v1/sessions/conv_parent/events"
            and isinstance(body, dict)
            and body.get("type") == "external_conversation_item"
        ):
            parent_item_forwarded.set()
        return httpx.Response(202, json={})

    @contextlib.asynccontextmanager
    async def open_mock_client(*_args: Any, **_kwargs: Any) -> Any:
        async with httpx.AsyncClient(
            transport=httpx.MockTransport(handler), base_url="http://ap"
        ) as client:
            yield client

    monkeypatch.setattr("omnigent.cli_auth.open_server_client", open_mock_client)
    task = asyncio.create_task(
        forwarder.forward_claude_transcript_to_session(
            base_url="http://ap",
            headers={},
            session_id="conv_parent",
            bridge_dir=bridge_dir,
            agent_name="claude-native-ui",
            start_at_end=False,
            poll_interval_s=0.01,
        )
    )
    try:
        await asyncio.wait_for(child_request_started.wait(), timeout=2.0)
        with transcript_path.open("a", encoding="utf-8") as handle:
            handle.write(
                json.dumps(
                    {
                        "type": "assistant",
                        "uuid": "fresh-parent-item",
                        "message": {
                            "role": "assistant",
                            "content": [{"type": "text", "text": "fresh output"}],
                        },
                    }
                )
                + "\n"
            )
        await asyncio.wait_for(parent_item_forwarded.wait(), timeout=1.0)
    finally:
        release_child.set()
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task
