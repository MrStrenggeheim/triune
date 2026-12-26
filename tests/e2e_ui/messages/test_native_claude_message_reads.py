"""Real Claude reads messages mid-turn and after a compaction, and Stop returns the rest."""

from __future__ import annotations

import json
import time
import uuid
from collections.abc import Callable, Iterator
from typing import Any

import httpx
import pytest

from tests.e2e_ui import conftest as ui_fixtures
from tests.helpers.ui_configuration import _CLAUDE_MOCK_MODEL

from .test_native_claude_shell_input import (  # noqa: F401 — autouse CLI availability guard
    _requires_mockable_claude,
)

pytestmark = [pytest.mark.nightly, pytest.mark.timeout(300)]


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


class _Chat:
    """A native Claude chat whose model answers are scripted."""

    def __init__(self, url: str, provider: str) -> None:
        self.url, self.provider = url, provider

    def script(self, *answers: dict[str, Any], **route: Any) -> None:
        ui_fixtures.configure_mock_llm(self.provider, list(answers), **route)

    def get(self, path: str = "") -> dict[str, Any]:
        return httpx.get(self.url + path, timeout=30).raise_for_status().json()

    def post(self, event_type: str, **data: Any) -> None:
        event = {"type": event_type, "data": data}
        httpx.post(f"{self.url}/events", json=event, timeout=120).raise_for_status()

    def send(self, text: str) -> str:
        stable_id = uuid.uuid4().hex
        content = [{"type": "input_text", "text": text}]
        self.post("message", role="user", stable_id=stable_id, content=content)
        return stable_id

    def items(self) -> list[dict[str, Any]]:
        return self.get("/items?limit=100")["data"]

    def read(self) -> list[str]:
        return [i["input_stable_id"] for i in self.items() if i.get("input_stable_id")]

    def waiting(self) -> list[str]:
        return [entry["item_id"] for entry in self.get()["pending_inputs"]]

    def on_shelf(self) -> list[str]:
        return [entry["stableId"] for entry in self.get("/queued-messages")["recovered"]]

    def works(self) -> bool:
        return self.get()["status"] == "running"

    def rests(self) -> bool:
        return not self.works()


@pytest.fixture
def chat(
    live_server: str,
    mock_llm_server_url: str,
    tmp_path_factory: pytest.TempPathFactory,
    claude_managed_settings: None,
) -> Iterator[_Chat]:
    with ui_fixtures.native_claude_mock_session_context(
        live_server,
        mock_llm_server_url,
        tmp_path_factory,
        terminal_launch_args=["--allowedTools", "Bash"],
    ) as (base_url, session_id):
        ui_fixtures.reset_mock_llm(mock_llm_server_url)
        for model in ("default", _CLAUDE_MOCK_MODEL):
            ui_fixtures.set_fallback_mock_llm(mock_llm_server_url, model, "Done.")
        yield _Chat(f"{base_url}/v1/sessions/{session_id}", mock_llm_server_url)


def test_messages_wait_until_claude_reads_them(chat: _Chat) -> None:
    chat.script(
        _run("sleep 12"),
        {"text": "Finished the first turn."},
        key=_CLAUDE_MOCK_MODEL,
        required_tools=["Bash"],
    )
    slow = {"text": "A slow reply.", "chunk_delay": 8}
    chat.script(slow, match="Write slowly", required_tools=["Bash"])

    first = chat.send("Start working")
    _until(lambda: chat.read() == [first], "Claude never read the message sent while it was idle")
    _until(chat.works, "Claude never started its turn")
    # Claude is inside a command, so it cannot have read either of these yet.
    same = [chat.send("Also check the header"), chat.send("Also check the header")]
    assert chat.waiting() == same
    assert chat.read() == [first]
    _until(lambda: not chat.waiting(), "Claude read the messages but they still wait")
    assert chat.read() == [first, *same]
    assert chat.on_shelf() == []

    _until(chat.rests, "Claude never finished its turn")
    second = chat.send("Write slowly")
    _until(lambda: chat.read()[-1] == second, "Claude never read the second turn's message")
    _until(chat.works, "Claude never started its second turn")
    # Once its reply has begun, Claude reads nothing more until the reply ends.
    time.sleep(10)
    in_the_terminal = chat.send("Never read")
    time.sleep(3)
    still_being_typed = chat.send("Never read")
    assert chat.waiting() == [in_the_terminal, still_being_typed]
    chat.post("stop_session")
    # Stop answers once this is settled, because a managed runner ends right after.
    assert chat.waiting() == []
    assert chat.on_shelf() == [in_the_terminal, still_being_typed]
    assert chat.get()["status"] == "idle"
    assert chat.read() == [first, *same, second]


def test_message_sent_while_claude_compacts_is_kept(chat: _Chat) -> None:
    before = []
    for text in ("Remember the first thing", "Remember the second thing"):
        before.append(chat.send(text))
        _until(lambda: chat.read() == before, "Claude never read a message sent while it was idle")
        _until(chat.rests, "Claude never finished its turn")
    summary = {"text": "<summary>Two things to remember.</summary>", "chunk_delay": 4}
    chat.script(summary, match="summary of the conversation")

    chat.post("compact")
    time.sleep(6)
    during = chat.send("Do not forget this")
    assert "compaction" not in [item["type"] for item in chat.items()]
    assert chat.waiting() == [during]
    assert chat.read() == before
    _until(lambda: not chat.waiting(), "Claude read the message but it still waits", 60)
    assert chat.read() == [*before, during]
    assert chat.on_shelf() == []
    # A rebuilt chat starts from the marker, so the message has to follow it.
    order = [i.get("input_stable_id") or i["type"] for i in chat.items()]
    assert order.count("compaction") == 1
    assert order.index("compaction") < order.index(during)
