# Modified for Triune.
"""An authoritative idle status delivers a child's result to the parent inbox.

A quiet transcript is no such status: the Claude forwarder's run tests cover
that, and server route tests cover observations that never reach the runner.
"""

from __future__ import annotations

import asyncio
from collections.abc import Iterator
from typing import Any

import pytest

from omnigent.runner import create_runner_app, subagent_work
from omnigent.spec.types import AgentSpec, ExecutorSpec
from tests.runner.conftest import (
    _FakeProcessManager,
    _runner_client,
    _ScriptedHarnessClient,
)
from tests.runner.helpers import NullServerClient

PARENT_SESSION_ID = "conv_parent_idle"
CHILD_SESSION_ID = "conv_child_idle"


@pytest.fixture
def _clean_registry() -> Iterator[None]:
    """Snapshot and restore the process-wide sub-agent / inbox registries."""
    saved = (
        dict(subagent_work._subagent_work_by_child),
        {k: set(v) for k, v in subagent_work._subagent_work_by_parent.items()},
        dict(subagent_work._session_inboxes_ref),
        set(subagent_work._drained_delivered_subagent_children),
    )
    subagent_work._subagent_work_by_child.clear()
    subagent_work._subagent_work_by_parent.clear()
    subagent_work._session_inboxes_ref.clear()
    subagent_work._drained_delivered_subagent_children.clear()
    try:
        yield
    finally:
        subagent_work._subagent_work_by_child.clear()
        subagent_work._subagent_work_by_child.update(saved[0])
        subagent_work._subagent_work_by_parent.clear()
        subagent_work._subagent_work_by_parent.update(saved[1])
        subagent_work._session_inboxes_ref.clear()
        subagent_work._session_inboxes_ref.update(saved[2])
        subagent_work._drained_delivered_subagent_children.clear()
        subagent_work._drained_delivered_subagent_children.update(saved[3])


class _SnapshotServerClient(NullServerClient):
    """Server client returning a claude-native child snapshot for GET …/{child}."""

    class _ChildResp:
        status_code = 200

        def __init__(self, payload: dict[str, Any]) -> None:
            self._payload = payload

        def json(self) -> dict[str, Any]:
            return self._payload

        def raise_for_status(self) -> None:
            return None

    async def get(self, url: str, **kwargs: Any) -> Any:
        del kwargs
        if url.rstrip("/").endswith(CHILD_SESSION_ID):
            return self._ChildResp(
                {
                    "id": CHILD_SESSION_ID,
                    "agent_id": "ag_child_idle",
                    "agent_name": "claude-native",
                    "sub_agent_name": "general-purpose",
                    "parent_session_id": PARENT_SESSION_ID,
                    "created_at": 0,
                    "workspace": None,
                }
            )
        if url.rstrip("/").endswith("/items"):
            return self._ChildResp({"data": [], "has_more": False})
        return self._Response()


async def _post_status_to_runner(
    status: str,
    *,
    output: str | None = None,
) -> tuple[int, list[dict[str, Any]]]:
    """POST an ``external_session_status`` edge for the child to the real runner app.

    Mirrors what the AP server's relay does with a forwarder status post.
    The child is registered as in-flight sub-agent work for the parent, and
    the parent's inbox queue is seeded, exactly as after a live Task spawn.

    :param status: Status value the forwarder emitted, e.g. ``"idle"``.
    :param output: Optional forwarded output text.
    :returns: ``(http_status, drained_parent_inbox_items)``.
    """
    subagent_work._session_inboxes_ref[PARENT_SESSION_ID] = asyncio.Queue()
    subagent_work.register_subagent_work(
        parent_session_id=PARENT_SESSION_ID,
        child_session_id=CHILD_SESSION_ID,
        agent="general-purpose",
        title="long-running background research task",
    )

    pm = _FakeProcessManager(_ScriptedHarnessClient([]))

    async def _resolver(agent_id: str, session_id: str | None = None) -> AgentSpec:
        del agent_id, session_id
        return AgentSpec(
            spec_version=1,
            name="general-purpose",
            executor=ExecutorSpec(type="omnigent", config={"harness": "claude-native"}),
        )

    app = create_runner_app(
        process_manager=pm,  # type: ignore[arg-type]
        spec_resolver=_resolver,
        server_client=_SnapshotServerClient(),  # type: ignore[arg-type]
    )

    data: dict[str, Any] = {"status": status}
    if output is not None:
        data["output"] = output
    async with _runner_client(app) as client:
        resp = await client.post(
            f"/v1/sessions/{CHILD_SESSION_ID}/events",
            json={"type": "external_session_status", "data": data},
        )

    inbox = subagent_work._session_inboxes_ref.get(PARENT_SESSION_ID)
    items: list[dict[str, Any]] = []
    if inbox is not None:
        while not inbox.empty():
            items.append(inbox.get_nowait())
    return resp.status_code, items


@pytest.mark.asyncio
async def test_explicit_idle_edge_still_delivers_completion(
    _clean_registry: None,
) -> None:
    """A genuine terminal ``idle`` edge must still wake the parent inbox.

    Guards the legitimate completion contract so the inactivity fix cannot
    simply suppress every ``idle`` edge: an authoritative terminal ``idle``
    (with the child's final output attached) must keep delivering a
    ``completed`` item to the parent's inbox.
    """
    http, items = await _post_status_to_runner(
        "idle",
        output="task complete: all findings summarized",
    )

    assert http == 204, f"genuine idle edge returned unexpected HTTP {http}"
    assert items, (
        "A genuine terminal idle edge delivered nothing to the parent inbox — "
        "the inactivity fix must not suppress real completions."
    )
    assert items[0]["status"] == "completed"
    assert items[0]["conversation_id"] == CHILD_SESSION_ID
    assert "task complete" in items[0].get("output", "")
