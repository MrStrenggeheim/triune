# Modified for Triune.

"""Unit test for pin-key stripping in child-session summaries.

``_child_session_summary_from_conversation`` builds a ``ChildSessionSummary``
for a sub-agent row. Every other serialization path collapses per-user pin keys
via ``_labels_for_viewer``; this one must at least strip them so a shared
child's summary can never expose another viewer's ``triune.pinned.<user>``
key. Child sessions aren't pinnable, so there's nothing to surface — just the
strip.
"""

from __future__ import annotations

from triune.entities import Conversation
from triune.server.routes._sessions.helpers import (
    _child_session_summary_from_conversation,
)
from triune.stores.conversation_store import pinned_label_key


def _child(labels: dict[str, str]) -> Conversation:
    """A minimal sub-agent conversation carrying the given labels."""
    return Conversation(
        id="conv_child",
        created_at=100,
        updated_at=200,
        root_conversation_id="conv_parent",
        title="tool:child-task",
        agent_id="ag_test",
        labels=labels,
    )


def test_child_summary_strips_per_user_pin_keys() -> None:
    """A per-user pin key on a child row must not leak into its summary."""
    conv = _child(
        {
            pinned_label_key("alice@example.com"): "1721760000000",
            pinned_label_key("bob@example.com"): "1721760001000",
            "triune_project": "Moonshot",
        }
    )
    summary = _child_session_summary_from_conversation(conv, "conv_parent", None)
    # No pin key of any kind survives — not the canonical one, not a per-user one.
    assert not any(k.startswith("triune.pinned") for k in summary.labels)
    # Unrelated labels are preserved.
    assert summary.labels.get("triune_project") == "Moonshot"


def test_native_child_summary_separates_name_from_task_and_dispatch() -> None:
    conv = _child(
        {
            "triune.wrapper": "codex-native-ui-subagent",
            "triune.codex_native.agent_nickname": "Curie",
            "triune.codex_native.agent_role": "worker",
            "triune.codex_native.prompt": "Inspect the original task",
            "triune.codex_native.collab_tool_call_id": "dispatch-1",
        }
    )
    conv.kind = "sub_agent"
    summary = _child_session_summary_from_conversation(conv, "conv_parent", None)
    assert summary.agent_name == "Curie"
    assert summary.task_summary is None
    assert summary.last_message_preview == "Instruction: Inspect the original task"
    assert summary.current_task_id == "dispatch-1"
    assert summary.labels["triune.codex_native.prompt"] == "Inspect the original task"

    conv.labels["triune.codex_native.prompt"] = "Task inspection\n\nInspect the original task"
    titled = _child_session_summary_from_conversation(conv, "conv_parent", None)
    assert titled.task_summary == "Task inspection"
    assert titled.agent_name == "Curie"
    assert titled.current_task_id == "dispatch-1"


def test_child_summary_prefers_captured_identity_over_latest_task_labels() -> None:
    conv = _child(
        {
            "triune.wrapper": "codex-native-ui-subagent",
            "triune.codex_native.task_name": "follow_up",
            "triune.codex_native.collab_tool_call_id": "steering-call",
            "triune.subagent.dispatch_id": "original-dispatch",
            "triune.subagent.task_summary": "Dispatch title",
            "triune.subagent.card_summary": "Original task title",
        }
    )
    conv.kind = "sub_agent"
    conv.task_summary = "Follow-up instruction"
    summary = _child_session_summary_from_conversation(conv, "conv_parent", None)
    assert summary.task_summary == "Original task title"
    assert summary.current_task_id == "original-dispatch"

    del conv.labels["triune.subagent.card_summary"]
    fallback = _child_session_summary_from_conversation(conv, "conv_parent", None)
    assert fallback.task_summary == "Follow-up instruction"
    assert fallback.current_task_id == "original-dispatch"

    conv.task_summary = None
    dispatch = _child_session_summary_from_conversation(conv, "conv_parent", None)
    assert dispatch.task_summary == "Dispatch title"
    assert dispatch.current_task_id == "original-dispatch"
