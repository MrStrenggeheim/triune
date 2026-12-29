# Modified for Triune.
"""Exercise the context Claude keeps after a compaction, through storage and a cold resume."""

import json
import os
import uuid
from collections.abc import Callable
from itertools import pairwise
from pathlib import Path
from typing import Any

import pytest

from triune.entities.conversation import CompactionData
from triune.harnesses.claude_native.bridge import read_transcript_items_since
from triune.harnesses.claude_native.compaction import compacted_context
from triune.harnesses.claude_native.main import (
    _claude_transcript_records_from_session_items,
)

_EXTERNAL_SESSION_ID = "00000000-0000-4000-8000-000000000001"


def _records(
    compacted_messages: list[dict[str, Any]],
    later_items: list[dict[str, Any]] | None = None,
) -> list[dict[str, Any]]:
    from triune.entities.triune_coverage import bind_snapshot

    compacted_messages = bind_snapshot("conversation-test", compacted_messages)
    return _claude_transcript_records_from_session_items(
        [
            {
                "id": "compaction",
                "type": "compaction",
                "token_count": 987,
                "compacted_messages": compacted_messages,
            }
        ]
        + (later_items or []),
        session_id="conversation-test",
        external_session_id=_EXTERNAL_SESSION_ID,
        cwd=Path("test-workdir"),
        bridge_dir=Path("test-bridge"),
    )


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-8f585ed1eb332e"
)
def test_native_string_summary_content_survives_resume() -> None:
    records = _records(
        [
            {
                "type": "message",
                "role": "user",
                "content": "summary retained across cold resume",
            }
        ]
    )

    boundary, summary = records
    assert summary["parentUuid"] == boundary["uuid"]
    assert summary["message"]["content"] == "summary retained across cold resume"


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-45c084590594b8"
)
def test_structured_user_message_is_not_promoted_to_summary() -> None:
    records = _records(
        [
            {
                "type": "message",
                "role": "user",
                "content": [{"type": "input_text", "text": "ordinary prompt"}],
            }
        ]
    )

    user_record = records[1]
    assert "isCompactSummary" not in user_record
    assert "isVisibleInTranscriptOnly" not in user_record


def _transcript(*, segment_only: bool = False) -> list[dict[str, Any]]:
    def message(kind: str, uid: str, parent: str | None, content: Any) -> dict[str, Any]:
        return {
            "type": kind,
            "uuid": uid,
            "parentUuid": parent,
            "sessionId": _EXTERNAL_SESSION_ID,
            "message": {"role": kind, "content": content},
        }

    metadata: dict[str, Any] = {
        "trigger": "manual",
        "preservedSegment": {
            "headUuid": "request",
            "tailUuid": "result",
            "anchorUuid": "summary",
        },
    }
    if not segment_only:
        metadata["preservedMessages"] = {
            "anchorUuid": "summary",
            "uuids": ["request", "call", "result"],
        }
    return [
        message("user", "old", None, "older context already summarized"),
        message("user", "request", "old", "continue the retained request"),
        message(
            "assistant",
            "call",
            "request",
            [
                {
                    "type": "tool_use",
                    "id": "call-1",
                    "name": "Read",
                    "input": {"file_path": "test.txt"},
                }
            ],
        ),
        message(
            "user",
            "result",
            "call",
            [
                {
                    "type": "tool_result",
                    "tool_use_id": "call-1",
                    "content": "retained tool result",
                }
            ],
        ),
        {
            "type": "system",
            "subtype": "compact_boundary",
            "uuid": "boundary",
            "parentUuid": None,
            "compactMetadata": metadata,
        },
        {
            **message("user", "summary", "boundary", "summary of older context"),
            "isCompactSummary": True,
            "isVisibleInTranscriptOnly": True,
        },
    ]


def _second_compaction() -> list[dict[str, Any]]:
    """A later turn and the compaction that kept it, appended after ``_transcript()``."""
    return [
        {
            "type": "user",
            "uuid": "recent",
            "parentUuid": "summary",
            "message": {"role": "user", "content": "new retained request"},
        },
        {
            "type": "system",
            "subtype": "compact_boundary",
            "uuid": "boundary-2",
            "parentUuid": None,
            "compactMetadata": {
                "preservedMessages": {
                    "anchorUuid": "summary-2",
                    "uuids": ["recent"],
                }
            },
        },
        {
            "type": "user",
            "uuid": "summary-2",
            "parentUuid": "boundary-2",
            "isCompactSummary": True,
            "message": {"role": "user", "content": "second summary"},
        },
    ]


def _write(tmp_path: Path, entries: list[dict[str, Any]]) -> Path:
    transcript = tmp_path / f"{_EXTERNAL_SESSION_ID}.jsonl"
    transcript.write_text("".join(json.dumps(entry) + "\n" for entry in entries), encoding="utf-8")
    return transcript


