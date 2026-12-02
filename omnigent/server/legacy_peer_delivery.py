# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
# Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
"""Read-time classification of historical startup errors with exact peer evidence."""

import asyncio
import re
from collections.abc import Iterable
from uuid import NAMESPACE_URL, uuid5

from omnigent.entities.conversation import Conversation, ConversationItem, ErrorData, MessageData
from omnigent.native.child_controls import native_child_provider
from omnigent.stores.conversation_store import (
    PENDING_INPUT_RESPONSE_ID,
    RETAINED_PEER_FAILURE_RESPONSE_ID,
    RETAINED_STARTUP_RESPONSE_ID,
    ConversationStore,
)

_STARTUP_RESPONSE = re.compile(r"startup_([0-9a-f]{32})")


def legacy_peer_candidate_id(session_id: str, item: ConversationItem) -> str | None:
    if (
        item.type != "error"
        or not isinstance(item.data, ErrorData)
        or item.data.source != "execution"
        or item.data.code != "startup_input_failed"
        or item.position is None
    ):
        return None
    match = _STARTUP_RESPONSE.fullmatch(item.response_id)
    if match is None:
        return None
    receipt_id = match[1]
    return (
        receipt_id
        if item.id == uuid5(NAMESPACE_URL, f"startup-failure:{session_id}:{receipt_id}").hex
        else None
    )


def _candidates(
    items: Iterable[tuple[Conversation, ConversationItem]],
) -> dict[tuple[str, str], ConversationItem]:
    candidates = {}
    for conversation, item in items:
        if (
            conversation.parent_conversation_id
            and conversation.parent_conversation_id != conversation.id
            and native_child_provider(conversation.kind, conversation.labels) == "codex"
            and (receipt_id := legacy_peer_candidate_id(conversation.id, item)) is not None
        ):
            candidates[(conversation.id, receipt_id)] = item
    return candidates


def _is_earlier_failed_peer(
    key: tuple[str, str], receipt: ConversationItem, error: ConversationItem
) -> bool:
    child_id, receipt_id = key
    data = receipt.data
    if (
        receipt.id != receipt_id
        or receipt.type != "message"
        or receipt.status != "failed"
        or receipt.position is None
        or error.position is None
        or receipt.position >= error.position
        or not isinstance(data, MessageData)
        or data.role != "user"
        or data.is_meta
        or (origin := data.communication) is None
        or origin.kind != "peer"
        or not origin.source_conversation_id
        or origin.source_conversation_id == child_id
        or origin.message_id != receipt_id
        or origin.destination_conversation_id != child_id
    ):
        return False
    if receipt.response_id == RETAINED_STARTUP_RESPONSE_ID:
        options = data.startup_options
        return (
            options is not None
            and options.receipt is not None
            and options.receipt.state == "cancelled_before_sending"
        )
    return receipt.response_id in (PENDING_INPUT_RESPONSE_ID, RETAINED_PEER_FAILURE_RESPONSE_ID)


def _verified_markers(
    candidates: dict[tuple[str, str], ConversationItem], store: ConversationStore
) -> dict[tuple[str, str], str]:
    if not candidates:
        return {}
    try:
        receipts = store.legacy_peer_failure_receipts(list(candidates))
    except NotImplementedError:
        return {}
    return {
        (key[0], error.id): key[1]
        for key, error in candidates.items()
        if (receipt := receipts.get(key)) is not None
        and _is_earlier_failed_peer(key, receipt, error)
    }


def legacy_peer_delivery_markers(
    items: Iterable[tuple[Conversation, ConversationItem]], store: ConversationStore
) -> dict[tuple[str, str], str]:
    """Return markers keyed by authorized conversation and error item ID."""
    return _verified_markers(_candidates(items), store)


async def project_legacy_peer_delivery(
    conversation: Conversation, items: list[ConversationItem], store: ConversationStore
) -> list[ConversationItem]:
    candidates = _candidates((conversation, item) for item in items)
    if not candidates:
        return items
    markers = await asyncio.to_thread(_verified_markers, candidates, store)
    return [
        item.with_peer_delivery_issue(receipt_id)
        if (receipt_id := markers.get((conversation.id, item.id))) is not None
        else item
        for item in items
    ]
