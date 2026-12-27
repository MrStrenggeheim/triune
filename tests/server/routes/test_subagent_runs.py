# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
# Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
"""A child agent's newest run decides its state, whatever its earlier runs left behind."""

from __future__ import annotations

from typing import Any

import pytest

from omnigent.entities import MessageData, NewConversationItem
from omnigent.server.routes import sessions
from omnigent.server.routes._sessions import common
from omnigent.server.schemas import ErrorDetail
from omnigent.server.subagent_activity import (
    claude_subagent_completion_markers,
    record_claude_subagent_return,
)
from tests.server.routes.test_subagent_status import (  # noqa: F401 - fixture
    _flush_live_state,
    _StatusRoute,
    status_route,
)

_CALL = "toolu_launch"
_LIMIT = "You've hit your limit · resets 8pm (UTC)"
_DISCONNECTED = ErrorDetail(code="runner_disconnected", message="Runner disconnected.")


class _Agent:
    """One Claude agent as its harness reports it and as both views read it."""

    def __init__(self, route: _StatusRoute) -> None:
        self.route = route
        common._session_status_cache.pop(route.child_id, None)
        route.store.set_session_live_status(route.child_id, "idle")
        route.store.set_labels(
            route.child_id,
            {
                "omnigent.wrapper": "claude-code-native-ui-subagent",
                "omnigent.claude_native.subagent_id": "worker",
                "omnigent.claude_native.tool_use_id": _CALL,
                "omnigent.subagent.dispatch_id": _CALL,
            },
        )

    async def post(self, body: dict[str, Any], *, status_code: int = 202) -> None:
        response = await self.route.client.post(
            f"/v1/sessions/{self.route.child_id}/events", json=body
        )
        assert response.status_code == status_code, response.text
        await _flush_live_state()

    async def works(self, run_id: str | None) -> None:
        run = {"run": {"id": run_id}} if run_id else {}
        await self.post({"type": "external_session_status", "data": {"status": "running", **run}})

    async def ends(self, run_id: str, outcome: str, **evidence: Any) -> None:
        run = {"id": run_id, "outcome": outcome, **evidence}
        await self.post({"type": "subagent.status", "data": {"idle": True, "run": run}})

    async def notice(self, call_id: str | None, status: str) -> None:
        """Claude tells the parent chat how a run ended."""
        call = f"<tool-use-id>{call_id}</tool-use-id>" if call_id else ""
        text = (
            f"<task-notification><task-id>worker</task-id>{call}"
            f"<status>{status}</status></task-notification>"
        )
        item = NewConversationItem(
            type="message",
            response_id=f"resp_{call_id}",
            data=MessageData(
                role="user", content=[{"type": "input_text", "text": text}], is_meta=True
            ),
        )
        markers = claude_subagent_completion_markers(item)
        self.route.store.append(self.route.parent_id, [item, *markers])
        await record_claude_subagent_return(self.route.parent_id, item, self.route.store)

    async def summary(self) -> dict[str, Any]:
        """What the shelf and Orchestration both load."""
        response = await self.route.client.get(
            f"/v1/sessions/{self.route.parent_id}/child_sessions"
        )
        assert response.status_code == 200, response.text
        return response.json()["data"][0]

    async def state(self) -> tuple[bool, str | None]:
        child = await self.summary()
        return child["busy"], child["current_task_status"]


@pytest.fixture
def agent(status_route: _StatusRoute) -> _Agent:  # noqa: F811
    return _Agent(status_route)


@pytest.mark.parametrize("first", ["failed", "completed", "cancelled"])
async def test_resumed_agent_replaces_the_earlier_result(agent: _Agent, first: str) -> None:
    await agent.works("run-1")
    await agent.ends("run-1", first, reason=_LIMIT)
    await agent.notice(_CALL, "killed" if first == "cancelled" else first)
    assert await agent.state() == (False, first)

    await agent.works("run-2")
    await agent.ends("run-1", first, reason=_LIMIT)
    assert await agent.state() == (True, "in_progress")

    second = "completed" if first == "failed" else "failed"
    await agent.ends("run-2", second, reason="Overloaded")
    child = await agent.summary()
    assert (child["busy"], child["current_task_status"]) == (False, second)
    assert (child["last_task_error"] or {}).get("message") == (
        "Overloaded" if second == "failed" else None
    )


