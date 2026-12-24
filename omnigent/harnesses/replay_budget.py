# Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
"""Bound synthesized native history without changing the saved transcript."""

from __future__ import annotations

import json
import re
from collections.abc import Callable

from tiktoken.registry import ENCODINGS

from omnigent.entities.compaction import replaces_history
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
        if (
            item.get("type") == "compaction"
            and isinstance(snapshot, list)
            and snapshot
            and replaces_history(item)
        ):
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
    if "encrypted_content" in item or (in_snapshot and kind == "compaction"):
        return _estimate(json.dumps(item, ensure_ascii=False))
    if kind == "message":
        fields = ("content",)
    elif kind == "compaction":
        if not item.get("summary") and not item.get("compacted_messages"):
            return 0
        fields = ("summary",)
    elif kind == "function_call":
        fields = ("namespace", "name", "call_id", "arguments")
    elif kind == "function_call_output":
        fields = ("call_id", "output")
    elif in_snapshot:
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


def _reference(item: JsonObject) -> str:
    for key in ("item_id", "id", "call_id"):
        value = item.get(key)
        if isinstance(value, str) and re.fullmatch(r"[a-zA-Z0-9._:-]{1,128}", value):
            if key == "call_id":
                return f" (call {value})"
            return f" (transcript around_item_id={value})"
    return ""


def _protected(item: JsonObject) -> bool:
    return (
        item.get("role") in ("system", "developer")
        or item.get("response_id") == "branch_reference_boundary"
    )


def _message(role: str, text: str) -> JsonObject:
    block = "output_text" if role == "assistant" else "input_text"
    return {"type": "message", "role": role, "content": [{"type": block, "text": text}]}


def _message_body(item: JsonObject) -> str:
    content = item.get("content")
    if isinstance(content, list):
        return "".join(
            block["text"]
            for block in content
            if isinstance(block, dict) and isinstance(block.get("text"), str)
        )
    return content if isinstance(content, str) else ""


def _excerpt(item: JsonObject, allowance: int, source: JsonObject) -> JsonObject | None:
    role = item.get("role")
    if role not in ("user", "assistant") or "encrypted_content" in item:
        return None
    content = item.get("content")
    text = _message_body(item)
    marker = f"[Content omitted for context budget{_reference(source)}]"
    length = min(len(text), 1024, max(0, allowance))
    while True:
        half = length // 2
        body = f"{text[:half]}\n{marker}\n{text[-half:]}" if half else marker
        replacement = dict(item)
        replacement["content"] = (
            body if isinstance(content, str) else _message(str(role), body)["content"]
        )
        if _cost(replacement) <= allowance:
            return replacement
        if not half:
            return None
        length //= 2


def _reduce(
    rows: list[JsonObject],
    costs: list[int],
    limit: int,
    protected_tail: int,
    *,
    snapshot: JsonObject | None = None,
    split: int = 0,
) -> list[JsonObject]:
    """Drop complete call groups, then oldest turns, with one shared omission notice."""
    total = sum(costs)
    protected = {
        i for i, row in enumerate(rows) if i >= len(rows) - protected_tail or _protected(row)
    }
    groups: dict[str, list[int]] = {}
    for i, row in enumerate(rows):
        if row.get("type") in _TOOL_FIELDS:
            groups.setdefault(str(row.get("call_id")), []).append(i)
    omitted: set[int] = set()
    notice: JsonObject | None = None
    notice_cost = 0

    def omit(indices: list[int]) -> bool:
        nonlocal total, notice, notice_cost
        for i in indices:
            if i in protected or i in omitted:
                continue
            omitted.add(i)
            total -= costs[i]
            if notice is None:
                source = snapshot if snapshot and i < split else rows[i]
                text = f"[History omitted for context budget{_reference(source)}]"
                notice = _message("assistant", text)
                notice_cost = _cost(notice)
        return total + notice_cost <= limit

    # Opaque records cannot be excerpted or detached from their native format.
    for i, row in enumerate(rows):
        if total + notice_cost <= limit:
            break
        if row.get("type") not in _TOOL_FIELDS and (
            "encrypted_content" in row or (i < split and row.get("type") != "message")
        ):
            omit([i])
    for group in groups.values():
        if total + notice_cost <= limit:
            break
        if protected.intersection(group):
            protected.update(group)
        elif omit(group):
            break
    if total + notice_cost > limit:
        turns: list[list[int]] = []
        for i, row in enumerate(rows):
            if i in protected or i in omitted or not costs[i]:
                continue
            if not turns or row.get("role") == "user":
                turns.append([])
            turns[-1].append(i)
        for turn in turns[:-1]:
            if omit(turn):
                break
        if turns and total + notice_cost > limit:
            # Keep both ends of a large final exchange when possible.
            last = turns[-1]
            if len(last) > 2:
                # Prefer the request and its final answer over intermediate updates.
                for i in last[1:-1]:
                    if omit([i]):
                        break
                last = [last[0], last[-1]]
            available = limit - total - notice_cost + sum(costs[i] for i in last)
            for position, i in enumerate(last):
                if total + notice_cost <= limit:
                    break
                allowance = available // (len(last) - position)
                if costs[i] > allowance:
                    source = snapshot if snapshot and i < split else rows[i]
                    replacement = _excerpt(rows[i], allowance, source)
                    if replacement is None:
                        previous = notice_cost
                        omit([i])
                        available -= notice_cost - previous
                        continue
                    rows[i] = replacement
                    total -= costs[i] - _cost(replacement)
                available -= _cost(rows[i])
    _check_fit(total + notice_cost, limit)
    baseline: list[JsonObject] = []
    result: list[JsonObject] = []
    for i, row in enumerate(rows):
        destination = baseline if i < split else result
        if i not in omitted:
            destination.append(row)
        elif notice is not None:
            destination.append(notice)
            notice = None
    if snapshot and baseline:
        result.insert(0, {**snapshot, "compacted_messages": baseline})
    return result


