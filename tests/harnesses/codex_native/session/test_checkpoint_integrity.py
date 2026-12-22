# Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
"""Verify the model records behind a checkpoint and a replacement snapshot."""

import json
from copy import deepcopy
from pathlib import Path

import pytest

from omnigent.harnesses.codex_native import main as codex
from omnigent.harnesses.codex_native.resume import checkpoint_turn, rollout_scope
from omnigent.harnesses.resume_checkpoint import can_reuse
from omnigent.harnesses.resume_policy import ResumeUnavailable

from .test_rollout_projection import Item, call, message, output


@pytest.mark.parametrize(
    "change",
    [
        "none",
        "extra",
        "missing",
        "arguments",
        "output",
        "opaque",
        "instructions",
        "media",
        "early",
        "preamble",
        "preamble_extra",
    ],
)
def test_checkpoint_checks_model_records(tmp_path: Path, change: str) -> None:
    items = [message("start"), call("a"), output("a"), message("done", "assistant")]
    native = deepcopy(items)
    if change == "extra":
        native[3:3] = [call("b"), output("b")]
    elif change == "missing":
        del native[1:3]
    elif change == "arguments":
        native[1]["arguments"] = '{"changed":true}'
    elif change == "output":
        native[2]["output"] = "changed"
    elif change == "opaque":
        native.insert(1, {"type": "reasoning", "encrypted_content": "extra"})
    elif change == "instructions":
        native.insert(1, message("extra", "developer"))
    elif change == "media":
        native[0]["content"].append({"type": "input_image", "file_id": "extra"})
    records = [
        {
            "type": "session_meta",
            "payload": {"id": "thread", "cwd": str(tmp_path), "model_provider": "test"},
        },
        {"type": "event_msg", "payload": {"type": "task_started", "turn_id": "t"}},
        {"type": "turn_context", "payload": {"turn_id": "t", "model": "model"}},
        {"type": "event_msg", "payload": {"type": "user_message", "message": "start"}},
        *[{"type": "response_item", "payload": item} for item in native],
        {"type": "event_msg", "payload": {"type": "agent_message", "message": "done"}},
        {"type": "event_msg", "payload": {"type": "task_complete", "turn_id": "t"}},
    ]
    if change == "early":
        records.insert(2, {"type": "response_item", "payload": message("extra")})
    elif change.startswith("preamble"):
        environment = message("<environment_context>\n  <cwd>/tmp</cwd>\n</environment_context>")
        if change == "preamble_extra":
            environment["content"].append({"type": "input_text", "text": "extra"})
        records.insert(2, {"type": "response_item", "payload": environment})
    path = tmp_path / "rollout.jsonl"
    path.write_text("".join(json.dumps(row) + "\n" for row in records))
    for item in items:
        item["response_id"] = "codex_t"
    checkpoint_turn(
        path, home=tmp_path, session_id="conv", thread_id="thread", turn_id="t", items=items
    )
    scope = rollout_scope("thread", tmp_path, "test", "model", None)
    reusable = can_reuse(path, session_id="conv", items=items, scope=scope)
    assert reusable == (change in ("none", "preamble"))


def _project(items: list[Item], window: int = 10000) -> list[Item]:
    original = deepcopy(items)
    records = codex._codex_rollout_records_from_session_items(
        items,
        session_id="conv",
        external_session_id="thread",
        cwd=Path("/workspace"),
        model_provider="test",
        cli_version="test",
        window=window,
    )
    assert original == items
    return [row["payload"] for row in records if row["type"] in ("response_item", "compacted")]


