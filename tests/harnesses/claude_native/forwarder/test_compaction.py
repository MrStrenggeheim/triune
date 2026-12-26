# Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
"""Which compactions of a native Claude chat reach the server, and when its live line shows."""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

import httpx
import pytest

from omnigent.harnesses.claude_native import forwarder
from omnigent.harnesses.claude_native.bridge import PaneSignals, record_hook_event

_CLAUDE_SESSION = "00000000-0000-4000-8000-000000000041"
_SUMMARY = "This session is being continued from a previous conversation. Scripted summary."


def _message(role: str, uid: str, text: str) -> dict[str, Any]:
    return {"type": role, "uuid": uid, "message": {"role": role, "content": text}}


def _compaction(number: int, *kept: str) -> list[dict[str, Any]]:
    """The two records Claude writes when it has compacted the chat itself."""
    boundary, summary = f"boundary-{number}", f"summary-{number}"
    return [
        {
            "type": "system",
            "subtype": "compact_boundary",
            "uuid": boundary,
            "compactMetadata": {
                "trigger": "auto",
                "preservedMessages": {"anchorUuid": summary, "uuids": list(kept)},
            },
        },
        {**_message("user", summary, _SUMMARY), "parentUuid": boundary, "isCompactSummary": True},
    ]


def _compact_command(output: str) -> list[dict[str, Any]]:
    return [
        _message(
            "user", "command", "<command-name>/compact</command-name><command-args></command-args>"
        ),
        {"type": "system", "subtype": "local_command", "uuid": "output", "content": output},
    ]


