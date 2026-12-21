# Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
"""Bound synthesized native history without changing the saved transcript."""

from __future__ import annotations

import json
import re
from collections.abc import Callable

from tiktoken.registry import ENCODINGS

from omnigent.util.json_types import JsonObject

_DEFAULT_WINDOW = 128_000
_DENSE = re.compile(r"\S{32,}")
_TOOL_FIELDS = {"function_call": "arguments", "function_call_output": "output"}


class ReplayBudgetExceeded(ValueError):
    """Rebuilding this history would require dropping protected conversation content."""


def _limit(context_window: int | None) -> int:
    # Leave room for startup instructions, schemas, the next input and a reply.
    window = context_window if context_window and context_window > 0 else _DEFAULT_WINDOW
    return window * 3 // 4


def _estimate(text: str) -> int:
    # Count opaque runs at one token per UTF-8 byte, including split file transfers.
    # Only use a vocabulary already in memory. get_encoding can download data.
    encoding = ENCODINGS.get("o200k_base") or ENCODINGS.get("cl100k_base")
    ordinary = _DENSE.sub(" ", text)
    size = len(text.encode())
    if encoding is not None:
        return size - len(ordinary.encode()) + len(encoding.encode_ordinary(ordinary))
    # Three ASCII characters per token for ordinary prose. Charge non-ASCII
    # bytes individually when no local vocabulary is loaded.
    ascii_chars = len(ordinary.encode("ascii", "ignore"))
    return size - ascii_chars + (ascii_chars + 2) // 3


def _check_fit(cost: int, limit: int) -> None:
    if cost > limit:
        raise ReplayBudgetExceeded(
            f"Cannot restore this conversation within the history budget "
            f"({cost:,} estimated tokens, {limit:,} allowed). "
            "The original transcript is intact. Choose a larger context or a shorter history."
        )


def budget_text(text: str, *, context_window: int | None = None) -> str:
    """Validate a text-only history import without truncating prior messages."""
    _check_fit(_estimate(text), _limit(context_window))
    return text


def latest_snapshot(items: list[JsonObject]) -> tuple[int, list[JsonObject]]:
    """Locate the replacement history used by native adapters, ignoring status markers."""
    for index in reversed(range(len(items))):
        item = items[index]
        snapshot = item.get("compacted_messages")
        if item.get("type") == "compaction" and isinstance(snapshot, list) and snapshot:
            if not all(isinstance(entry, dict) for entry in snapshot):
                raise ValueError("Invalid compaction snapshot in conversation history.")
            return index, snapshot
    return -1, []


def crossing_calls(
    items: list[JsonObject], boundary: int, snapshot: list[JsonObject]
) -> list[int]:
    """Find pre-compaction calls needed to pair results after the snapshot."""
    pending = {
        item["call_id"]
        for item in items[boundary + 1 :]
        if item.get("type") == "function_call_output" and isinstance(item.get("call_id"), str)
    }
    pending.difference_update(
        item["call_id"]
        for item in snapshot
        if item.get("type") == "function_call" and isinstance(item.get("call_id"), str)
    )
    return [
        i
        for i in range(boundary)
        if items[i].get("type") == "function_call" and items[i].get("call_id") in pending
    ]


def _content_cost(value: object) -> int:
    if isinstance(value, str):
        return _estimate(value)
    if isinstance(value, list):
        return sum(_content_cost(block) for block in value)
    if isinstance(value, dict) and value.get("type") in (
        "input_image",
        "image",
        "input_file",
        "document",
    ):
        # Structured attachments reach the provider as media, never as the
        # base64 text of the transport. Reserve a per-block allowance instead.
        if value.get("image_url") or value.get("file_data") or value.get("file_id"):
            return 2048
        source = value.get("source")
        if isinstance(source, dict) and source.get("type") == "base64":
            return 2048
    return _estimate(json.dumps(value, ensure_ascii=False))


