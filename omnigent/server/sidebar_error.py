# Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
"""Conclusive cases of the sidebar's single-item transcript classification."""

import re
from typing import Literal

from omnigent.entities.conversation import ConversationItem, ErrorData, MessageData

SidebarError = Literal["clear", "error", "unknown"]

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