def _context(
    tmp_path: Path, entries: list[dict[str, Any]], summary: str = "summary"
) -> list[dict[str, Any]] | None:
    return compacted_context(_write(tmp_path, entries), summary)


def _contents(messages: list[dict[str, Any]] | None) -> list[Any]:
    assert messages is not None
    return [message["content"] for message in messages]


def _recorded(entries: list[dict[str, Any]], *uuids: str) -> list[Any]:
    by_uuid = {
        entry["uuid"]: entry["message"]["content"] for entry in entries if "message" in entry
    }
    return [by_uuid[uid] for uid in uuids]


@pytest.mark.parametrize("segment_only", [False, True])
def test_retained_turn_and_tool_pair_survive_save_and_resume(
    tmp_path: Path, segment_only: bool
) -> None:
    entries = _transcript(segment_only=segment_only)
    entries.append(
        {
            "type": "user",
            "uuid": "next",
            "parentUuid": "summary",
            "message": {"role": "user", "content": "post-compaction request"},
        }
    )

    messages = _context(tmp_path, entries)

    expected = _recorded(entries, "summary", "request", "call", "result")
    assert _contents(messages) == expected
    next_item = {
        "id": "next-item",
        "type": "message",
        "role": "user",
        "content": [{"type": "input_text", "text": "post-compaction request"}],
    }
    records = _records(messages, [next_item])
    assert [record["message"]["content"] for record in records[1:]] == [
        *expected,
        "post-compaction request",
    ]
    assert all(record["parentUuid"] == parent["uuid"] for parent, record in pairwise(records))


def test_attachment_chain_preserves_compaction_snapshot(tmp_path: Path) -> None:
    entries = _transcript()
    summary = entries.pop()
    parent_uuid = "boundary"
    for attachment_type in ("instructions", "session_context", "date"):
        attachment_uuid = f"attachment-{attachment_type}"
        entries.append(
            {
                "type": "attachment",
                "uuid": attachment_uuid,
                "parentUuid": parent_uuid,
                "attachment": {"type": attachment_type},
            }
        )
        parent_uuid = attachment_uuid
    summary["parentUuid"] = parent_uuid
    entries.append(summary)

    assert _contents(_context(tmp_path, entries)) == _recorded(
        entries, "summary", "request", "call", "result"
    )


def test_summarizing_from_a_later_message_keeps_the_earlier_ones_first(tmp_path: Path) -> None:
    entries = _transcript()
    for kept in entries[4]["compactMetadata"].values():
        if isinstance(kept, dict):
            kept["anchorUuid"] = "boundary"

    assert _contents(_context(tmp_path, entries)) == _recorded(
        entries, "request", "call", "result", "summary"
    )


def test_a_prompt_sent_while_claude_worked_is_kept(tmp_path: Path) -> None:
    entries = _transcript()
    entries.insert(
        4,
        {
            "type": "attachment",
            "uuid": "queued",
            "parentUuid": "result",
            "attachment": {
                "type": "queued_command",
                "commandMode": "prompt",
                "prompt": "one more thing",
            },
        },
    )
    entries[5]["compactMetadata"]["preservedMessages"]["uuids"].append("queued")

    messages = _context(tmp_path, entries)

    assert messages is not None
    assert messages[-1]["role"] == "user"
    assert messages[-1]["content"] == [{"type": "input_text", "text": "one more thing"}]


@pytest.mark.parametrize("empty_content", [[], ""])
def test_valid_empty_retained_content_is_skipped(tmp_path: Path, empty_content: Any) -> None:
    entries = _transcript()
    entries[1]["message"]["content"] = empty_content

    assert _contents(_context(tmp_path, entries)) == _recorded(
        entries, "summary", "call", "result"
    )


def test_unreadable_lines_elsewhere_do_not_matter(tmp_path: Path) -> None:
    entries = _transcript()
    transcript = _write(tmp_path, entries)
    transcript.write_bytes(b'{"uuid": "torn\n\xff\xfe\n[]\n' + transcript.read_bytes())

    assert _contents(compacted_context(transcript, "summary")) == _recorded(
        entries, "summary", "request", "call", "result"
    )