def test_native_only_snapshot_preserves_custom_pairs_and_opaque_state() -> None:
    snapshot = [
        {"type": "compaction", "encrypted_content": "opaque"},
        {"type": "custom_tool_call", "name": "patch", "call_id": "c", "input": "body"},
        {"type": "custom_tool_call_output", "call_id": "c", "output": "result"},
    ]
    items = [
        {"type": "resource_event"},
        {"type": "compaction", "last_item_id": "gone", "compacted_messages": snapshot},
    ]
    assert _project(items)[0]["replacement_history"] == snapshot
    snapshot[1]["input"] = "A" * 10000
    reduced = _project(items, window=1000)[0]["replacement_history"]
    assert reduced[0] == snapshot[0] and reduced[2] == snapshot[2]
    assert reduced[1]["type"] == "custom_tool_call" and "omitted" in reduced[1]["input"]
    assert "arguments" not in reduced[1]


def test_native_tool_declarations_keep_snapshot_and_crossing_result() -> None:
    declarations = {
        "type": "additional_tools",
        "tools": [{"type": "function", "name": "lookup", "description": "tool data " * 2700}],
    }
    opaque = {"type": "compaction", "encrypted_content": "encrypted-state"}
    dialogue = [message(f"turn {i}", "assistant" if i % 2 else "user") for i in range(279)]
    snapshot = [declarations, opaque, *dialogue, call("late")]
    items = [
        {**call("late"), "id": "boundary"},
        {"type": "compaction", "last_item_id": "boundary", "compacted_messages": snapshot},
        output("late"),
    ]
    compacted, result = _project(items, window=128000)
    assert compacted["replacement_history"] == snapshot
    assert result == output("late")
    compacted, result = _project(items, window=18000)
    reduced = compacted["replacement_history"]
    assert "omitted" in json.dumps(reduced[0])
    assert reduced[1:] == snapshot[1:]
    assert result == output("late")


def test_remote_image_keeps_one_text_reference_across_repeated_snapshots() -> None:
    url = "https://example.com/image.png"
    image = {"type": "input_image", "image_url": url}
    row = message("look")
    row["content"].append(image)
    snapshot = [row]
    for _ in range(2):
        items = [{"type": "compaction", "compacted_messages": snapshot}]
        snapshot = _project(items)[0]["replacement_history"]
        text, restored = snapshot[0]["content"]
        assert text["text"].startswith("look") and text["text"].count(url) == 1
        assert restored == image


@pytest.mark.parametrize(
    "native",
    [
        {"type": "web_search_call", "action": {"type": "search", "query": "q" * 8000}},
        {"type": "image_generation_call", "result": "X" * 8000},
    ],
)
def test_native_results_are_charged_and_omitted_as_whole_records(native: Item) -> None:
    rows = [native, message("latest")]
    items = [{"type": "compaction", "id": "local", "compacted_messages": rows}]
    assert _project(items, window=32000)[0]["replacement_history"] == rows
    marker, latest = _project(items, window=1000)[0]["replacement_history"]
    assert "omitted" in json.dumps(marker) and "around_item_id=local" in json.dumps(marker)
    assert latest == rows[-1]


@pytest.mark.parametrize("copied", [False, True])
def test_protected_branch_survives_snapshot_reduction(copied: bool) -> None:
    boundary = message("child-local boundary")
    snapshot = [{"type": "compaction", "encrypted_content": "X" * 5000}]
    if copied:
        snapshot.insert(0, boundary)
    items = [
        {**boundary, "id": "branch", "response_id": "branch_reference_boundary"},
        {"type": "compaction", "last_item_id": "branch", "compacted_messages": snapshot},
        message("after"),
    ]
    for window in (10000, 1000):
        records = _project(items, window)
        assert json.dumps(records).count("child-local boundary") == 1
        assert records[-1] == message("after")


def test_incompatible_snapshot_never_replaces_prefix_with_readable_subset() -> None:
    snapshot = [message("partial"), {"type": "unknown_native_record", "data": "opaque"}]
    marker = {"type": "compaction", "compacted_messages": snapshot}
    assert _project([message("original"), marker, message("after")]) == [
        message("original"),
        message("after"),
    ]
    with pytest.raises(ResumeUnavailable, match="incompatible"):
        _project([marker, message("after")])
    replacement = {"type": "compaction", "compacted_messages": [message("valid")]}
    assert _project([marker, replacement])[0]["replacement_history"] == [message("valid")]
