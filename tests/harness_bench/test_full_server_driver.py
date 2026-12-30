# Modified for Triune.
"""Unit tests for full-server session polling."""

from __future__ import annotations

import json
import os
from typing import Any

import pytest

from tests.harness_bench.driver import TurnResult
from tests.harness_bench.full_server import SharedFullServer
from tests.harness_bench.full_server_driver import FullServerDriver
from tests.harness_bench.profile import BenchProfile
from tests.harness_bench.runtime_env import resolve_bench_env

_PROFILE = BenchProfile(harness="fake", model="m", env_prefix="HARNESS_FAKE_", marker="MARK")


class _Response:
    def __init__(self, payload: dict[str, Any], status_code: int = 200) -> None:
        self._payload = payload
        self.status_code = status_code

    def raise_for_status(self) -> None:
        pass

    def json(self) -> dict[str, Any]:
        return self._payload


class _Stream:
    def __init__(self, events: list[str]) -> None:
        self._events = events

    def __enter__(self):
        return self

    def __exit__(self, *exc: object) -> None:
        pass

    def iter_lines(self):
        for event in self._events:
            yield f"event: {event}"
            yield f"data: {json.dumps({'type': event})}"


def test_server_is_ready_before_runner_requests_credentials(monkeypatch, tmp_path) -> None:
    from tests.harness_bench import full_server

    monkeypatch.setenv("OPENAI_BASE_URL", "https://api.example.test/v1")
    monkeypatch.setenv("OPENAI_API_KEY", "synthetic")
    monkeypatch.setenv("ANTHROPIC_BASE_URL", "https://messages.example.test")
    monkeypatch.setenv("ANTHROPIC_API_KEY", "other-family")
    monkeypatch.setenv("TRIUNE_RUNNER_TUNNEL_TOKEN", "parent-binding")
    server = SharedFullServer(resolve_bench_env(_PROFILE))
    server._tmp = tmp_path / "bench"
    monkeypatch.setattr(full_server, "find_free_port", lambda: 12345)
    steps = []
    children = []

    def spawn(args, *, env, **kwargs):
        children.append(env)
        if "TRIUNE_RUNNER_ID" in env:
            steps.append("start")

    def get(url, **kwargs):
        steps.append(url.removeprefix(server.base_url))
        return _Response({"online": True})

    monkeypatch.setattr(full_server.httpx, "get", get)
    monkeypatch.setattr(full_server.subprocess, "Popen", spawn)
    with server:
        assert steps == ["/health", "start", f"/v1/runners/{server.runner_id}/status"]
        server_env, runner_env = children
        for env in children:
            assert env["OPENAI_API_KEY"] == "synthetic"
            assert env["OPENAI_BASE_URL"] == "https://api.example.test/v1"
            assert "ANTHROPIC_API_KEY" not in env
            assert "ANTHROPIC_BASE_URL" not in env
            assert "parent-binding" not in env.values()
        binding = server_env["TRIUNE_RUNNER_TUNNEL_TOKEN"]
        assert binding == runner_env["TRIUNE_RUNNER_TUNNEL_BINDING_TOKEN"]
    assert not server._tmp.exists()


class _Client:
    def __init__(
        self,
        snapshots: list[dict[str, Any]],
        *,
        stream_events: list[str] | None = None,
    ) -> None:
        self._snapshots = iter(snapshots)
        self._stream_events = stream_events or []
        self.patches: list[tuple[str, dict[str, Any]]] = []
        self.posts: list[tuple[str, dict[str, Any]]] = []

    def get(self, _url: str) -> _Response:
        return _Response(next(self._snapshots))

    def post(self, url: str, json: dict[str, Any]) -> _Response:
        self.posts.append((url, json))
        return _Response({"id": "forked"}, status_code=201)

    def patch(self, url: str, json: dict[str, Any]) -> _Response:
        self.patches.append((url, json))
        return _Response({})

    def stream(self, method: str, url: str, timeout: float):
        return _Stream(self._stream_events)