def test_snapshot_overlap_deduplicates_tool_items_but_preserves_repeated_prompt(
    tmp_path: Path,
) -> None:
    transcript = _write(tmp_path, _transcript())
    snapshot = CompactionData(
        summary="summary of older context",
        last_item_id="last-item",
        token_count=0,
        compacted_messages=compacted_context(transcript, "summary"),
    ).compacted_messages
    assert snapshot is not None
    _, _, forwarded = read_transcript_items_since(
        transcript, start_line=0, agent_name="claude-native"
    )
    later_items = [
        {
            "id": uuid.uuid5(
                uuid.NAMESPACE_URL,
                f"triune-external-item:conversation-test:{item.source_id}",
            ).hex,
            "type": item.item_type,
            **item.data,
        }
        for item in forwarded
        if item.source_id.split(":")[0] in ("request", "call", "result")
    ]
    later_items.append(
        {
            "id": "genuinely-repeated-prompt",
            "type": "message",
            "role": "user",
            "content": [{"type": "input_text", "text": "continue the retained request"}],
        }
    )
    records = _records(snapshot, later_items)
    contents = [record["message"]["content"] for record in records[1:]]
    assert len(contents) == 5
    assert contents[-1] == "continue the retained request"
    assert (
        sum(
            block.get("type") == "tool_use"
            for content in contents
            if isinstance(content, list)
            for block in content
        )
        == 1
    )
    assert (
        sum(
            block.get("type") == "tool_result"
            for content in contents
            if isinstance(content, list)
            for block in content
        )
        == 1
    )


@pytest.mark.parametrize(
    "preserved_messages", [{}, {"anchorUuid": "summary", "uuids": ["request", 7]}]
)
def test_unusable_preserved_messages_fall_back_to_the_segment(
    tmp_path: Path, preserved_messages: dict[str, Any]
) -> None:
    entries = _transcript()
    entries[4]["compactMetadata"]["preservedMessages"] = preserved_messages

    assert _contents(_context(tmp_path, entries)) == _recorded(
        entries, "summary", "request", "call", "result"
    )


def _set_metadata(entries: list[dict[str, Any]], **metadata: Any) -> None:
    entries[4]["compactMetadata"] = metadata


def _loop_attachments(entries: list[dict[str, Any]]) -> None:
    for uid, parent in (("first", "second"), ("second", "first")):
        entries.insert(
            5, {"type": "attachment", "uuid": uid, "parentUuid": parent, "attachment": {}}
        )
    entries[-1]["parentUuid"] = "first"


@pytest.mark.parametrize(
    "damage",
    [
        pytest.param(lambda entries: entries.clear(), id="empty-recording"),
        pytest.param(lambda entries: entries.pop(), id="summary-missing"),
        pytest.param(lambda entries: entries.pop(1), id="kept-message-missing"),
        pytest.param(lambda entries: entries.pop(4), id="boundary-missing"),
        pytest.param(
            lambda entries: entries[1]["message"].update(content={"unexpected": "content"}),
            id="malformed-content",
        ),
        pytest.param(
            lambda entries: entries[1]["message"].update(content="cut emoji \ud83d"),
            id="half-a-character",
        ),
        pytest.param(
            lambda entries: _set_metadata(entries, preservedMessages={}), id="no-kept-ids"
        ),
        pytest.param(
            lambda entries: _set_metadata(
                entries, preservedMessages={"anchorUuid": "older-summary", "uuids": ["request"]}
            ),
            id="anchor-of-another-compaction",
        ),
        pytest.param(
            lambda entries: _set_metadata(
                entries,
                preservedSegment={
                    "headUuid": "request",
                    "tailUuid": "old",
                    "anchorUuid": "summary",
                },
            ),
            id="segment-without-its-head",
        ),
        pytest.param(_loop_attachments, id="attachments-in-a-loop"),
    ],
)
def test_an_incomplete_recording_gives_no_context(
    tmp_path: Path, damage: Callable[[list[dict[str, Any]]], object]
) -> None:
    entries = _transcript()
    damage(entries)

    assert _context(tmp_path, entries) is None


def test_a_missing_recording_gives_no_context(tmp_path: Path) -> None:
    assert compacted_context(tmp_path / "gone.jsonl", "summary") is None


def test_each_compaction_reads_its_own_context(tmp_path: Path) -> None:
    entries = _transcript() + _second_compaction()

    assert _contents(_context(tmp_path, entries, "summary")) == _recorded(
        entries, "summary", "request", "call", "result"
    )
    assert _contents(_context(tmp_path, entries, "summary-2")) == [
        "second summary",
        "new retained request",
    ]


def test_a_summary_that_kept_nothing_is_the_whole_context(tmp_path: Path) -> None:
    entries = _transcript()
    entries[4]["compactMetadata"] = {"trigger": "manual"}

    assert _contents(_context(tmp_path, entries)) == ["summary of older context"]


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-fe916761fca159"
)
def test_later_native_string_is_not_promoted_to_summary() -> None:
    records = _records(
        [
            {
                "type": "message",
                "role": "assistant",
                "content": [{"type": "text", "text": "leading assistant"}],
            },
            {
                "type": "message",
                "role": "user",
                "content": "ordinary later user prompt",
            },
        ]
    )

    user_record = records[2]
    assert "isCompactSummary" not in user_record
    assert "isVisibleInTranscriptOnly" not in user_record
