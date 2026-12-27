# Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
"""Parent event transitions shared by local and forwarded child statuses."""

import uuid
from collections.abc import Iterator
from unittest.mock import Mock

import pytest

from omnigent.runner import subagent_work
from omnigent.runner.subagent_work import publish_child_status


@pytest.fixture
def child_id() -> Iterator[str]:
    child = uuid.uuid4().hex
    subagent_work.register_child_session(
        child, parent_session_id="parent", title="worker:main", tool="worker", session_name="main"
    )
    try:
        yield child
    finally:
        subagent_work.unregister_child_session(child)
        subagent_work.unregister_subagent_work(child)


def test_duplicate_busy_edge_still_starts_a_new_dispatch(child_id: str) -> None:
    publish = Mock()
    publish_child_status(child_id, "running", publish=publish)
    work = subagent_work.register_subagent_work(
        parent_session_id="parent", child_session_id=child_id, agent="worker", title="main"
    )
    assert work.status == "launching"
    publish_child_status(child_id, "waiting", publish=publish)
    assert work.status == "running"
    publish.assert_called_once()


def test_failure_detail_changes_and_clears_on_next_busy_edge(child_id: str) -> None:
    publish = Mock()
    first = {"code": "exit", "message": "stopped"}
    second = {"code": "exit", "message": "timed out"}
    for error in ({"code": "exit", "message": ""}, first, {**first, "extra": True}, second):
        publish_child_status(child_id, "failed", publish=publish, error=error)
    publish_child_status(child_id, "idle", publish=publish)
    publish_child_status(child_id, "waiting", publish=publish, error=second)
    missing, stopped, timeout, resumed = [call.args[1]["child"] for call in publish.call_args_list]
    assert "last_task_error" not in missing
    assert stopped["last_task_error"] == first
    assert timeout["last_task_error"] == second
    assert resumed["busy"] is True
    assert resumed["last_task_error"] is None
    assert resumed["failure_dispatch_id"] is None
    assert resumed["failure_report_confirmed"] is False


def test_cancelled_survives_idle_until_next_turn_and_preview_reads_are_lazy(child_id: str) -> None:
    publish = Mock()
    history = Mock(side_effect=["  ", "  done\n"])
    for status in ("cancelled", "idle", "running", "waiting", "idle", "idle"):
        publish_child_status(child_id, status, publish=publish, read_history=history)
    cancelled, running, completed = [call.args[1]["child"] for call in publish.call_args_list]
    assert cancelled["current_task_status"] == "cancelled"
    assert "last_message_preview" not in cancelled
    assert running["current_task_status"] == "in_progress"
    assert completed["current_task_status"] == "completed"
    assert completed["last_message_preview"] == "done"
    assert history.call_count == 2
