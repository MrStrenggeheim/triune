# Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
"""What Claude keeps of a chat when it compacts it, read from Claude's own recording."""

from __future__ import annotations

import json
import logging
from pathlib import Path
from typing import Any, BinaryIO, cast

from omnigent.harnesses.claude_native.bridge import _transcript_items_from_entry
from omnigent.util.json_types import JsonObject

_logger = logging.getLogger(__name__)


def compacted_context(transcript_path: Path, summary_uuid: str) -> list[JsonObject] | None:
    """
    Return Claude's summary and the messages it kept unchanged, in Claude's order.

    :param transcript_path: Claude's recording of the chat.
    :param summary_uuid: The ``isCompactSummary`` record that ended the compaction.
    :returns: Replay messages, or ``None`` when the recording does not show the
        complete context. A marker stored without it never replaces history.
    """
    try:
        with transcript_path.open("rb") as transcript:
            recording = _Recording(transcript, summary_uuid)
            rows = [_row(recording[uid]) for uid in _order(recording, summary_uuid)]
        context = [row for row in rows if row is not None]
        # Fails for half a character (a cut emoji), which no request can carry.
        json.dumps(context, ensure_ascii=False).encode()
    except (KeyError, OSError, TypeError, ValueError) as exc:
        _logger.warning("Claude's compacted context is not readable: %r", exc)
        return None
    return context


class _Recording:
    """Claude's records up to one summary, by id. Everything Claude kept precedes it."""

    def __init__(self, transcript: BinaryIO, last_uuid: str) -> None:
        self._transcript = transcript
        self._offsets: dict[str, int] = {}
        offset = 0
        for line in transcript:
            try:
                record = json.loads(line)
            except ValueError:
                record = None
            uid = record.get("uuid") if isinstance(record, dict) else None
            if isinstance(uid, str):
                self._offsets[uid] = offset
                if uid == last_uuid:
                    return
            offset += len(line)

    def __getitem__(self, uid: str) -> dict[str, Any]:
        self._transcript.seek(self._offsets[uid])
        return json.loads(self._transcript.readline())


def _order(recording: _Recording, summary_uuid: str) -> list[str]:
    """List the summary and the kept records in the order Claude continues with them."""
    boundary = _boundary(recording, summary_uuid)
    metadata = boundary.get("compactMetadata") or {}
    kept, segment = metadata.get("preservedMessages"), metadata.get("preservedSegment")
    if kept is None and segment is None:
        return [summary_uuid]
    uuids = kept.get("uuids") if isinstance(kept, dict) else None
    if (
        isinstance(kept, dict)
        and isinstance(uuids, list)
        and all(isinstance(uid, str) for uid in uuids)
    ):
        anchor = kept.get("anchorUuid")
    elif isinstance(segment, dict):
        # Older Claude versions name only the first and the last kept record.
        anchor, uuids = segment["anchorUuid"], [segment["tailUuid"]]
        while uuids[0] != segment["headUuid"]:
            uuids.insert(0, recording[uuids[0]]["parentUuid"])
            if uuids[0] in uuids[1:]:
                raise ValueError("the kept records form a loop")
    else:
        raise ValueError("the kept records are not named")
    if anchor == summary_uuid:
        return [summary_uuid, *uuids]
    if anchor == boundary["uuid"]:
        # "Summarize from here" keeps the earlier messages and summarizes the later ones.
        return [*uuids, summary_uuid]
    raise ValueError("the kept records belong to another compaction")


def _boundary(recording: _Recording, summary_uuid: str) -> dict[str, Any]:
    """Find the summary's own ``compact_boundary``, past attachments Claude adds between them."""
    parent = recording[recording[summary_uuid]["parentUuid"]]
    seen = {summary_uuid}
    while parent["type"] == "attachment" and parent["uuid"] not in seen:
        seen.add(parent["uuid"])
        parent = recording[parent["parentUuid"]]
    if parent.get("subtype") != "compact_boundary":
        raise ValueError("the summary has no boundary")
    return parent


def _row(record: dict[str, Any]) -> JsonObject | None:
    """Convert one kept record, or return ``None`` when it holds no conversation."""
    if record.get("isMeta") or record.get("isSidechain") or record.get("teamName"):
        return None
    _, items = _transcript_items_from_entry(
        record,
        line_number=0,
        record_offset=None,
        agent_name="claude-native",
        current_response_id=None,
    )
    role = record["type"]
    if role in ("user", "assistant"):
        content = record["message"]["content"]
        if not isinstance(content, (str, list)):
            raise ValueError("a kept message has no readable content")
    else:
        # A prompt sent while Claude worked is recorded as an attachment.
        role = "user"
        content = [
            block
            for item in items
            if item.item_type == "message" and item.data.get("role") == "user"
            for block in cast(list[object], item.data["content"])
        ]
    if not content:
        return None
    return {
        "type": "message",
        "role": role,
        "content": content,
        "forwarded_source_ids": [item.source_id for item in items],
    }
