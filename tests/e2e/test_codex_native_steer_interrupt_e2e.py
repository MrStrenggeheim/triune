"""Finish streaming before steering, then exercise targeted and stale Stop."""

import asyncio
import json
from pathlib import Path

import httpx
import pytest

from omnigent.harnesses.codex_native.app_server import client_for_transport
from omnigent.harnesses.codex_native.bridge import read_bridge_state
from tests._helpers.native_session import create_native_session
from tests._helpers.polling import poll_until
from tests._helpers.session import bind_session_runner, send_user_text
from tests.e2e.conftest import configure_mock_llm, get_mock_requests, release_mock_gate
from tests.e2e.test_codex_native_parent_independent_child_wake_e2e import (
    _PARENT_MODEL,
)
from tests.e2e.test_codex_native_parent_independent_child_wake_e2e import (
    codex_wake_rig as codex_wake_rig,
)


@pytest.mark.timeout(140)
def test_stop_after_native_steer(
    codex_wake_rig: tuple[httpx.Client, Path, str, str],
) -> None:
    client, workspace, runner_id, provider = codex_wake_rig
    base = str(client.base_url).rstrip("/")
    answer = "Streaming " + "more words " * 20 + "ORIGINAL_FINAL_MARKER"
    follow_up = "continue-after-step"
    configure_mock_llm(
        provider,
        [
            {"stream": True, "chunk_delay": 0.1, "text": answer},
            {"block": True, "text": "never finish"},
            {"block": True, "text": "successor finished"},
        ],
        key=_PARENT_MODEL,
        required_tools=["exec_command"],
    )
    session_id = create_native_session(
        client, base, harness="codex", model=_PARENT_MODEL, metadata={"workspace": str(workspace)}
    )["session_id"]
    bind_session_runner(client.patch, base, session_id, runner_id)
    url = f"/v1/sessions/{session_id}"

    def snapshot():
        return client.get(url).raise_for_status().json()

    def received(marker: str) -> bool:
        return any(
            marker in json.dumps(req.get("input")) and req.get("tools")
            for req in get_mock_requests(provider)
        )

    def stop(target: str, *, lose_ack: bool = False):
        body = {"type": "interrupt", "data": {"response_id": target}}
        headers = {"Idempotency-Key": "stop-first"} if lose_ack else {}
        if lose_ack:
            # Close before reading the receipt, then retry the same command.
            with client.stream("POST", f"{url}/events", json=body, headers=headers) as response:
                assert response.status_code == 202
        result = client.post(f"{url}/events", json=body, headers=headers)
        receipt = result.raise_for_status().json()
        assert receipt["response_id"] == target
        return receipt["interrupt_outcome"]

    with client.stream("GET", f"{url}/stream", timeout=60) as stream:
        stream.raise_for_status()
        lines = stream.iter_lines()
        assert any(line.startswith("event:") for line in lines)
        send_user_text(client, session_id=session_id, text="begin-first")
        assert any(line.strip() == "event: response.output_text.delta" for line in lines)
        first = snapshot()["active_response_id"]
        send_user_text(client, session_id=session_id, text=follow_up)
    poll_until(lambda: received(follow_up))
    steps = [
        req["input"]
        for req in get_mock_requests(provider, key=_PARENT_MODEL)
        if req.get("tools") and "begin-first" in json.dumps(req["input"])
    ]
    assert len(steps) == 2
    # Codex must finish this model step before consuming the pending input.
    messages = [
        (item.get("role"), part.get("text"))
        for item in steps[1]
        if item.get("type") == "message"
        for part in item["content"]
    ]
    assert messages.count(("user", follow_up)) == 1
    assert ("assistant", answer) in messages[: messages.index(("user", follow_up))]
    poll_until(lambda: answer in json.dumps(snapshot()["items"]))
    bridge = workspace.parent / "home/.omnigent/codex-native"
    state = read_bridge_state(next(bridge.glob("*/state.json")).parent)
    assert state and first == f"codex_{state.active_turn_id}"

    async def latest():
        peer = client_for_transport(state.socket_path)
        await peer.connect()
        try:
            result = await peer.request(
                "thread/turns/list", {"threadId": state.thread_id, "limit": 1}
            )
            return result["result"]["data"][0]
        finally:
            await peer.close()

    # Codex accepts the steer before it echoes it into the transcript.
    logs = bridge.parent / "logs/harness"
    accepted = f"Codex native steered active turn: turn_id={state.active_turn_id}"

    def steer_count() -> int:
        return sum(path.read_text().count(accepted) for path in logs.glob("*.log"))

    for expected in (2, 3):
        send_user_text(client, session_id=session_id, text="steer-first")
        poll_until(lambda expected=expected: steer_count() == expected)
        assert snapshot()["active_response_id"] == first
    assert stop(first, lose_ack=True) == "interrupted"
    interrupted = asyncio.run(latest())
    assert interrupted["status"] == "interrupted" and first == f"codex_{interrupted['id']}"
    assert steer_count() == 3
    release_mock_gate(provider)
    send_user_text(client, session_id=session_id, text="begin-successor")
    poll_until(lambda: received("begin-successor"))
    successor = snapshot()["active_response_id"]
    assert successor and successor != first
    assert stop(first) == "superseded"
    active = asyncio.run(latest())
    assert active["status"] == "inProgress" and successor == f"codex_{active['id']}"
    release_mock_gate(provider)
    poll_until(lambda: "successor finished" in json.dumps(snapshot()["items"]))
    completed = asyncio.run(latest())
    assert completed["status"] == "completed" and successor == f"codex_{completed['id']}"
