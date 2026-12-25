"""Real Claude reads messages mid-turn, and Stop returns the ones it never read."""

from __future__ import annotations

import json
import time
import uuid
from collections.abc import Callable
from typing import Any

import httpx
import pytest

from tests.e2e_ui import conftest as ui_fixtures
from tests.helpers.ui_configuration import _CLAUDE_MOCK_MODEL

from .test_native_claude_shell_input import (  # noqa: F401 — autouse CLI availability guard
    _requires_mockable_claude,
)


def _run(command: str) -> dict[str, Any]:
    arguments = json.dumps({"command": command, "description": "Work for a while"})
    return {
        "tool_calls": [
            {"call_id": f"toolu_{uuid.uuid4().hex[:12]}", "name": "Bash", "arguments": arguments}
        ]
    }


def _until(condition: Callable[[], bool], what: str, seconds: float = 45) -> None:
    deadline = time.monotonic() + seconds
    while not condition():
        assert time.monotonic() < deadline, what
        time.sleep(0.1)


@pytest.mark.nightly
@pytest.mark.timeout(300)
def test_messages_wait_until_claude_reads_them(
    live_server: str,
    mock_llm_server_url: str,
    tmp_path_factory: pytest.TempPathFactory,
    claude_managed_settings: None,
) -> None:
    with ui_fixtures.native_claude_mock_session_context(
        live_server,
        mock_llm_server_url,
        tmp_path_factory,
        terminal_launch_args=["--allowedTools", "Bash"],
    ) as (base_url, session_id):
        session = f"{base_url}/v1/sessions/{session_id}"
        ui_fixtures.reset_mock_llm(mock_llm_server_url)
        for model in ("default", _CLAUDE_MOCK_MODEL):
            ui_fixtures.set_fallback_mock_llm(mock_llm_server_url, model, "Done.")
        ui_fixtures.configure_mock_llm(
            mock_llm_server_url,
            [_run("sleep 12"), {"text": "Finished the first turn."}],
            key=_CLAUDE_MOCK_MODEL,
            required_tools=["Bash"],
        )
        ui_fixtures.configure_mock_llm(
            mock_llm_server_url,
            [{"text": "A slow reply.", "chunk_delay": 8}],
            match="Write slowly",
            required_tools=["Bash"],
        )

        def get(path: str = "") -> dict[str, Any]:
            return httpx.get(session + path, timeout=30).raise_for_status().json()

        def send(text: str) -> str:
            stable_id = uuid.uuid4().hex
            data = {
                "role": "user",
                "stable_id": stable_id,
                "content": [{"type": "input_text", "text": text}],
            }
            event = {"type": "message", "data": data}
            httpx.post(f"{session}/events", json=event, timeout=120).raise_for_status()
            return stable_id

        def waiting() -> list[str]:
            return [entry["item_id"] for entry in get()["pending_inputs"]]

        def read() -> list[str]:
            items = get("/items?limit=100")["data"]
            return [item["input_stable_id"] for item in items if item.get("input_stable_id")]

        def on_shelf() -> list[str]:
            return [entry["stableId"] for entry in get("/queued-messages")["recovered"]]

        def turn_is_running() -> bool:
            return get()["status"] == "running"

        first = send("Start working")
        _until(lambda: read() == [first], "Claude never read the message sent while it was idle")
        _until(turn_is_running, "Claude never started its turn")
        # Claude is inside a command, so it cannot have read either of these yet.
        same = [send("Also check the header"), send("Also check the header")]
        assert waiting() == same
        assert read() == [first]
        _until(lambda: not waiting(), "Claude read the messages but they still wait")
        assert read() == [first, *same]
        assert on_shelf() == []

        _until(lambda: not turn_is_running(), "Claude never finished its turn")
        second = send("Write slowly")
        _until(lambda: read()[-1] == second, "Claude never read the second turn's message")
        _until(turn_is_running, "Claude never started its second turn")
        # Once its reply has begun, Claude reads nothing more until the reply ends.
        time.sleep(10)
        in_the_terminal = send("Never read")
        time.sleep(3)
        still_being_typed = send("Never read")
        assert waiting() == [in_the_terminal, still_being_typed]
        stop = {"type": "stop_session", "data": {}}
        httpx.post(f"{session}/events", json=stop, timeout=60).raise_for_status()
        # Stop answers once this is settled, because a managed runner ends right after.
        assert waiting() == []
        assert on_shelf() == [in_the_terminal, still_being_typed]
        assert get()["status"] == "idle"
        assert read() == [first, *same, second]
