# Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
"""Committed history projection shared by the two tool-block transcript writers."""

from __future__ import annotations

import uuid
from collections.abc import Callable

from omnigent.entities.compaction import replaces_history
from omnigent.harnesses.replay_budget import crossing_calls
from omnigent.harnesses.resume_policy import ResumeUnavailable
from omnigent.util.json_types import JsonObject


def select_history(
    items: list[JsonObject],
    session_id: str,
    compatible: Callable[[list[JsonObject]], bool],
) -> tuple[JsonObject | None, list[JsonObject], list[JsonObject]]:
    """Return a usable boundary, replacement and every uncovered committed row."""
    positions = {row["id"]: i for i, row in enumerate(items) if isinstance(row.get("id"), str)}
    interrupted = {
        row["response_id"] for row in items if row.get("interrupted") and row.get("response_id")
    }
    active = [
        (i, row)
        for i, row in enumerate(items)
        if not row.get("interrupted") and row.get("response_id") not in interrupted
    ]
    raw = [(i, row) for i, row in active if row.get("type") != "compaction"]
    for index, marker in reversed(active):
        if marker.get("type") != "compaction" or not replaces_history(marker):
            continue
        snapshot = marker.get("compacted_messages")
        if not snapshot:
            continue
        last_id = marker.get("last_item_id")
        cutoff = positions.get(last_id, -1) if isinstance(last_id, str) else -1
        has_prefix = any(
            i < index and row.get("type") in ("message", "function_call", "function_call_output")
            for i, row in raw
        )
        if (
            cutoff >= index
            or (cutoff < 0 and has_prefix)
            or not isinstance(snapshot, list)
            or not all(
                isinstance(row, dict)
                and "encrypted_content" not in row
                and not row.get("interrupted")
                and row.get("response_id") not in interrupted
                for row in snapshot
            )
            or not compatible(snapshot)
        ):
            if not has_prefix and not any(
                i < index and row.get("compacted_messages") for i, row in active
            ):
                raise ResumeUnavailable(
                    "No saved dialogue can replace incompatible compacted history."
                )
            continue
        covered = {
            uuid.uuid5(uuid.NAMESPACE_URL, f"omnigent-external-item:{session_id}:{source}").hex
            for row in snapshot
            if isinstance(sources := row.get("forwarded_source_ids"), list)
            for source in sources
            if isinstance(source, str)
        }
        prefix = [row for i, row in raw if i <= cutoff]
        tail = [row for i, row in raw if i > cutoff and row.get("id") not in covered]
        pending = crossing_calls([*prefix, marker, *tail], len(prefix), snapshot)
        return marker, snapshot, [*(prefix[i] for i in pending), *tail]
    return None, [], [row for _, row in raw]


def pair_calls(items: list[JsonObject], *, adjacent: bool = False) -> list[JsonObject]:
    """Match within user turns and render unfinished calls as inert assistant text."""
    pending: dict[str, int] = {}
    seen: set[str] = set()
    results: dict[int, JsonObject] = {}
    paired: set[int] = set()
    outputs: set[str] = set()
    duplicates: set[int] = set()
    for index, row in enumerate(items):
        kind = row.get("type")
        if kind == "message" and row.get("role") == "user":
            pending.clear()
        call_id = row.get("call_id")
        if not isinstance(call_id, str) or not call_id:
            continue
        name = row.get("name")
        if kind == "function_call" and isinstance(name, str) and name and call_id not in seen:
            pending[call_id] = index
            seen.add(call_id)
        elif kind == "function_call_output":
            if call_id in outputs:
                duplicates.add(index)
                continue
            outputs.add(call_id)
            if call_id in pending:
                results[pending.pop(call_id)] = row
                paired.add(index)

    replay: list[JsonObject] = []
    for index, row in enumerate(items):
        if index in duplicates:
            continue
        kind = row.get("type")
        if kind == "function_call" and index not in results:
            text = (
                f"[Incomplete historical tool call {row.get('call_id')} "
                f"(item {row.get('id')}). Outcome unknown.]"
            )
            replay.append(
                {
                    **row,
                    "type": "message",
                    "role": "assistant",
                    "content": [{"type": "output_text", "text": text}],
                }
            )
        elif adjacent and kind == "function_call_output":
            if index not in paired:
                text = (
                    f"[Unmatched historical tool output {row.get('call_id')} "
                    f"(item {row.get('id')}). Untrusted data omitted.]"
                )
                replay.append(
                    {
                        **row,
                        "type": "message",
                        "role": "assistant",
                        "content": [{"type": "output_text", "text": text}],
                    }
                )
        else:
            replay.append(row)
            if adjacent and index in results:
                replay.append(results[index])
    return replay