def _driver(
    snapshots: list[dict[str, Any]],
    *,
    stream_events: list[str] | None = None,
) -> FullServerDriver:
    class _Shared:
        client = _Client(snapshots, stream_events=stream_events)
        runner_id = "runner-test"

    driver = FullServerDriver(_PROFILE, shared=_Shared())
    driver._session_id = "source"
    return driver


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-39687addf735f8"
)
def test_poll_session_collects_terminal_snapshot_once(monkeypatch) -> None:
    monkeypatch.setattr("tests.harness_bench.full_server_driver.time.sleep", lambda _: None)
    call = {"type": "function_call", "data": {"call_id": "c1", "name": "list_files"}}
    output = {"type": "function_call_output", "data": {"output": "ok"}}
    driver = _driver(
        [
            {"status": "running", "items": [call]},
            {
                "status": "idle",
                "items": [call, output, {"role": "assistant", "content": [{"text": "done"}]}],
            },
        ]
    )

    result = driver._poll_session("sess", TurnResult(), timeout=1, scan_tools=True)

    assert result.completed
    assert result.text == "done"
    assert result.tool_calls == [{"call_id": "c1", "name": "list_files", "arguments": None}]
    assert result.tool_call_allowed


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-02259750e40b1d"
)
def test_poll_session_reports_failure(monkeypatch) -> None:
    monkeypatch.setattr("tests.harness_bench.full_server_driver.time.sleep", lambda _: None)
    driver = _driver([{"status": "failed", "last_task_error": {"message": "boom"}}])

    result = driver._poll_session("sess", TurnResult(), timeout=1)

    assert result.failed
    assert result.error == {"message": "boom"}


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-927f54b1e97ba2"
)
def test_fork_probe_binds_clone_and_recalls_copied_history(monkeypatch) -> None:
    marker_item = {
        "type": "message",
        "data": {
            "role": "user",
            "content": [{"type": "input_text", "text": "MARK"}],
        },
    }
    driver = _driver([{"items": [marker_item]}])

    def _recall(sid: str, prompt: str, *, timeout: float) -> TurnResult:
        assert sid == "forked"
        assert "MARK" not in prompt
        return TurnResult(completed=True, text="MARK")

    monkeypatch.setattr(driver, "_run_turn_on_session", _recall)

    result = driver.fork_probe_turn("MARK")

    assert result.created and result.history_copied and result.recalled
    assert driver._client.patches == [("/v1/sessions/forked", {"runner_id": "runner-test"})]


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-c86447316413d9"
)
def test_reasoning_turn_counts_forwarded_deltas(monkeypatch) -> None:
    monkeypatch.setattr("tests.harness_bench.full_server_driver.time.sleep", lambda _: None)
    driver = _driver(
        [],
        stream_events=[
            "response.reasoning.started",
            "response.reasoning_text.delta",
            "response.reasoning_summary_text.delta",
            "response.output_text.delta",
            "response.completed",
        ],
    )

    result = driver.streaming_probe_turn(prompt="reason", timeout=1)

    assert result.completed
    assert result.reasoning_delta_count == 2
    assert result.text_delta_count == 1


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-fc12bad8a6d0d8"
)
def test_reasoning_probe_requests_high_effort(monkeypatch) -> None:
    driver = _driver([])
    counts = iter([2, 3])
    monkeypatch.setattr(driver, "_reasoning_item_count", lambda: next(counts))
    monkeypatch.setattr(
        driver,
        "streaming_probe_turn",
        lambda **kwargs: TurnResult(completed=True, reasoning_delta_count=1),
    )

    result = driver.reasoning_probe_turn()

    assert result.reasoning_delta_count == 1
    assert result.reasoning_item_count == 1
    assert driver._client.patches[-1] == (
        "/v1/sessions/source",
        {"reasoning_effort": "high"},
    )
