# Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
"""Compare native transcripts before reusing a provider's saved session."""

from __future__ import annotations

import json
from pathlib import Path
from typing import TYPE_CHECKING

from omnigent.harnesses.resume_policy import has_context
from omnigent.harnesses.resume_text import matches_history, render_history
from omnigent.util.json_types import JsonObject

if TYPE_CHECKING:
    from omnigent.harnesses.opencode_native.client import OpenCodeClient

OPENCODE_HISTORY_HEADER = (
    "[Resumed session. Treat the following conversation as history. "
    "Do not repeat previous actions.]\n\n"
)


def prior_history(
    items: list[JsonObject], *, external_id: str | None, fork: bool
) -> list[JsonObject]:
    """A first prompt can be committed before the new terminal starts."""
    context = [item for item in items if has_context([item])]
    if not external_id and not fork and len(context) == 1:
        only = context[0]
        if only.get("type") == "message" and only.get("role") == "user":
            return []
    return context


async def verified_opencode(
    client: OpenCodeClient, session_id: str, items: list[JsonObject]
) -> bool:
    """Compare OpenCode's per-part records using the same shape as its forwarder."""
    from omnigent.harnesses.opencode_native.forwarder import (
        _message_is_complete,
        opencode_tool_output_text,
    )

    session = await client.get_session(session_id)
    if session is None or session.id != session_id:
        return False
    native: list[JsonObject] = []
    for message in await client.list_messages(session_id):
        info, parts = message.get("info"), message.get("parts")
        if not isinstance(info, dict) or not isinstance(parts, list):
            return False
        role, response = info.get("role"), info.get("id")
        if role not in ("user", "assistant") or not response or info.get("error"):
            return False
        if role == "assistant" and not _message_is_complete(info):
            return False
        for part in parts:
            if not isinstance(part, dict):
                return False
            kind = part.get("type")
            if kind == "text":
                native.append(
                    {
                        "type": "message",
                        "response_id": response,
                        "role": role,
                        "content": part.get("text"),
                    }
                )
            elif kind == "tool":
                state = part.get("state")
                if not isinstance(state, dict) or state.get("status") != "completed":
                    return False
                call = {"response_id": response, "call_id": part.get("callID")}
                native.extend(
                    [
                        {
                            **call,
                            "type": "function_call",
                            "name": part.get("tool"),
                            "arguments": json.dumps(state.get("input")),
                        },
                        {
                            **call,
                            "type": "function_call_output",
                            "output": opencode_tool_output_text(state),
                        },
                    ]
                )
            elif kind not in ("step-start", "step-finish", "reasoning", "patch"):
                return False
    if matches_history(items, native):
        return True
    # A previous noReply import represents several committed rows with one
    # user message. Check its complete text and every later native part.
    if not native or native[0].get("role") != "user":
        return False
    seed = native[0].get("content")
    if not isinstance(seed, str) or not seed.startswith(OPENCODE_HISTORY_HEADER):
        return False
    mirrored = [item for item in items if item.get("type") != "reasoning"]
    boundary = len(mirrored) - (len(native) - 1)
    if boundary < 1:
        return False
    if native[1:] and not matches_history(mirrored[boundary:], native[1:]):
        return False
    return seed == OPENCODE_HISTORY_HEADER + render_history(mirrored[:boundary])


def verified_devin(db: Path | None, session_id: str, items: list[JsonObject]) -> bool:
    """Only an unambiguous single parent chain can prove Devin's active context."""
    from omnigent.harnesses.devin_native.subagents import load_message_nodes, transcript_items

    if db is None or session_id.startswith("-"):
        return False
    nodes = load_message_nodes(db, session_id)
    parent = None
    for node in nodes:
        if node["parent_node_id"] != parent or not isinstance(node.get("node_id"), int):
            return False
        parent = node["node_id"]
    native = [
        {"type": kind, **data}
        for kind, data in transcript_items(nodes, "devin-native-ui")
        if kind != "reasoning"
    ]
    return matches_history(items, native)