def budget_history(
    items: list[JsonObject],
    *,
    context_window: int | None = None,
    protected_tail: int = 0,
    output_transform: Callable[[str], object] | None = None,
) -> list[JsonObject]:
    """Fit a replay copy, reducing large tool bodies before whole groups and turns.
    Use protected_tail for live input appended to an existing provider transcript.
    output_transform estimates rehydrated tool blocks without changing their storage format.
    """
    limit = _limit(context_window)
    boundary, snapshot = latest_snapshot(items)
    records = items + snapshot
    active = list(range(boundary + 1, len(items)))
    earlier: list[int] = []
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
        if (index if index < len(items) else boundary) >= len(items) - protected_tail:
            continue
        item = records[index]
        field = _TOOL_FIELDS.get(str(item.get("type")))
        if field is None or cost < 32 or "encrypted_content" in item:
            continue
        source = items[boundary] if index >= len(items) else item
        marker = f"{field} omitted for context budget{_reference(source)}"
        body = json.dumps({"omitted": marker}) if field == "arguments" else f"[{marker}]"
        replacement = {**item, field: body}
        saving = cost - _cost(replacement, output_transform=output_transform)
        if saving > 0:
            candidates.append((saving, index, replacement))
    for saving, index, replacement in sorted(candidates, key=lambda row: row[0], reverse=True):
        records[index] = replacement
        total -= saving
        if total <= limit:
            break
    if snapshot and records[len(items) :] != snapshot:
        records[boundary] = {**records[boundary], "compacted_messages": records[len(items) :]}
    if total <= limit:
        return records[: len(items)]

    if not snapshot:
        remaining = [_cost(row, output_transform=output_transform) for row in records]
        return _reduce(records, remaining, limit, protected_tail)

    if boundary >= len(items) - protected_tail:
        _check_fit(total, limit)
    # Budget snapshot and suffix together so late results stay paired. Rebuild only
    # the active snapshot, without reintroducing records it superseded.
    envelope = records[boundary]
    baseline = records[len(items) :] + [records[i] for i in earlier]
    rows = baseline + records[boundary + 1 : len(items)]
    if _cost(envelope) > limit // 4 and envelope.get("summary"):
        marker = f"[Summary omitted for context budget{_reference(envelope)}]"
        envelope = {**envelope, "summary": marker}
    remaining = [
        _cost(row, in_snapshot=i < len(baseline), output_transform=output_transform)
        for i, row in enumerate(rows)
    ]
    return _reduce(
        rows,
        remaining,
        limit - _cost(envelope),
        protected_tail,
        snapshot=envelope,
        split=len(baseline),
    )


def budget_dialogue(
    rows: list[JsonObject], *, context_window: int | None, prefix: str, suffix: str
) -> str:
    """Reduce only the labeled, historical messages inside a text import."""

    def render(messages: list[JsonObject]) -> str:
        return (
            prefix
            + "\n\n".join(
                f"{row['label']}: {_message_body(row)}" if "label" in row else _message_body(row)
                for row in messages
            )
            + suffix
        )

    text = render(rows)
    if _estimate(text) <= _limit(context_window):
        return text
    limit = _limit(context_window) - _estimate(prefix) - _estimate(suffix)
    costs = [_cost(row) + _estimate(str(row["label"])) for row in rows]
    reduced = _reduce(rows.copy(), costs, limit, 0)
    return budget_text(render(reduced), context_window=context_window)


def budget_messages(
    messages: list[JsonObject], *, context_window: int | None = None
) -> list[JsonObject]:
    """Budget SDK history while preserving each original role and metadata."""
    items: list[JsonObject] = []
    for index, msg in enumerate(messages):
        content = msg.get("content")
        metadata = msg.get("metadata")
        call_id = metadata.get("call_id") if isinstance(metadata, dict) else None
        if msg.get("role") == "tool_call":
            tool = content.get("tool") if isinstance(content, dict) else None
            args = content.get("args") if isinstance(content, dict) else content
            items.append(
                {"type": "function_call", "name": tool, "arguments": args, "call_id": call_id}
            )
        elif msg.get("role") == "tool_result":
            items.append({"type": "function_call_output", "call_id": call_id, "output": content})
        else:
            items.append({"type": "message", "role": msg.get("role"), "content": content})
        source = metadata if isinstance(metadata, dict) else {}
        items[-1].update(
            _source=index,
            id=msg.get("id") or msg.get("item_id") or source.get("item_id"),
            response_id=msg.get("response_id") or source.get("response_id"),
        )
    replay = budget_history(items, context_window=context_window)
    if replay is items:
        return messages
    result: list[JsonObject] = []
    for item in replay:
        index = item.get("_source")
        if not isinstance(index, int):
            result.append({"role": "assistant", "content": _message_body(item)})
            continue
        if item is items[index]:
            result.append(messages[index])
            continue
        msg = messages[index]
        content = msg.get("content")
        replacement: object
        if item["type"] == "function_call" and isinstance(content, dict):
            replacement = {**content, "args": json.loads(str(item["arguments"]))}
        elif item["type"] == "message":
            replacement = _message_body(item)
        else:
            replacement = item.get("output", item.get("arguments"))
        result.append({**msg, "content": replacement})
    return result