def _cost(
    item: JsonObject,
    *,
    in_snapshot: bool = False,
    output_transform: Callable[[str], object] | None = None,
) -> int:
    # Count only model-facing fields. Resource events and server metadata are
    # never sent, and a snapshot's replacement messages are charged separately.
    kind = item.get("type")
    fields: tuple[str, ...]
    if kind == "message":
        fields = ("content",)
    elif kind == "compaction":
        fields = ("summary",)
    elif kind == "function_call":
        fields = ("namespace", "name", "call_id", "arguments")
    elif kind == "function_call_output":
        fields = ("call_id", "output")
    elif in_snapshot or (kind == "reasoning" and "encrypted_content" in item):
        # Codex passes native records (e.g. encrypted compaction state) through.
        return _estimate(json.dumps(item, ensure_ascii=False))
    else:
        return 0
    cost = 16
    for field in fields:
        value = item.get(field, "")
        if field == "output" and output_transform and isinstance(value, str):
            value = output_transform(value)
        cost += _content_cost(value)
    return cost


def budget_history(
    items: list[JsonObject],
    *,
    context_window: int | None = None,
    protected_tail: int = 0,
    output_transform: Callable[[str], object] | None = None,
) -> list[JsonObject]:
    """Fit replay by replacing the fewest large tool bodies, oldest first on ties.

    Keep the raw item shape and all IDs, including calls that finish after a
    compaction. Only the replay copy changes. Never shorten messages or summaries.
    Use protected_tail for live input appended to an existing provider transcript.
    output_transform estimates rehydrated tool blocks without changing their storage format.
    """
    limit = _limit(context_window)
    boundary, snapshot = latest_snapshot(items)
    records = items + snapshot
    active = list(range(boundary + 1, len(items)))
    if snapshot:
        earlier = crossing_calls(items, boundary, snapshot)
        active = [*earlier, boundary, *range(len(items), len(records)), *active]

    costs = [
        (i, _cost(records[i], in_snapshot=i >= len(items), output_transform=output_transform))
        for i in active
    ]
    total = sum(cost for _, cost in costs)
    if total <= limit:
        return items

    candidates: list[tuple[int, int, JsonObject]] = []
    for index, cost in costs:
        if len(items) - protected_tail <= index < len(items):
            continue
        item = records[index]
        field = _TOOL_FIELDS.get(str(item.get("type")))
        if field is None or cost < 32:
            continue
        reference = item.get("id") or item.get("call_id") or f"record {index}"
        marker = f"{field} omitted for context budget (transcript item {reference})"
        body = json.dumps({"omitted": marker}) if field == "arguments" else f"[{marker}]"
        replacement = {**item, field: body}
        saving = cost - _cost(replacement)
        if saving > 0:
            candidates.append((saving, index, replacement))
    for saving, index, replacement in sorted(candidates, key=lambda row: row[0], reverse=True):
        records[index] = replacement
        total -= saving
        if total <= limit:
            break
    _check_fit(total, limit)
    if snapshot:
        records[boundary] = {**records[boundary], "compacted_messages": records[len(items) :]}
    return records[: len(items)]


def budget_messages(
    messages: list[JsonObject], *, context_window: int | None = None
) -> list[JsonObject]:
    """Budget SDK history while preserving each original role and metadata."""
    items: list[JsonObject] = []
    for msg in messages:
        content = msg.get("content")
        metadata = msg.get("metadata")
        call_id = metadata.get("call_id") if isinstance(metadata, dict) else None
        if msg.get("role") == "tool_call":
            tool = content.get("tool") if isinstance(content, dict) else None
            args = content.get("args") if isinstance(content, dict) else content
            items.append(
                {"type": "function_call", "name": tool, "arguments": args, "call_id": call_id}
            )
        elif msg.get("role") == "tool_result" and isinstance(content, str):
            items.append({"type": "function_call_output", "call_id": call_id, "output": content})
        else:
            items.append({"type": "message", "content": content})
    replay = budget_history(items, context_window=context_window)
    if replay is items:
        return messages
    result = messages.copy()
    for index, item in enumerate(replay):
        if item is items[index]:
            continue
        msg = messages[index]
        content = msg.get("content")
        replacement: object
        if item["type"] == "function_call" and isinstance(content, dict):
            replacement = {**content, "args": json.loads(str(item["arguments"]))}
        else:
            replacement = item.get("output", item.get("arguments"))
        result[index] = {**msg, "content": replacement}
    return result
