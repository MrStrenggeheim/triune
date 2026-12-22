# Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
"""Runner initialization and terminal failure boundaries."""

import asyncio
from typing import Any
from unittest.mock import AsyncMock

import httpx
import pytest

from omnigent.harnesses.resume_policy import ResumeUnavailable
from omnigent.runner import app as runner_app
from omnigent.runner.native import orchestration
from omnigent.runner.resource_registry import SessionResourceRegistry
from omnigent.terminals.registry import TerminalRegistry
from tests.runner.conftest import _runner_client, _ScriptedHarnessClient
from tests.runner.test_suppress_recovery_turn import (
    AGENT_ID,
    SESSION_ID,
    _build_sdk_app,
    _HistoryServerClient,
    _session_init_payload,
)


def _recovery() -> dict[str, Any]:
    payload = _session_init_payload(suppress_recovery_turn=False)
    payload["session_init"].update(resume_interrupted_turn=True, recovery_id="interrupted")
    return payload


@pytest.mark.asyncio
@pytest.mark.parametrize("accepted", [False, True])
async def test_recovery_requires_harness_progress(
    monkeypatch: pytest.MonkeyPatch, accepted: bool
) -> None:
    release = asyncio.Event()

    async def delayed_stream(_handle: Any) -> Any:
        yield 'data: {"type":"response.created","response":{"id":"r"}}\n\n'
        yield 'data: {"type":"response.in_progress","response":{"id":"r"}}\n\n'
        await release.wait()
        if accepted:
            yield 'data: {"type":"response.completed","response":{"id":"r"}}\n\n'
        else:
            yield 'data: {"type":"response.failed","error":{"undelivered":true}}\n\n'

    monkeypatch.setattr(_ScriptedHarnessClient._StreamHandle, "aiter_text", delayed_stream)
    app, _, harness = _build_sdk_app(_HistoryServerClient())
    async with _runner_client(app) as client:
        response = await client.post("/v1/sessions", json=_recovery())
        assert response.json()["recovery_turn"] == "scheduled"
        assert not response.json()["recovery_handoff"]
        turn = app.state.active_turns[SESSION_ID]
        release.set()
        await asyncio.wait_for(turn, 5)
        receipt = await client.get(f"/v1/sessions/{SESSION_ID}/recovery/interrupted")
        assert receipt.json()["recovery_turn"] == ("continuation" if accepted else "unknown")
        assert receipt.json()["recovery_handoff"] is accepted
        assert len(harness.posted_bodies) == 1


@pytest.mark.asyncio
@pytest.mark.parametrize("race", ["forward", "native", "replacement", "retry"])
async def test_registration_rechecks_execution(race: str) -> None:
    entered, release = asyncio.Event(), asyncio.Event()

    class PausedServer(_HistoryServerClient):
        async def post(self, url: str, **kwargs: Any) -> Any:
            if url.endswith("/events") and not entered.is_set():
                entered.set()
                await release.wait()
            return await super().post(url, **kwargs)

    app, _, harness = _build_sdk_app(PausedServer())
    payload = _recovery()
    async with _runner_client(app) as client:
        first = asyncio.create_task(client.post("/v1/sessions", json=payload))
        await asyncio.wait_for(entered.wait(), 5)
        try:
            if race == "forward":
                response = await client.post(
                    f"/v1/sessions/{SESSION_ID}/events?stream=true",
                    json={
                        "type": "message",
                        "agent_id": AGENT_ID,
                        "content": [{"type": "input_text", "text": "replacement"}],
                    },
                )
                assert response.status_code == 200
            elif race == "native":
                for status in ("running", "idle"):
                    response = await client.post(
                        f"/v1/sessions/{SESSION_ID}/events",
                        json={"type": "external_session_status", "data": {"status": status}},
                    )
                    assert response.status_code == 204
            elif race == "replacement":
                newer = _recovery()
                newer["session_init"]["recovery_id"] = "newer"
                response = await client.post("/v1/sessions", json=newer)
                assert response.json()["recovery_turn"] == "continuation"
        finally:
            release.set()
        result = await first
        if turn := app.state.active_turns.get(SESSION_ID):
            await asyncio.wait_for(turn, 5)
        retry = await client.post("/v1/sessions", json=payload)
        for response in (result, retry):
            assert response.json()["recovery_id"] == "interrupted"
            expected = "continuation" if race == "retry" else "superseded"
            assert response.json()["recovery_turn"] == expected
        assert len(harness.posted_bodies) == int(race != "native")
        assert SESSION_ID not in app.state.active_turns


