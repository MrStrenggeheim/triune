# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
# Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
"""Scope and identity checks for historical peer receipts."""

import os
from dataclasses import replace
from unittest.mock import AsyncMock, Mock
from uuid import NAMESPACE_URL, uuid5

import pytest

from omnigent.entities.communication import MessageCommunication
from omnigent.entities.conversation import (
    Conversation,
    ConversationItem,
    ErrorData,
    MessageData,
    StartupInputOptions,
    StartupInputReceipt,
    parse_item_data,
)
from omnigent.server.legacy_peer_delivery import (
    legacy_peer_delivery_markers,
    project_legacy_peer_delivery,
)
from omnigent.server.session_recovery import SessionRecovery
from omnigent.server.sidebar_error import sidebar_latest_errors
from omnigent.stores.conversation_store import (
    PENDING_INPUT_RESPONSE_ID,
    RETAINED_PEER_FAILURE_RESPONSE_ID,
    RETAINED_STARTUP_RESPONSE_ID,
    ConversationStore,
)

_CHILD = "a" * 32
_PARENT = "b" * 32
_RECEIPT = "c" * 32


@pytest.fixture
def history():
    child = Conversation(
        id=_CHILD,
        created_at=1,
        updated_at=1,
        root_conversation_id=_PARENT,
        parent_conversation_id=_PARENT,
        kind="sub_agent",
        labels={"omnigent.wrapper": "codex-native-ui-subagent"},
    )
    error = ConversationItem(
        id=uuid5(NAMESPACE_URL, f"startup-failure:{_CHILD}:{_RECEIPT}").hex,
        response_id=f"startup_{_RECEIPT}",
        type="error",
        status="completed",
        position=3,
        created_at=3,
        data=ErrorData(
            source="execution", code="startup_input_failed", message="Peer input refused"
        ),
    )
    receipt = ConversationItem(
        id=_RECEIPT,
        response_id=PENDING_INPUT_RESPONSE_ID,
        type="message",
        status="failed",
        position=1,
        created_at=1,
        data=MessageData(
            role="user",
            content=[],
            communication=MessageCommunication(
                kind="peer",
                message_id=_RECEIPT,
                source_conversation_id=_PARENT,
                destination_conversation_id=_CHILD,
            ),
        ),
    )
    return child, error, receipt


@pytest.mark.parametrize(
    "response_id, stopped_state, verified",
    [
        (PENDING_INPUT_RESPONSE_ID, None, True),
        (RETAINED_PEER_FAILURE_RESPONSE_ID, None, True),
        (RETAINED_STARTUP_RESPONSE_ID, "cancelled_before_sending", True),
        (RETAINED_STARTUP_RESPONSE_ID, "delivery_unknown", False),
        (RETAINED_STARTUP_RESPONSE_ID, None, False),
        ("codex_confirmed_turn", None, False),
    ],
)
def test_legacy_peer_receipt_states(history, response_id, stopped_state, verified):
    child, error, receipt = history
    store = Mock(spec=ConversationStore)
    if stopped_state is not None:
        receipt.data.startup_options = StartupInputOptions(
            receipt=StartupInputReceipt(state=stopped_state, reason="stop", cancelled_at=4)
        )
    receipt.response_id = response_id
    store.legacy_peer_failure_receipts.return_value = {(_CHILD, _RECEIPT): receipt}
    markers = legacy_peer_delivery_markers([(child, error)], store)
    assert markers == ({(_CHILD, error.id): _RECEIPT} if verified else {})
    assert error.peer_delivery_issue is None


@pytest.mark.parametrize(
    "case",
    [
        "root",
        "claude_child",
        "fork_copy",
        "nonhex",
        "wrong_error_id",
        "wrong_code",
        "wrong_error_source",
        "missing_position",
    ],
)
def test_invalid_legacy_error_candidate_needs_no_lookup(history, case):
    child, error, _ = history
    if case == "root":
        child = replace(child, parent_conversation_id=None)
    elif case == "claude_child":
        child = replace(child, labels={"omnigent.wrapper": "claude-code-native-ui-subagent"})
    elif case == "fork_copy":
        child = replace(child, id="f" * 32)
    elif case == "nonhex":
        error.response_id = "startup_" + "X" * 32
    elif case == "wrong_error_id":
        error.id = "f" * 32
    elif case == "wrong_code":
        error.data.code = "runner_disconnected"
    elif case == "wrong_error_source":
        error.data.source = "llm"
    else:
        error.position = None
    store = Mock(spec=ConversationStore)
    assert legacy_peer_delivery_markers([(child, error)], store) == {}
    store.legacy_peer_failure_receipts.assert_not_called()