@pytest.mark.parametrize("native", [False, True])
async def test_late_turn_end_cannot_stop_a_resumed_child(agent: _Agent, native: bool) -> None:
    labels = {"omnigent.wrapper": "codex-native-ui"}
    if native:
        labels.update(
            {
                "omnigent.wrapper": "codex-native-ui-subagent",
                "omnigent.codex_native.subagent_thread_id": "thread",
            }
        )
    agent.route.store.set_labels(agent.route.child_id, labels)

    async def report(turn: str, status: str) -> None:
        data = {"status": status, "response_id": f"codex_{turn}"}
        if status == "failed":
            data["output"] = "Earlier failure"
        await agent.post({"type": "external_session_status", "data": data})

    await report("first", "running")
    await report("second", "running")
    await report("first", "failed")
    assert await agent.state() == (True, "in_progress")
    await report("second", "idle")
    assert await agent.state() == (False, "completed")


async def test_usage_limit_is_the_reason_of_the_failure(agent: _Agent) -> None:
    await agent.works("run-1")
    await agent.ends("run-1", "failed", reason=_LIMIT, report_call_id=_CALL)
    child = await agent.summary()
    assert child["last_task_error"]["message"] == _LIMIT
    assert child["failure_dispatch_id"] == _CALL
    assert child["failure_report_confirmed"] is False


async def test_each_failure_needs_its_own_receipt(agent: _Agent) -> None:
    await agent.works("run-1")
    await agent.ends("run-1", "failed", reason=_LIMIT, report_call_id=_CALL)
    await agent.notice(_CALL, "failed")
    assert (await agent.summary())["failure_report_confirmed"] is True

    await agent.works("run-2")
    await agent.ends("run-2", "failed", reason=_LIMIT, report_call_id="toolu_message")
    child = await agent.summary()
    assert child["failure_dispatch_id"] == "toolu_message"
    assert child["failure_report_confirmed"] is False
    await agent.notice("toolu_message", "failed")
    assert (await agent.summary())["failure_report_confirmed"] is True


async def test_failure_after_a_completed_run_can_be_confirmed(agent: _Agent) -> None:
    await agent.works("run-1")
    await agent.ends("run-1", "completed")
    await agent.notice(_CALL, "completed")
    await agent.works("run-2")
    await agent.ends("run-2", "failed", reason=_LIMIT, report_call_id="toolu_message")
    await agent.notice("toolu_message", "failed")
    assert (await agent.summary())["failure_report_confirmed"] is True


async def test_foreground_failure_is_confirmed_by_its_result(agent: _Agent) -> None:
    await agent.works("run-1")
    await agent.ends("run-1", "failed", reason=_LIMIT, report_received=True)
    assert (await agent.summary())["failure_report_confirmed"] is True


async def test_stopped_agent_carries_its_reason(agent: _Agent) -> None:
    await agent.works("run-1")
    reason = "Claude was closed or restarted while this agent was working."
    await agent.ends("run-1", "cancelled", reason=reason)
    child = await agent.summary()
    assert (child["busy"], child["current_task_status"]) == (False, "cancelled")
    assert child["last_task_error"]["message"] == reason
    assert child["failure_dispatch_id"] is None


async def test_repeated_start_is_cheap_and_silent(agent: _Agent) -> None:
    await agent.works("run-1")
    agent.route.published.reset_mock()
    agent.route.forwarded.clear()
    await agent.works("run-1")
    agent.route.published.assert_not_called()
    assert agent.route.forwarded == []


async def test_start_that_arrives_after_its_end_changes_nothing(agent: _Agent) -> None:
    await agent.ends("run-1", "completed")
    await agent.works("run-1")
    assert await agent.state() == (False, "completed")
    await agent.works("run-2")
    await agent.works("run-1")
    await agent.ends("run-2", "cancelled")
    assert await agent.state() == (False, "cancelled")


async def test_child_that_reports_no_runs_keeps_its_own_outcome(agent: _Agent) -> None:
    """A Codex session that Triune manages has turns, but its dispatches decide its state."""
    route = agent.route
    route.store.set_labels(route.child_id, {"omnigent.wrapper": "codex-native-ui"})
    data = {"status": "running", "response_id": "codex_turn"}
    await agent.post({"type": "external_session_status", "data": data})
    assert await agent.state() == (True, "in_progress")
    data = {"status": "idle", "response_id": "codex_turn", "turn_outcome": "completed"}
    await agent.post({"type": "external_session_status", "data": data})
    assert await agent.state() == (False, "completed")


