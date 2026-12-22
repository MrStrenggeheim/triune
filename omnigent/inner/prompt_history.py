# Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
"""Bound the historical part of a headless prompt before sending it."""

import json
from collections.abc import Callable, Sequence

from omnigent.harnesses.replay_budget import (
    ReplayBudgetExceeded,
    budget_dialogue,
    budget_history,
    budget_text,
)
from omnigent.util.json_types import JsonObject

HEADER = "Conversation so far:"
FOLLOWUP = "Respond to the latest user message, using the conversation above as context."


def _row(message: JsonObject, content: object) -> JsonObject:
    metadata = message.get("metadata")
    meta = metadata if isinstance(metadata, dict) else {}
    return {
        "type": "message",
        "role": message.get("role", "user"),
        "id": message.get("item_id") or message.get("id") or meta.get("item_id"),
        "response_id": message.get("response_id") or meta.get("response_id"),
        "content": content,
    }


def _pending_start(messages: Sequence[JsonObject]) -> int:
    for index in reversed(range(len(messages))):
        if messages[index].get("role") == "user":
            return index
    return len(messages)


def render_history(
    messages: Sequence[JsonObject],
    lines: list[str],
    *,
    prior_only: bool = False,
    prefix: str = HEADER + "\n",
    suffix: str = "\n\n" + FOLLOWUP,
    argument: bool = False,
) -> str:
    """Keep the original single-spaced rendering whenever it fits."""
    text = prefix + "\n".join(lines) + suffix
    if not argument or len(text.encode()) < 128 * 1024:
        try:
            return budget_text(text)
        except ReplayBudgetExceeded:
            pass

    end = len(messages) if prior_only else _pending_start(messages)
    if end < len(messages):
        suffix = "\n" + "\n".join(lines[end:]) + suffix
    rows = []
    for message, line in zip(messages[:end], lines[:end], strict=True):
        label, _, body = line.partition(": ")
        rows.append({**_row(message, body), "label": label})
    reduced = budget_dialogue(rows, context_window=None, prefix=prefix, suffix=suffix)
    if argument and len(reduced.encode()) >= 128 * 1024:
        # A single argument can overflow even with ordinary low-token prose.
        # Charge one unit per UTF-8 byte for the historical portion only.
        remaining = 128 * 1024 - len((prefix + suffix).encode()) - 1
        marker = "[History omitted for context budget]"
        remaining -= len(marker.encode())
        keep = set()
        for index, row in enumerate(rows):
            if (
                row["role"] in ("system", "developer")
                or row["response_id"] == "branch_reference_boundary"
            ):
                remaining -= len(lines[index].encode()) + 1
                keep.add(index)
        for index in reversed(range(end)):
            if index in keep:
                continue
            remaining -= len(lines[index].encode()) + 1
            if remaining < 0:
                break
            keep.add(index)
        reduced = prefix + "\n".join([marker, *(lines[i] for i in sorted(keep))]) + suffix
    return budget_text(reduced)


def acp_history_prefix(
    prior: Sequence[object],
    flatten: Callable[[list[object]], str],
    system_prompt: str,
    pending: str,
) -> str:
    """Reserve the text the caller wraps around the historical prefix."""
    messages = [msg for msg in prior if isinstance(msg, dict)]
    lines = []
    for msg in messages:
        role = str(msg.get("role", "user")).replace("_", " ")
        raw = msg.get("content")
        if raw is None:
            content = ""
        elif isinstance(raw, str):
            content = raw
        elif isinstance(raw, list):
            content = flatten(raw)
        else:
            content = json.dumps(raw, ensure_ascii=True)
        lines.append(f"{role}: {content}")
    before = f"{system_prompt}\n\n" if system_prompt else ""
    after = f"\n\nuser: {pending}" if pending else ""
    prompt = render_history(
        messages,
        lines,
        prior_only=True,
        prefix=before + HEADER + "\n",
        suffix="\n\n" + FOLLOWUP + after,
    )
    return prompt.removeprefix(before).removesuffix(after)


def render_blocks(
    messages: Sequence[JsonObject],
    groups: list[list[JsonObject]],
    *,
    file_text: Callable[[JsonObject], str],
    followup: bool,
) -> list[JsonObject]:
    """Keep native blocks intact for retained turns and protect the pending group."""
    rows = [_row({"role": "system"}, HEADER)]
    for index, (message, group) in enumerate(zip(messages, groups, strict=True)):
        # Files are inlined as text by these transports. Never excerpt encoded data.
        content: list[object] = []
        for block in group:
            if block.get("type") == "input_file":
                name = block.get("filename") or block.get("file_id") or "file"
                content.extend([{"text": f"[attached file: {name}]"}, file_text(block)])
            else:
                content.append(block)
        rows.append({**_row(message, content), "index": index})
    if followup:
        rows.append(_row({"role": "system"}, FOLLOWUP))

    blocks: list[JsonObject] = []
    tail = len(messages) - _pending_start(messages) + int(followup)
    for row in budget_history(rows, protected_tail=tail):
        index = row.get("index")
        if isinstance(index, int) and row is rows[index + 1]:
            blocks.extend(groups[index])
        elif isinstance(row["content"], str):
            blocks.append({"type": "input_text", "text": row["content"]})
        elif isinstance(row["content"], list):
            for part in row["content"]:
                blocks.append({"type": "input_text", "text": part["text"]})
        else:
            raise ValueError("Invalid replay content")
    return blocks
