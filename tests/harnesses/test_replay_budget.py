# Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
"""Checks for the budget used when importing saved history."""

import json

import pytest

from omnigent.harnesses.replay_budget import (
    ReplayBudgetExceeded,
    budget_history,
    budget_messages,
    budget_text,
)
from omnigent.util.json_types import JsonObject


def _call(number: int, length: int) -> JsonObject:
    return {
        "type": "function_call",
        "id": f"item-{number}",
        "call_id": f"call-{number}",
        "namespace": "functions",
        "name": "shell",
        "arguments": json.dumps({"command": "A" * length}),
    }


def test_split_transfer_fits_as_paired_history_without_changing_original() -> None:
    message = {"type": "message", "role": "assistant", "phase": "commentary", "content": []}
    items: list[JsonObject] = [message]
    for i in range(13):
        items.append(_call(i, 110_000))
        items.append({"type": "function_call_output", "call_id": f"call-{i}", "output": "ok"})
    items.append(_call(13, 30))
    original = json.dumps(items)
    replay = budget_history(items, context_window=828_400)
    assert json.dumps(items) == original
    assert replay[0] == message
    assert replay[-1] == items[-1]
    assert replay[2::2] == items[2::2]
    assert len(json.dumps(replay)) < 828_400 * 3 // 4
    assert budget_history(replay, context_window=828_400) is replay
    for i, call in enumerate(replay[1:-1:2]):
        assert call["call_id"] == f"call-{i}"
        assert call["namespace"] == "functions"
        if i < 8:
            assert f"item-{i}" in json.loads(str(call["arguments"]))["omitted"]
        else:
            assert call == items[2 * i + 1]


def test_only_live_snapshot_and_late_results_consume_budget() -> None:
    old: JsonObject = {"type": "message", "content": "x" * 8000}
    snapshot = [_call(1, 6000)]
    items: list[JsonObject] = [
        old,
        {"type": "compaction", "compacted_messages": [old]},
        _call(0, 5000),
        {"type": "compaction", "summary": "retain", "compacted_messages": snapshot},
        {"type": "function_call_output", "call_id": "call-0", "output": "B" * 4000},
        {"type": "compaction", "compacted_messages": []},
    ]
    replay = budget_history(items, context_window=2048)
    assert replay[:2] == items[:2]
    assert "item-0" in str(replay[2]["arguments"])
    assert replay[3]["summary"] == "retain"
    assert "omitted" in str(replay[3]["compacted_messages"])
    assert "omitted" not in str(snapshot)
    assert "call-0" in str(replay[4]["output"])


def test_huge_protected_content_is_never_silently_truncated() -> None:
    message: JsonObject = {"type": "message", "role": "user", "content": "x" * 4096}
    with pytest.raises(ReplayBudgetExceeded, match="original transcript is intact"):
        budget_history([_call(1, 6000), message], context_window=2048)
    with pytest.raises(ReplayBudgetExceeded):
        budget_text("x" * 4096, context_window=2048)
    assert budget_text("ordinary text " * 120, context_window=2048) == "ordinary text " * 120


def test_under_budget_is_unchanged_including_non_model_events() -> None:
    items: list[JsonObject] = [
        {"type": "resource", "data": "x" * 4000},
        _call(0, 128),
        {"type": "function_call_output", "call_id": "call-0", "output": "ok"},
    ]
    assert budget_history(items, context_window=2048) is items


def test_cached_replay_must_preserve_active_tool_output() -> None:
    output: JsonObject = {"type": "function_call_output", "call_id": "call-0", "output": "z" * 800}
    replay = budget_history([_call(0, 700), output], context_window=1536, protected_tail=1)
    assert replay[-1] is output
    assert "omitted" in str(replay[0]["arguments"])
    with pytest.raises(ReplayBudgetExceeded):
        budget_history([_call(0, 700), output], context_window=512, protected_tail=1)


def test_sdk_records_preserve_identity_and_named_tool_metadata() -> None:
    msg: JsonObject = {"role": "user", "content": "keep"}
    metadata = {"call_id": "original"}
    sdk: list[JsonObject] = [
        msg,
        {
            "role": "tool_call",
            "content": {"tool": "copy", "args": "x" * 5000},
            "metadata": metadata,
        },
        {"role": "tool_result", "content": "ok", "metadata": metadata},
    ]
    assert budget_messages(sdk) is sdk
    replay = budget_messages(sdk, context_window=1024)
    assert replay[0] is msg
    assert replay[1]["metadata"] is metadata
    assert "copy" in str(replay[1]["content"])
    assert "original" in str(replay[1]["content"])
    assert replay[2] is sdk[2]
