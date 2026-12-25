# Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
"""What a stored compaction marker proves about its own chat."""

from __future__ import annotations

import re
from collections.abc import Mapping

# Claude opens every continuation summary with this sentence.
_CLAUDE_SUMMARY = "This session is being continued from a previous conversation"
_CLAUDE_PLACEHOLDER = "[Claude Code compaction"
# Stored when a harness reported a compaction without its text.
_PLACEHOLDER = re.compile(r"\[[^\[\]\n]*compaction(?: —|:) context was [^\[\]\n]*\]")


def replaces_history(marker: Mapping[str, object]) -> bool:
    """
    Whether a rebuilt chat may start from *marker* instead of its earlier messages.

    Only the complete context left by a real compaction of the chat itself
    qualifies. In doubt every message stays: a long prompt can be shortened
    again, a dropped message is gone.
    """
    snapshot = marker.get("compacted_messages")
    summary = _summary(marker)
    if summary.startswith((_CLAUDE_PLACEHOLDER, _CLAUDE_SUMMARY)):
        # Claude keeps recent messages outside its summary, so the text alone is incomplete.
        return bool(snapshot) and (
            bool(marker.get("compaction_id")) or _starts_with_claude_summary(snapshot)
        )
    return bool(snapshot) or (bool(summary) and _PLACEHOLDER.fullmatch(summary) is None)


def is_false_compaction(marker: Mapping[str, object]) -> bool:
    """
    Whether *marker* was stored although its chat was not compacted.

    Earlier versions recorded a background agent's compaction in the main chat,
    together with a copy of that chat's full, uncompacted history.
    """
    snapshot = marker.get("compacted_messages")
    return (
        bool(snapshot)
        and not marker.get("compaction_id")
        and _summary(marker).startswith(_CLAUDE_PLACEHOLDER)
        and not _starts_with_claude_summary(snapshot)
    )


def _summary(marker: Mapping[str, object]) -> str:
    summary = marker.get("summary")
    return summary.strip() if isinstance(summary, str) else ""


def _starts_with_claude_summary(snapshot: object) -> bool:
    first = snapshot[0] if isinstance(snapshot, list) and snapshot else None
    content = first.get("content") if isinstance(first, Mapping) else None
    if isinstance(content, list):
        content = next(
            (
                block["text"]
                for block in content
                if isinstance(block, Mapping) and isinstance(block.get("text"), str)
            ),
            None,
        )
    return isinstance(content, str) and content.lstrip().startswith(_CLAUDE_SUMMARY)