@pytest.mark.parametrize(
    "case", ["missing", "later", "unknown", "wrong_id", "wrong_destination", "system", "assistant"]
)
def test_unproven_peer_receipt_keeps_turn_error(history, case):
    child, error, receipt = history
    store = Mock(spec=ConversationStore)
    if case == "later":
        receipt.position = error.position
    elif case == "unknown":
        receipt.status = "incomplete"
    elif case == "wrong_id":
        receipt.data.communication.message_id = "f" * 32
    elif case == "wrong_destination":
        receipt.data.communication.destination_conversation_id = _PARENT
    elif case == "system":
        receipt.data.communication.kind = "system"
    elif case == "assistant":
        receipt.data = MessageData(role="assistant", agent="codex", content=[])
    store.legacy_peer_failure_receipts.return_value = (
        {} if case == "missing" else {(_CHILD, _RECEIPT): receipt}
    )
    store.latest_transcript_items.return_value = {_CHILD: error}
    assert sidebar_latest_errors([child], store) == {_CHILD: "error"}
    store.latest_transcript_items.assert_called_once_with([_CHILD])


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-d7e6f69fb53199"
)
async def test_producer_cannot_claim_peer_delivery_projection(history):
    child, error, receipt = history
    flat = error.to_api_dict()
    parsed = parse_item_data("error", {**flat, "peer_delivery_issue": _RECEIPT})
    assert "peer_delivery_issue" not in parsed.model_dump()

    store = Mock(spec=ConversationStore)
    store.get_item.return_value = None
    recovery = SessionRecovery(store, _CHILD, AsyncMock(), enabled=False)
    event = await recovery.prepare(
        {
            "type": "response.output_item.done",
            "item": {
                **flat,
                "peer_delivery_issue": _RECEIPT,
                "data": {"peer_delivery_issue": _RECEIPT},
            },
        }
    )
    assert event is not None
    assert "peer_delivery_issue" not in event["item"]
    assert "peer_delivery_issue" not in event["item"]["data"]

    async def project(items):
        return await project_legacy_peer_delivery(child, items, store)

    store.get_item.return_value = error
    store.legacy_peer_failure_receipts.return_value = {(_CHILD, _RECEIPT): receipt}
    recovery = SessionRecovery(store, _CHILD, AsyncMock(), enabled=False, project=project)
    live = await recovery.prepare(
        {
            "type": "response.output_item.updated",
            "item": {**flat, "data": {"peer_delivery_issue": "forged"}},
        }
    )
    assert live is not None
    assert live["item"] == {**flat, "data": {"peer_delivery_issue": _RECEIPT}}
    assert error.to_api_dict() == flat


def test_sidebar_looks_behind_verified_delivery_issue(history):
    child, error, receipt = history
    store = Mock(spec=ConversationStore)
    assistant = ConversationItem(
        id="d" * 32,
        response_id="codex_earlier_turn",
        type="message",
        status="completed",
        position=2,
        created_at=2,
        data=MessageData(
            role="assistant", agent="codex", content=[{"type": "output_text", "text": "Done"}]
        ),
    )
    store.latest_transcript_items.side_effect = [{_CHILD: error}, {_CHILD: assistant}]
    store.legacy_peer_failure_receipts.return_value = {(_CHILD, _RECEIPT): receipt}

    assert sidebar_latest_errors([child], store) == {_CHILD: "clear"}
    store.latest_transcript_items.assert_called_with([_CHILD], before_positions={_CHILD: 3})
    store.legacy_peer_failure_receipts.assert_called_once_with([(_CHILD, _RECEIPT)])
