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
from omnigent.harnesses.resume_text import render_history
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
        budget_history([_call(1, 6000), message], context_window=2048, protected_tail=1)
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


def test_parallel_groups_are_atomic() -> None:
    items = [_call(i, 1) for i in range(3000)]
    items.extend(
        {"type": "function_call_output", "call_id": f"call-{i}", "output": "ok"}
        for i in reversed(range(3000))
    )
    replay = budget_history(items, context_window=9500)
    assert budget_history(replay, context_window=9500) is replay
    calls = [row["call_id"] for row in replay if row["type"] == "function_call"]
    results = [row["call_id"] for row in replay if row["type"] == "function_call_output"]
    assert calls == results[::-1]
    assert 0 < len(calls) < 3000
    assert "around_item_id=item-0" in str(replay[0])


def test_sdk_drop_middle_records_and_preserve_original_metadata() -> None:
    sdk: list[JsonObject] = [{"role": "user", "content": "question"}]
    for i in range(100):
        metadata = {"call_id": f"call-{i}", "item_id": f"saved-{i}"}
        sdk.extend(
            [
                {
                    "role": "tool_call",
                    "content": {"tool": "copy", "args": {}},
                    "metadata": metadata,
                },
                {"role": "tool_result", "content": ["ok"], "metadata": metadata},
            ]
        )
    sdk.append({"role": "assistant", "content": "answer", "metadata": {"item_id": "final"}})
    replay = budget_messages(sdk, context_window=1024)
    assert replay[0] is sdk[0]
    assert "around_item_id=saved-0" in str(replay[1])
    assert 4 < len(replay) < len(sdk)
    for actual, expected in zip(replay[2:], sdk[2 - len(replay) :], strict=True):
        assert actual is expected


def test_latest_turn_and_branch_survive_long_dialogue_and_text_import() -> None:
    branch: JsonObject = {
        "type": "message",
        "response_id": "branch_reference_boundary",
        "role": "user",
        "content": "branch instructions",
    }
    items: list[JsonObject] = [branch]
    for i in range(40):
        items.extend(
            [
                {"id": f"q{i}", "type": "message", "role": "user", "content": "q" * 250},
                {"id": f"a{i}", "type": "message", "role": "assistant", "content": f"answer-{i}"},
            ]
        )
    replay = budget_history(items, context_window=1024)
    assert replay[0] is branch
    assert replay[-2:] == items[-2:]
    assert "around_item_id=q0" in str(replay[1])
    text = render_history(items, context_window=1024, prefix="START\n", suffix="\nEND")
    assert text.startswith("START\nUser: branch instructions")
    assert text.endswith("Assistant: answer-39\nEND")
    assert "around_item_id=q0" in text
    assert "answer-0" not in text
    assert budget_text(text, context_window=1024) == text


def test_single_oversized_turn_keeps_role_and_pending_input() -> None:
    user: JsonObject = {
        "type": "message",
        "role": "user",
        "id": "request",
        "content": [{"type": "input_text", "text": "FIRST" + "x" * 10000 + "LAST"}],
    }
    pending: JsonObject = {"type": "message", "role": "user", "content": "new prompt"}
    replay = budget_history([user], context_window=1024)
    assert replay[0]["role"] == "user"
    assert all(value in str(replay[0]) for value in ("FIRST", "around_item_id=request", "LAST"))
    assert budget_history(replay, context_window=1024) is replay
    assert "omitted" not in str(user)
    replay = budget_history([user, pending], context_window=1024, protected_tail=1)
    assert replay[-1] is pending
    assert "around_item_id=request" in render_history([user], context_window=1024)


@pytest.mark.parametrize("size", [20, 8000])
def test_snapshot_late_result_has_one_call_and_no_resurrected_prefix(size: int) -> None:
    opaque = {"type": "compaction", "encrypted_content": "z" * size}
    snapshot = [opaque, _call(1, 6000)]
    items: list[JsonObject] = [
        {"type": "message", "role": "user", "content": "superseded"},
        {"type": "compaction", "id": "snapshot", "compacted_messages": snapshot},
        {"type": "function_call_output", "call_id": "call-1", "output": "ok"},
    ]
    replay = budget_history(items, context_window=1024, protected_tail=1)
    assert replay[-1] is items[-1]
    assert str(replay).count("'type': 'function_call'") == 1
    assert "around_item_id=snapshot" in str(replay)
    assert budget_history(replay, context_window=1024) is replay
    if size > 1024:
        assert "superseded" not in str(replay)
        assert "encrypted_content" not in str(replay)
    else:
        assert str(opaque) in str(replay)
    assert "omitted" not in str(items)


def test_large_snapshot_keeps_recent_exchange_and_excerpts() -> None:
    snapshot = [
        {"type": "compaction", "encrypted_content": "z" * 8000},
        {"type": "message", "role": "user", "content": "FIRST" + "a" * 8000 + "LAST"},
        {"type": "message", "role": "assistant", "content": "recent decision"},
    ]
    items: list[JsonObject] = [
        {"type": "compaction", "id": "local", "compacted_messages": snapshot}
    ]
    replay = budget_history(items, context_window=1024)
    assert "recent decision" in str(replay)
    assert "FIRST" in str(replay) and "LAST" in str(replay)
    assert "around_item_id=local" in str(replay)
    assert "encrypted_content" not in str(replay)
    assert budget_history(replay, context_window=1024) is replay


def test_large_turn_keeps_final_answer_and_reduces_nonessential_meta() -> None:
    items: list[JsonObject] = [
        {"type": "message", "role": "user", "item_id": "original", "content": "question"}
    ]
    items.extend(
        {"type": "message", "role": "assistant", "is_meta": True, "content": "progress"}
        for _ in range(500)
    )
    items.append({"type": "message", "role": "assistant", "content": "done"})
    replay = budget_history(items, context_window=1024)
    assert replay[0] is items[0] and replay[-1] is items[-1]
    assert budget_history(replay, context_window=1024) is replay


def test_text_snapshot_preserves_framing_and_intervening_message() -> None:
    items: list[JsonObject] = [
        {"type": "message", "id": "old", "role": "user", "content": "superseded"},
        {"type": "message", "role": "assistant", "content": "intervening"},
        {
            "type": "compaction",
            "id": "saved",
            "last_item_id": "old",
            "compacted_messages": [{"role": "user", "content": "start" + "x" * 8000}],
        },
    ]
    text = render_history(items, context_window=1024, prefix="START\n", suffix="\nEND")
    assert text.startswith("START\nUser: start")
    assert text.endswith("Assistant: intervening\nEND")
    assert "around_item_id=saved" in text
    assert "superseded" not in text
