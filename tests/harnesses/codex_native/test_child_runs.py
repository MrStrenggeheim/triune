# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
# Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
"""Codex decides whether a child agent works, also when its app-server has been replaced."""

from __future__ import annotations

import asyncio
import json
from typing import Any

import httpx
import pytest

from omnigent.harnesses.codex_native import child_runs
from omnigent.harnesses.codex_native import forwarder as fwd

# ``thread/read`` answers as codex-cli 0.177.4 gives them for a killed and a live app-server.
_NOT_LOADED = {"type": "notLoaded"}
_ACTIVE = {"type": "active", "activeFlags": []}


class _Codex:
    def __init__(self, threads: dict[str, dict[str, Any]]) -> None:
        self.threads = threads

    async def request(self, method: str, params: dict[str, Any]) -> dict[str, Any]:
        assert (method, params["includeTurns"]) == ("thread/read", True)
        if params["threadId"] not in self.threads:
            raise RuntimeError("no rollout found for thread id")
        return {"result": {"thread": self.threads[params["threadId"]]}}


class _Server:
    def __init__(self, children: list[dict[str, Any]]) -> None:
        self.children = children
        self.posts: list[tuple[str, str, dict[str, Any]]] = []

    def __call__(self, request: httpx.Request) -> httpx.Response:
        if request.method == "GET":
            assert request.url.path == "/v1/sessions/parent/child_sessions"
            return httpx.Response(200, json={"data": self.children})
        body = json.loads(request.content)
        self.posts.append((request.url.path.split("/")[3], body["type"], body["data"]))
        return httpx.Response(202, json={"queued": False})


def _child(thread: str, *, busy: bool, error: str | None = None) -> dict[str, Any]:
    return {
        "id": f"session-{thread}",
        "busy": busy,
        "labels": {"omnigent.codex_native.subagent_thread_id": thread},
        "last_task_error": {"code": error, "message": "…"} if error else None,
    }


def _thread(turn_status: str, status: dict[str, Any] = _NOT_LOADED, **turn: Any) -> dict[str, Any]:
    turns = [{"id": "old", "status": "completed"}, {"id": "last", "status": turn_status, **turn}]
    return {"status": status, "turns": turns}


async def _watch(
    server: _Server,
    codex: _Codex,
    monkeypatch: pytest.MonkeyPatch,
    *open_turns: dict[str, str],
) -> None:
    """Run the watcher until it has repeated each of *open_turns* once."""
    pending = list(open_turns)

    async def pause(seconds: float) -> None:
        assert seconds == child_runs.RUN_REPEAT_S
        if not pending:
            raise asyncio.CancelledError

    monkeypatch.setattr(fwd, "_sleep", pause)
    async with httpx.AsyncClient(
        base_url="http://test", transport=httpx.MockTransport(server)
    ) as client:
        with pytest.raises(asyncio.CancelledError):
            await child_runs.watch_child_runs(client, codex, "parent", lambda: pending.pop(0))


@pytest.mark.parametrize("disconnected", [False, True])
@pytest.mark.parametrize(
    ("thread", "end"),
    [
        (_thread("interrupted"), {"outcome": "cancelled", "reason": child_runs.ENDED_REASON}),
        (_thread("interrupted", {"type": "idle"}), {"outcome": "cancelled"}),
        (_thread("completed"), {"outcome": "completed"}),
        (
            _thread("failed", error={"message": "Usage limit reached"}),
            {"outcome": "failed", "reason": "Usage limit reached"},
        ),
        (_thread("inProgress", _ACTIVE), None),
        ({"status": _NOT_LOADED, "turns": []}, None),
    ],
)
async def test_new_app_server_settles_children_of_the_former_one(
    thread: dict[str, Any],
    end: dict[str, str] | None,
    disconnected: bool,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    child = _child(
        "a", busy=not disconnected, error="runner_disconnected" if disconnected else None
    )
    server = _Server([_child("unreadable", busy=True), child])
    await _watch(server, _Codex({"a": thread}), monkeypatch)
    expected = {"idle": True, "run": {"id": "codex_last", **(end or {})}}
    assert server.posts == ([("session-a", "subagent.status", expected)] if end else [])


async def test_settled_children_and_other_harnesses_are_left_alone(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    other = {**_child("x", busy=True), "labels": {"omnigent.claude_native.subagent_id": "x"}}
    server = _Server([_child("a", busy=False), _child("b", busy=False, error="limit"), other])
    threads = {name: _thread("interrupted") for name in ("a", "b", "x")}
    await _watch(server, _Codex(threads), monkeypatch)
    assert server.posts == []


async def test_open_turns_are_repeated_until_they_end(monkeypatch: pytest.MonkeyPatch) -> None:
    server = _Server([])
    await _watch(server, _Codex({}), monkeypatch, {"one": "t1", "two": "t2"}, {"two": "t2"}, {})
    running = [(session, data["response_id"]) for session, _, data in server.posts]
    assert running == [("one", "codex_t1"), ("two", "codex_t2"), ("two", "codex_t2")]
    assert {data["status"] for _, _, data in server.posts} == {"running"}
