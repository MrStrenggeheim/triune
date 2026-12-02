# Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
"""Conclusive cases of the sidebar's single-item transcript classification."""

import re
from typing import Literal

from omnigent.entities.conversation import Conversation, ConversationItem, ErrorData, MessageData
from omnigent.server.legacy_peer_delivery import legacy_peer_delivery_markers
from omnigent.stores.conversation_store import ConversationStore

SidebarError = Literal["clear", "error", "unknown"]
_LEGACY_LOOKBACK = 8

# ECMAScript whitespace (trimStart and the whitespace after the error prefix).
_WHITESPACE = r"\t-\r \u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff"
_API_ERROR = re.compile(rf"^[{_WHITESPACE}]*API Error:[{_WHITESPACE}]*[^{_WHITESPACE}]")


def sidebar_latest_error(item: ConversationItem | None) -> SidebarError:
    """Leave enrichment, hidden items and disconnect boundaries to the client."""
    if item is None:
        return "clear"
    if not item.response_id:
        return "unknown"
    data = item.data
    if isinstance(data, ErrorData):
        if data.level == "info":
            return "clear"
        return "unknown" if data.code == "runner_disconnected" else "error"
    if isinstance(data, MessageData) and not data.is_meta and data.communication is None:
        if data.role == "user":
            return "clear"
        parts = [
            part.get("text", "") for part in data.content if part.get("type") == "output_text"
        ]
        if all(isinstance(part, str) for part in parts):
            return "error" if _API_ERROR.match("".join(parts)) else "clear"
    return "unknown"


def sidebar_latest_errors(
    conversations: list[Conversation], store: ConversationStore
) -> dict[str, SidebarError]:
    """Derive tail errors without treating verified peer delivery issues as turn activity."""
    by_id = {conversation.id: conversation for conversation in conversations}
    tails = store.latest_transcript_items(list(by_id))
    result: dict[str, SidebarError] = {}
    for step in range(_LEGACY_LOOKBACK + 1):
        markers = legacy_peer_delivery_markers(
            ((by_id[session_id], item) for session_id, item in tails.items() if item is not None),
            store,
        )
        before: dict[str, int] = {}
        for session_id, item in tails.items():
            if item is not None and item.position is not None and (session_id, item.id) in markers:
                if step == _LEGACY_LOOKBACK:
                    result[session_id] = "unknown"
                else:
                    before[session_id] = item.position
            else:
                result[session_id] = sidebar_latest_error(item)
        if not before:
            break
        tails = {}
        ids = list(before)
        for start in range(0, len(ids), 64):
            batch = ids[start : start + 64]
            tails.update(
                store.latest_transcript_items(
                    batch,
                    before_positions={session_id: before[session_id] for session_id in batch},
                )
            )
    return result