async def test_lost_connection_reads_disconnected_until_the_agent_reports(agent: _Agent) -> None:
    """The runner is back, but only its harness knows whether the agent survived."""
    route = agent.route
    await agent.works("run-1")
    child = route.store.get_conversation(route.child_id)
    assert child is not None
    await sessions._mark_runner_sessions_offline([child], _DISCONNECTED, route.store)
    await _flush_live_state()
    assert (await agent.summary())["last_task_error"]["code"] == "runner_disconnected"

    await sessions._publish_runner_recovered_status(
        route.child_id, route.store, require_disconnect_code=True
    )
    await _flush_live_state()
    child_summary = await agent.summary()
    assert child_summary["last_task_error"]["code"] == "runner_disconnected"

    await agent.works("run-1")
    assert await agent.state() == (True, "in_progress")
    assert (await agent.summary())["last_task_error"] is None


@pytest.mark.parametrize("outcome", ["completed", "cancelled"])
async def test_run_that_ended_during_a_lost_connection(agent: _Agent, outcome: str) -> None:
    route = agent.route
    await agent.works("run-1")
    child = route.store.get_conversation(route.child_id)
    assert child is not None
    await sessions._mark_runner_sessions_offline([child], _DISCONNECTED, route.store)
    await _flush_live_state()
    route.published.reset_mock()

    await agent.ends("run-1", outcome)
    child_summary = await agent.summary()
    assert (child_summary["busy"], child_summary["current_task_status"]) == (False, outcome)
    assert child_summary["last_task_error"] is None
    frames = [call.args[1] for call in route.published.call_args_list]
    updates = [f["child"] for f in frames if f["type"] == "session.child_session.updated"]
    assert updates[-1]["current_task_status"] == outcome


async def test_run_without_an_end_is_not_the_previous_result(agent: _Agent) -> None:
    """Stopping the whole chat ends its agents without a report from the harness."""
    await agent.works("run-1")
    await agent.ends("run-1", "completed")
    await agent.works("run-2")
    common._session_status_cache.pop(agent.route.child_id)
    agent.route.store.set_session_live_status(agent.route.child_id, "idle")
    assert await agent.state() == (False, "cancelled")


async def test_end_reported_without_its_start(agent: _Agent) -> None:
    """A run can begin and end while the server is away."""
    await agent.works("run-1")
    await agent.ends("run-1", "completed")
    agent.route.published.reset_mock()
    await agent.ends("run-2", "failed", reason=_LIMIT)
    assert await agent.state() == (False, "failed")
    frames = [call.args[1] for call in agent.route.published.call_args_list]
    assert [f["child"]["current_task_status"] for f in frames if "child" in f] == ["failed"]


async def test_runner_of_an_older_release_keeps_its_meaning(agent: _Agent) -> None:
    await agent.works("run-1")
    await agent.ends("run-1", "failed", reason=_LIMIT)
    await agent.works(None)
    assert await agent.state() == (True, "in_progress")
    await agent.post({"type": "subagent.status", "data": {"idle": True}})
    assert await agent.state() == (False, "completed")


@pytest.mark.parametrize(
    "run",
    [
        "run-1",
        {},
        {"id": ""},
        {"id": 1, "outcome": "completed"},
        {"id": "x" * 300, "outcome": "completed"},
        {"id": "run-1"},
        {"id": "run-1", "outcome": "finished"},
        {"id": "run-1", "outcome": "failed", "reason": 1},
    ],
)
async def test_malformed_run_is_rejected(agent: _Agent, run: object) -> None:
    await agent.post(
        {"type": "subagent.status", "data": {"idle": True, "run": run}}, status_code=400
    )


async def test_claude_reports_a_stopped_agent_after_a_restart(agent: _Agent) -> None:
    """The restarted chat's own notice also settles agents of an older runner."""
    await agent.notice(None, "stopped")
    assert await agent.state() == (False, "cancelled")


async def test_several_agents_keep_their_own_state(agent: _Agent) -> None:
    route = agent.route
    reports = {
        "in_progress": {
            "type": "external_session_status",
            "data": {"status": "running", "run": {"id": "a"}},
        },
        "failed": {
            "type": "subagent.status",
            "data": {"idle": True, "run": {"id": "b", "outcome": "failed"}},
        },
    }
    expected = {route.child_id: "in_progress"}
    await agent.works("run-1")
    try:
        for state, body in reports.items():
            child = route.store.create_conversation(
                kind="sub_agent", parent_conversation_id=route.parent_id
            )
            expected[child.id] = state
            response = await route.client.post(f"/v1/sessions/{child.id}/events", json=body)
            assert response.status_code == 202, response.text
        await _flush_live_state()
        response = await route.client.get(f"/v1/sessions/{route.parent_id}/child_sessions")
        assert {row["id"]: row["current_task_status"] for row in response.json()["data"]} == (
            expected
        )
    finally:
        for child_id in expected:
            common._session_status_cache.pop(child_id, None)
