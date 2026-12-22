# Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
"""Project committed messages for native providers that can only import text."""

from __future__ import annotations

import re

from omnigent.harnesses.replay_budget import budget_dialogue
from omnigent.harnesses.resume_policy import ResumeUnavailable, has_context
from omnigent.util.json_types import JsonObject


def message_text(content: object) -> str:
    """Keep authored text, excluding binary data and tool blocks."""
    if isinstance(content, str):
        return content.strip()
    if not isinstance(content, list):
        return ""
    return "".join(
        block["text"]
        for block in content
        if isinstance(block, dict)
        and block.get("type") in (None, "input_text", "output_text", "text")
        and isinstance(block.get("text"), str)
    ).strip()


def _plain(content: object) -> bool:
    return isinstance(content, str) or (
        isinstance(content, list)
        and all(
            isinstance(block, dict)
            and block.get("type") in (None, "input_text", "output_text", "text")
            and isinstance(block.get("text"), str)
            for block in content
        )
    )


def _render_message(content: object) -> str:
    if _plain(content):
        return message_text(content)
    if not isinstance(content, list):
        raise ResumeUnavailable("A saved message has no readable text representation.")
    parts = []
    for block in content:
        if _plain([block]):
            parts.append(block["text"])
            continue
        if isinstance(block, dict) and block.get("type") in ("input_image", "input_file"):
            file_id = block.get("file_id")
            if isinstance(file_id, str) and re.fullmatch(r"[a-zA-Z0-9_-]+", file_id):
                parts.append(
                    f"\n[Triune attachment {file_id}. File contents omitted from text history.]\n"
                )
                continue
        raise ResumeUnavailable(
            "A saved message contains content without a usable text or attachment reference. "
            "Choose a harness that can import the original message."
        )
    return "".join(parts).strip()


def matches_history(committed: list[JsonObject], native: list[JsonObject]) -> bool:
    """Check all mirrored messages and tool pairs in order, never just the tail."""
    expected = [item for item in committed if item.get("type") != "reasoning"]
    if not expected or len(expected) != len(native):
        return False
    for saved, observed in zip(expected, native, strict=True):
        kind = saved.get("type")
        if saved.get("interrupted") or kind != observed.get("type"):
            return False
        if observed.get("response_id") and saved.get("response_id") != observed["response_id"]:
            return False
        if kind == "message":
            # The native text projection cannot prove file identity or contents.
            if not _plain(saved.get("content")) or not _plain(observed.get("content")):
                return False
            text = message_text(saved.get("content"))
            if not text or saved.get("role") != observed.get("role"):
                return False
            if text != message_text(observed.get("content")):
                return False
        elif kind in ("function_call", "function_call_output"):
            if not saved.get("call_id") or saved.get("call_id") != observed.get("call_id"):
                return False
            fields = ("name", "arguments") if kind == "function_call" else ("output",)
            if any(saved.get(field) != observed.get(field) for field in fields):
                return False
        else:
            return False
    return True


def _dialogue(
    items: list[JsonObject], user_label: str, *, snapshot: JsonObject | None = None
) -> list[JsonObject]:
    lines: list[JsonObject] = []
    for item in items:
        role = item.get("role")
        if item.get("type") not in (None, "message") or role not in ("user", "assistant"):
            continue
        text = _render_message(item.get("content"))
        if text and not item.get("interrupted"):
            label = user_label if role == "user" else "Assistant"
            lines.append(
                {
                    **item,
                    "type": "message",
                    "label": label,
                    "content": text,
                    "id": (snapshot or item).get("id"),
                }
            )
    return lines


def render_history(
    items: list[JsonObject],
    *,
    user_label: str = "User",
    context_window: int | None = None,
    prefix: str = "",
    suffix: str = "",
) -> str:
    """Render the latest usable snapshot and suffix inside the target history budget."""
    interrupted = {
        item["response_id"]
        for item in items
        if item.get("interrupted") and isinstance(item.get("response_id"), str)
    }
    active = [
        item
        for item in items
        if not item.get("interrupted") and item.get("response_id") not in interrupted
    ]
    lines: list[JsonObject] = []
    for index in reversed(range(len(active))):
        item = active[index]
        if item.get("type") != "compaction":
            continue
        # A text import must never replace a protected attachment with a
        # summary, nor treat the readable fraction of an opaque snapshot as
        # the complete replacement. Retain the original committed turns.
        prior = active[:index]
        if any(row.get("response_id") == "branch_reference_boundary" for row in prior):
            continue
        if any(row.get("type") == "message" and not _plain(row.get("content")) for row in prior):
            continue
        snapshot = item.get("compacted_messages")
        if snapshot:
            if isinstance(snapshot, list) and all(
                isinstance(row, dict)
                and row.get("type") in (None, "message")
                and row.get("role") in ("user", "assistant")
                and _plain(row.get("content"))
                and not row.get("interrupted")
                and not row.get("encrypted_content")
                for row in snapshot
            ):
                lines = _dialogue(snapshot, user_label, snapshot=item)
            if not lines:
                if not _dialogue(prior, user_label):
                    raise ResumeUnavailable(
                        "No saved dialogue can replace opaque compacted history."
                    )
                continue
        summary = item.get("summary")
        if (
            not lines
            and isinstance(summary, str)
            and summary.strip()
            and "compaction — context was compacted" not in summary
        ):
            lines = [
                {
                    "type": "message",
                    "role": "assistant",
                    "id": item.get("id"),
                    "label": "Summary",
                    "content": summary.strip(),
                }
            ]
        if lines:
            # A turn can finish between snapshot capture and persistence.
            boundary = item.get("last_item_id")
            if boundary:
                cutoff = next(
                    (i for i, row in enumerate(prior) if row.get("id") == boundary), None
                )
                if cutoff is None and _dialogue(prior, user_label):
                    lines = []
                    continue
                if cutoff is not None:
                    lines.extend(_dialogue(prior[cutoff + 1 :], user_label))
            active = active[index + 1 :]
            break
        if not _dialogue(prior, user_label):
            raise ResumeUnavailable("The compaction marker has no recoverable prior dialogue.")
    lines.extend(_dialogue(active, user_label))
    if not lines and has_context(active):
        raise ResumeUnavailable("The committed history has no text this session can restore.")
    if not lines:
        return ""
    return budget_dialogue(lines, context_window=context_window, prefix=prefix, suffix=suffix)