class _Chat:
    """One native chat: Claude's recording, hooks and screen, and what its forwarder sends."""

    def __init__(self, tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
        self.bridge = tmp_path / "bridge"
        self.recording = tmp_path / f"{_CLAUDE_SESSION}.jsonl"
        self.recording.touch()
        self.screen_shows_compacting = False
        self.sent: list[dict[str, Any]] = []
        self.fail_next: int | None = None
        self.hook("SessionStart", source="startup")
        self.restart(seen_nothing=True)
        monkeypatch.setattr(
            forwarder,
            "read_pane_signals",
            lambda _bridge: PaneSignals(compacting=self.screen_shows_compacting),
        )

    def restart(self, *, seen_nothing: bool = False) -> None:
        """Start a new forwarder, optionally without the cursor of the previous one."""
        if seen_nothing or not hasattr(self, "transcript"):
            self.transcript = forwarder.TranscriptForwardState(self.recording, 0, 0)
        self.hooks = forwarder.HookForwardState(event_cursor=0, byte_offset=0)
        self.dedupe = forwarder._ForwardDedupeState()
        self.retries = forwarder._PostRetryTracker(base_delay_s=0)

    def hook(self, name: str, **fields: Any) -> None:
        record_hook_event(
            self.bridge,
            {
                "hook_event_name": name,
                "session_id": _CLAUDE_SESSION,
                "transcript_path": str(self.recording),
                **fields,
            },
        )

    def write(self, *records: dict[str, Any]) -> None:
        with self.recording.open("a", encoding="utf-8") as recording:
            recording.writelines(json.dumps(record) + "\n" for record in records)

    def _answer(self, request: httpx.Request) -> httpx.Response:
        if request.method == "GET":
            return httpx.Response(200, json={"data": [{"id": "last-stored-item"}]})
        if self.fail_next:
            status, self.fail_next = self.fail_next, None
            return httpx.Response(status, json={})
        self.sent.append(json.loads(request.content))
        return httpx.Response(202, json={"queued": True, "item_id": "stored"})

    async def poll(self, *, seconds_later: float = forwarder._PANE_POLL_INTERVAL_S) -> None:
        """One pass of the forwarder loop, *seconds_later* than the previous one."""
        self.dedupe.pane_next_read -= seconds_later
        async with httpx.AsyncClient(
            transport=httpx.MockTransport(self._answer), base_url="http://triune"
        ) as client:
            target = {"session_id": "chat", "bridge_dir": self.bridge, "dedupe": self.dedupe}
            self.transcript = await forwarder._forward_available_items(
                client=client,
                agent_name="claude",
                state=self.transcript,
                retry_tracker=self.retries,
                **target,
            )
            self.hooks = await forwarder._forward_available_status_events(
                client=client,
                state=self.hooks,
                retry_tracker=self.retries,
                task_subjects={},
                task_statuses={},
                task_order=[],
                **target,
            )
            await forwarder._forward_pane_signals(client, **target)

    def compactions(self) -> list[dict[str, Any]]:
        return [event["data"] for event in self.sent if event["type"] == "compaction"]

    def live_line(self) -> list[str]:
        return [
            event["data"]["status"]
            for event in self.sent
            if event["type"] == "external_compaction_status"
        ]


@pytest.fixture
def chat(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> _Chat:
    return _Chat(tmp_path, monkeypatch)


@pytest.mark.asyncio
async def test_background_agents_compacting_leave_the_main_chat_alone(chat: _Chat) -> None:
    chat.write(_message("user", "question", "start several agents"))
    for number in range(4):
        agent = {"agent_id": f"worker-{number}", "agent_type": "general-purpose"}
        chat.hook("PreCompact", trigger="auto", **agent)
        await chat.poll()
        chat.hook("SessionStart", source="compact", **agent)
        await chat.poll()

    assert [event["type"] for event in chat.sent] == ["external_conversation_item"]


@pytest.mark.asyncio
async def test_a_summary_prepared_in_the_background_shows_nothing(chat: _Chat) -> None:
    chat.hook("PreCompact", trigger="auto")
    for _ in range(3):
        await chat.poll()

    assert chat.sent == []


@pytest.mark.asyncio
async def test_a_finished_compaction_is_reported_with_its_identity_and_context(
    chat: _Chat,
) -> None:
    chat.write(_message("user", "kept", "recent question"), *_compaction(1, "kept"))
    chat.hook("SessionStart", source="compact")
    for _ in range(3):
        await chat.poll()
    chat.restart()
    await chat.poll()

    [marker] = chat.compactions()
    assert marker["compaction_id"] == "summary-1"
    assert marker["summary"] == _SUMMARY
    assert marker["last_item_id"] == "last-stored-item"
    assert [row["content"] for row in marker["compacted_messages"]] == [
        _SUMMARY,
        "recent question",
    ]
    assert chat.live_line() == []

    # The server stores a repeated identity once, so a lost cursor adds no second row.
    chat.restart(seen_nothing=True)
    await chat.poll()
    assert [data["compaction_id"] for data in chat.compactions()] == ["summary-1", "summary-1"]


@pytest.mark.asyncio
async def test_each_compaction_keeps_its_own_identity(chat: _Chat) -> None:
    chat.write(*_compaction(1), _message("user", "next", "go on"), *_compaction(2, "next"))
    await chat.poll()

    assert [data["compaction_id"] for data in chat.compactions()] == ["summary-1", "summary-2"]


@pytest.mark.asyncio
async def test_an_undelivered_compaction_is_sent_again_before_later_messages(chat: _Chat) -> None:
    chat.write(*_compaction(1), _message("user", "next", "go on"))
    chat.fail_next = 503
    await chat.poll()
    assert chat.sent == []

    await chat.poll()
    assert [event["type"] for event in chat.sent] == ["compaction", "external_conversation_item"]


@pytest.mark.asyncio
async def test_a_context_too_large_to_send_is_left_out(
    chat: _Chat, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(forwarder, "MAX_SUBAGENT_EVENT_BATCH_BYTES", 1000)
    chat.write(_message("user", "kept", "x" * 1000), *_compaction(1, "kept"))
    await chat.poll()

    [marker] = chat.compactions()
    assert marker["summary"] == _SUMMARY
    assert "compacted_messages" not in marker


@pytest.mark.asyncio
async def test_the_live_line_follows_claudes_own_screen(chat: _Chat) -> None:
    chat.screen_shows_compacting = True
    await chat.poll()
    await chat.poll()
    chat.screen_shows_compacting = False
    await chat.poll()
    # One unreadable screen does not end the line.
    assert chat.live_line() == ["in_progress", "in_progress"]

    await chat.poll()
    await chat.poll()
    assert chat.live_line() == ["in_progress", "in_progress", "failed"]


@pytest.mark.asyncio
async def test_a_finished_compaction_ends_the_live_line(chat: _Chat) -> None:
    chat.screen_shows_compacting = True
    await chat.poll()
    chat.write(*_compaction(1))
    # Claude's screen still shows its line at the moment the summary is recorded.
    await chat.poll()
    chat.screen_shows_compacting = False
    for _ in range(3):
        await chat.poll()

    assert chat.live_line() == ["in_progress"]
    assert len(chat.compactions()) == 1


@pytest.mark.asyncio
async def test_a_compact_command_always_ends(chat: _Chat) -> None:
    """A queued /compact waits for an end even if it was cancelled before a screen showed it."""
    chat.hook("PreCompact", trigger="manual")
    for _ in range(3):
        await chat.poll()

    assert chat.live_line() == ["failed"]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("output", "shown"),
    [
        (
            "<local-command-stdout>Not enough messages to compact.</local-command-stdout>",
            "Not enough messages to compact.",
        ),
        (
            "<local-command-stderr>Error during compaction: API Error: 400</local-command-stderr>",
            "Error during compaction: API Error: 400",
        ),
    ],
    ids=["refused", "failed"],
)
async def test_a_compact_command_without_effect_ends_and_says_why(
    chat: _Chat, output: str, shown: str
) -> None:
    chat.write(*_compact_command(output))
    await chat.poll()

    ended, command = chat.sent
    assert ended == {"type": "external_compaction_status", "data": {"status": "failed"}}
    assert command["data"]["item_type"] == "slash_command"
    assert command["data"]["item_data"]["output"] == shown