@pytest.mark.asyncio
@pytest.mark.parametrize("new_activity", [False, True])
async def test_failed_registration_retry_keeps_first_activity_epoch(new_activity: bool) -> None:
    registrations = []

    class UnavailableServer(_HistoryServerClient):
        async def post(self, url: str, **kwargs: Any) -> Any:
            if url.endswith("/events"):
                registrations.append(kwargs["json"]["data"]["response_id"])
                if len(registrations) == 1:
                    raise httpx.ReadTimeout("private diagnostic")
            return await super().post(url, **kwargs)

    app, _, harness = _build_sdk_app(UnavailableServer())
    async with _runner_client(app) as client:
        failed = await client.post("/v1/sessions", json=_recovery())
        assert failed.status_code == 503
        assert failed.json()["recovery_turn"] == "none"
        assert "private diagnostic" not in failed.text
        if new_activity:
            for status in ("running", "idle"):
                await client.post(
                    f"/v1/sessions/{SESSION_ID}/events",
                    json={"type": "external_session_status", "data": {"status": status}},
                )
        retry = await client.post("/v1/sessions", json=_recovery())
        if turn := app.state.active_turns.get(SESSION_ID):
            await asyncio.wait_for(turn, 5)
        expected = "superseded" if new_activity else "continuation"
        assert retry.json()["recovery_turn"] == expected
        assert registrations == [f"framework_{failed.json()['input_stable_id']}"] * (
            1 if new_activity else 2
        )
        assert len(harness.posted_bodies) == int(not new_activity)


@pytest.mark.asyncio
@pytest.mark.parametrize("tail", ["function_call", "function_call_output"])
async def test_tool_history_does_not_authorize_execution(tail: str) -> None:
    class ToolHistory(_HistoryServerClient):
        async def get(self, url: str, **kwargs: Any) -> Any:
            if url.endswith("/items"):
                return self._Resp({"data": [{"type": tail, "id": "tool", "call_id": "call"}]})
            return await super().get(url, **kwargs)

    app, _, harness = _build_sdk_app(ToolHistory())
    async with _runner_client(app) as client:
        response = await client.post(
            "/v1/sessions", json=_session_init_payload(suppress_recovery_turn=False)
        )
        assert response.json()["recovery_turn"] == "none"
        assert response.json()["status"] == "idle"
        assert not harness.posted_bodies


@pytest.mark.asyncio
@pytest.mark.parametrize("phase", ["startup", "stream", "background"])
async def test_launch_failure_stops_dispatch(monkeypatch: pytest.MonkeyPatch, phase: str) -> None:
    reason = "Incomplete session history. Retry the session."
    launch = AsyncMock(side_effect=ResumeUnavailable(reason))
    monkeypatch.setattr(orchestration, "_auto_create_cursor_terminal", launch)
    monkeypatch.setattr(runner_app, "_resolve_native_spawn_env", AsyncMock(return_value={}))
    app, _, harness = _build_sdk_app(
        _HistoryServerClient(), SessionResourceRegistry(TerminalRegistry())
    )
    queue = asyncio.Queue()
    app.state.session_event_queues[SESSION_ID] = queue
    stable_id = "a" * 32
    async with _runner_client(app) as client:
        if phase == "startup":
            payload = _recovery()
            payload["session_init"]["snapshot"]["harness_override"] = "cursor-native"
            response = await client.post("/v1/sessions", json=payload)
        else:
            response = await client.post(
                f"/v1/sessions/{SESSION_ID}/events",
                params={"stream": phase == "stream"},
                json={
                    "type": "message",
                    "agent_id": AGENT_ID,
                    "harness_override": "cursor-native",
                    "input_stable_id": stable_id,
                    "content": [{"type": "input_text", "text": "test"}],
                },
            )
        if turn := app.state.active_turns.get(SESSION_ID):
            await asyncio.wait_for(turn, 5)
        events = []
        while not queue.empty():
            events.append(queue.get_nowait())
        if phase == "background":
            assert response.status_code == 202
            failed = next(event for event in events if event["type"] == "response.failed")
        else:
            assert response.status_code == 500, response.text
            failed = response.json()
        error = failed["error"]
        assert reason in error["message"]
        assert error["error_id"] in error["message"]
        if phase != "startup":
            assert failed["input_stable_id"] == stable_id
            assert error["undelivered"] is True
        status = next(event for event in events if event.get("status") == "failed")
        assert status["error"]["error_id"] == error["error_id"]
        launch.assert_awaited_once()
        assert launch.await_args.kwargs["pending_item_id"] == (
            None if phase == "startup" else stable_id
        )
        assert not harness.posted_bodies
        assert SESSION_ID not in app.state.active_turns
