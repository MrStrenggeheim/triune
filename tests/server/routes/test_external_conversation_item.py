# Modified for Triune.
"""Tests for externally-forwarded conversation-item parsing."""

import os

import pytest

from triune.entities import ConversationItem, MessageData
from triune.server.routes.sessions import _parse_external_conversation_item
from triune.server.schemas import SessionEventInput


@pytest.mark.parametrize("role,agent", [("user", None), ("assistant", "codex")])
@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-b1ba307d4d6f2e"
)
def test_legacy_message_payload_omits_absent_input_alias(role: str, agent: str | None) -> None:
    legacy = {
        "communication": None,
        "phase": None,
        "resource_scope": None,
        "role": role,
        "content": [],
        "agent": agent,
        "stream_message_id": None,
    }
    message = MessageData.model_validate(legacy)
    assert message.model_dump() == {
        "resource_scope": None,
        "role": role,
        "content": [],
        "agent": agent,
        "stream_message_id": None,
    }
    item = ConversationItem(
        id="legacy",
        type="message",
        status="completed",
        response_id="turn",
        created_at=1,
        data=message,
    )
    assert "input_stable_id" not in item.to_api_dict()


def test_native_message_stream_id_survives_snapshot_serialization() -> None:
    """The completed item durably identifies the preview stream it replaces."""
    parsed = _parse_external_conversation_item(
        SessionEventInput(
            type="external_conversation_item",
            data={
                "item_type": "message",
                "item_data": {
                    "role": "assistant",
                    "agent": "codex",
                    "content": [{"type": "output_text", "text": "done"}],
                },
                "response_id": "turn_1",
                "message_id": "codex:thread_1:turn_1:agentMessage:item_1",
            },
        )
    )

    assert isinstance(parsed.data, MessageData)
    assert parsed.data.stream_message_id == "codex:thread_1:turn_1:agentMessage:item_1"
    persisted = ConversationItem(
        id="item_1",
        type=parsed.type,
        status="completed",
        response_id=parsed.response_id,
        created_at=1,
        data=parsed.data,
    )
    assert persisted.to_api_dict()["stream_message_id"] == (
        "codex:thread_1:turn_1:agentMessage:item_1"
    )
