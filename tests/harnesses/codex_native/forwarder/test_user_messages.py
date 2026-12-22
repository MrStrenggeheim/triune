# Modified for Triune.
"""User messages tests for Codex forwarder."""

from __future__ import annotations

from pathlib import Path
from unittest.mock import AsyncMock

import pytest

from omnigent.harnesses.codex_native import forwarder as fwd
from omnigent.harnesses.codex_native.bridge import (
    CodexNativeBridgeState,
    read_bridge_state,
    write_bridge_state,
)
from tests.harnesses.codex_native.forwarder._support import (
    _RecordingClient,
)


@pytest.mark.asyncio
@pytest.mark.parametrize("drop_start", [False, True])
async def test_steer_restores_native_status_once_per_live_input(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, drop_start: bool
) -> None:
    client = _RecordingClient()
    state = fwd._CodexForwarderState()
    write_bridge_state(
        tmp_path,
        CodexNativeBridgeState(
            session_id="conv_x",
            socket_path="ws://127.0.0.1:1234",
            thread_id="thread",
            codex_home=str(tmp_path / "home"),
        ),
    )
    with monkeypatch.context() as patch:
        if drop_start:
            patch.setattr(fwd, "_post_session_event", AsyncMock(return_value=None))
        await fwd._handle_turn_started(client, "conv_x", tmp_path, {"turn": {"id": "turn"}})
    assert len(client.posts) == int(not drop_start)
    client.posts.clear()

    # The proxy delivery has finished. No second turn/started arrives.
    for item_id in ("steer-1", "steer-2"):
        assert state.expect_native_input_echo(
            correlation_id=item_id, native_item_id=item_id, native_turn_id="turn"
        )
        for _ in range(2):
            await fwd._handle_completed_item(
                client,
                "conv_x",
                {
                    "threadId": "thread",
                    "turnId": "turn",
                    "item": {"type": "userMessage", "id": item_id},
                },
                forwarder_state=state,
                bridge_dir=tmp_path,
            )
    assert [body for _, body in client.posts] == [
        {
            "type": "external_session_status",
            "data": {"status": "running", "response_id": "codex_turn"},
        }
    ] * 2
    assert not state.pending_native_input_echoes


@pytest.mark.asyncio
@pytest.mark.parametrize("case", ["idle", "newer-turn", "other-thread", "other-session", "replay"])
async def test_user_item_cannot_reopen_or_replace_active_turn(tmp_path: Path, case: str) -> None:
    client = _RecordingClient()
    bridge = CodexNativeBridgeState(
        session_id="other" if case == "other-session" else "conv_x",
        socket_path="ws://127.0.0.1:1234",
        thread_id="other" if case == "other-thread" else "thread",
        codex_home=str(tmp_path / "home"),
        active_turn_id={"idle": None, "newer-turn": "new"}.get(case, "turn"),
    )
    write_bridge_state(tmp_path, bridge)
    item = {"type": "userMessage", "id": "input", "content": [{"type": "text", "text": "hi"}]}
    tracker = fwd._CodexElicitationTaskTracker()
    try:
        await fwd._handle_event(
            client,
            session_id="conv_x",
            bridge_dir=tmp_path,
            event={
                "method": "item/completed",
                "params": {"threadId": "thread", "turnId": "turn", "item": item},
            },
            usage_coalescer=fwd._SessionUsageCoalescer(client, "conv_x"),
            elicitation_tracker=tracker,
            forwarder_state=fwd._CodexForwarderState(),
            replaying=case == "replay",
        )
    finally:
        await tracker.close()
    assert [body["type"] for _, body in client.posts] == ["external_conversation_item"]
    assert read_bridge_state(tmp_path) == bridge


@pytest.mark.parametrize(
    "content,expected",
    [
        ([{"type": "image", "url": "data:image/png;base64,AAAA"}], True),
        ([{"type": "input_file", "file_data": "data:application/pdf;base64,AAAA"}], True),
        ([{"type": "text", "text": "hi"}, {"type": "image", "url": "data:x"}], True),
        ([{"type": "text", "text": "only text"}], False),
        ([], False),
        ("not a list", False),
    ],
)
def test_user_message_has_file_content(content: object, expected: bool) -> None:
    """
    Detect a non-text (image/file) block in a Codex ``userMessage``.

    Drives the gate that decides whether a text-less ``userMessage`` is a
    real image-bearing message that must be persisted. ``True`` for any
    block whose ``type`` is not ``"text"``, else ``False``. A wrong result
    re-opens the image-only regression (text-less image skipped → dropped
    bubble + pending-FIFO bleed) or makes text-only messages post twice.
    """
    assert fwd._user_message_has_file_content({"content": content}) is expected


@pytest.mark.asyncio
@pytest.mark.parametrize("from_composer", [False, True])
async def test_post_user_message_image_only_preserves_the_original_source(from_composer) -> None:
    client = _RecordingClient()
    item = {
        "type": "userMessage",
        "content": [{"type": "image", "url": "data:image/png;base64,AAAA"}],
    }
    if from_composer:
        item["clientId"] = "omnigent-input:" + "a" * 32

    await fwd._post_user_message(client, "conv_x", {"turnId": "t1"}, item)

    assert len(client.posts) == 1, "image-only userMessage must still be posted"
    _url, body = client.posts[0]
    item_data = body["data"]["item_data"]
    assert item_data["role"] == "user"
    assert item_data["content"] == (
        []
        if from_composer
        else [{"type": "input_image", "image_url": "data:image/png;base64,AAAA"}]
    )


@pytest.mark.asyncio
async def test_post_user_message_text_posts_input_text() -> None:
    """A text ``userMessage`` posts an ``input_text`` block (unchanged path)."""
    client = _RecordingClient()
    item = {"type": "userMessage", "content": [{"type": "text", "text": "hello"}]}

    await fwd._post_user_message(client, "conv_x", {"turnId": "t1"}, item)

    assert len(client.posts) == 1
    _url, body = client.posts[0]
    assert body["data"]["item_data"]["content"] == [{"type": "input_text", "text": "hello"}]


@pytest.mark.asyncio
async def test_post_user_message_truly_empty_is_skipped() -> None:
    """
    A ``userMessage`` with neither text nor a file block is not posted.

    Without this guard the forwarder would emit spurious empty user
    bubbles. A failure (a post recorded) means the empty-skip branch broke.
    """
    client = _RecordingClient()
    item = {"type": "userMessage", "content": []}

    await fwd._post_user_message(client, "conv_x", {"turnId": "t1"}, item)

    assert client.posts == []


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "client_id,expected",
    [
        ("omnigent-input:" + "a" * 32, "a" * 32),
        ("a" * 32, None),
        ("omnigent-input:invalid", None),
        (None, None),
    ],
)
async def test_user_message_preserves_only_structured_input_identity(client_id, expected):
    client = _RecordingClient()
    text = "Peer message from conversation source; message_id=" + "a" * 32
    item = {
        "type": "userMessage",
        "clientId": client_id,
        "content": [{"type": "text", "text": text}],
    }
    await fwd._post_user_message(client, "conv_x", {"turnId": "t1"}, item)
    [(_, body)] = client.posts
    assert body["data"].get("input_stable_id") == expected
    assert "communication" not in body["data"]["item_data"]
    assert body["data"]["item_data"]["content"] == [{"type": "input_text", "text": text}]
