# Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
"""Compare native transcripts before reusing a provider's saved session."""

from __future__ import annotations

import asyncio
import json
import os
from collections.abc import Callable, Sequence
from pathlib import Path
from typing import TYPE_CHECKING

from omnigent.harnesses.replay_budget import (
    ReplayBudgetExceeded,
    _reference,
    budget_history,
    budget_text,
)
from omnigent.harnesses.resume_text import matches_history, render_history
from omnigent.harnesses.terminal_history import prior_history as prior_history
from omnigent.llms.context_window import get_model_context_window
from omnigent.util.json_types import JsonObject

if TYPE_CHECKING:
    from omnigent.harnesses.opencode_native.client import OpenCodeClient

OPENCODE_HISTORY_HEADER = (
    "[Resumed session. Treat the following conversation as history. "
    "Do not repeat previous actions.]\n\n"
)


def launch_arg_model(args: Sequence[str] | None) -> str | None:
    """Read an explicit terminal model when it takes precedence over the spec."""
    for index, arg in enumerate(args or ()):
        if arg.startswith("--model="):
            return arg.removeprefix("--model=")
        if arg in ("--model", "-m") and args and index + 1 < len(args):
            return args[index + 1]
    return None


def _target_window(model: str | None) -> int | None:
    if model or "AP_CONTEXT_WINDOW_OVERRIDE" in os.environ:
        return get_model_context_window(model or "")
    return None


def history_fits(items: list[JsonObject], model: str | None) -> bool:
    """A native recording must be rebuilt if reusing it would exceed the window."""
    window = _target_window(model)
    try:
        budget_history(items, context_window=window, protected_tail=len(items))
    except ReplayBudgetExceeded:
        return False
    return True


def render_import(
    items: list[JsonObject],
    *,
    model: str | None,
    user_label: str = "User",
    prefix: str = "",
    wrap: Callable[[str, str], str] | None = None,
) -> str:
    """Size the exact frame, returning just the body for bridges that wrap on delivery."""
    window = _target_window(model)
    suffix = ""
    if wrap:
        # Split only the bridge template, never a user-supplied string.
        prefix, suffix = wrap("\0", "").split("\0")
    try:
        framed = render_history(
            items, user_label=user_label, context_window=window, prefix=prefix, suffix=suffix
        )
        if not framed:
            return ""
        if wrap:
            body = framed.removeprefix(prefix).removesuffix(suffix)
            budget_text(wrap(body, ""), context_window=window)
            return body
        return budget_text(framed, context_window=window)
    except ReplayBudgetExceeded:
        # A tiny window may only fit the frame and a minimal omission marker.
        boundaries = [
            row for row in items if row.get("response_id") == "branch_reference_boundary"
        ]
        required = render_history(boundaries, user_label=user_label, context_window=window)
        if required:
            required += "\n\n"
        body = required + f"[History omitted{_reference(items[0])}]"
        try:
            framed = budget_text(wrap(body, "") if wrap else prefix + body, context_window=window)
        except ReplayBudgetExceeded:
            body = required + "[History omitted]"
            framed = budget_text(wrap(body, "") if wrap else prefix + body, context_window=window)
        return body if wrap else framed


async def verified_opencode(
    client: OpenCodeClient, session_id: str, items: list[JsonObject], *, model: str | None = None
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
        return await asyncio.to_thread(history_fits, native, model)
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
    if native[1:] and not await asyncio.to_thread(history_fits, native, model):
        return False
    expected = await asyncio.to_thread(
        render_import, mirrored[:boundary], model=model, prefix=OPENCODE_HISTORY_HEADER
    )
    return seed == expected


def verified_devin(
    db: Path | None, session_id: str, items: list[JsonObject], *, model: str | None = None
) -> bool:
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
    return matches_history(items, native) and history_fits(native, model)
