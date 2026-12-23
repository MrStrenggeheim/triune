"""Persisted human-turn identity and native receipt provenance."""

import json
import uuid

import pytest

from omnigent.entities import ConversationItem
from omnigent.server.agent_user_turns import group_recorded_user_turns

_SESSION = "chat"


def _source(source, session=_SESSION):
    return uuid.uuid5(uuid.NAMESPACE_URL, f"omnigent-external-item:{session}:{source}").hex


def _item(item_id, response, data, item_type="message", **kwargs):
    return ConversationItem(
        id=item_id,
        response_id=response,
        type=item_type,
        status="completed",
        created_at=1,
        data=data,
        **kwargs,
    )


def _human(item_id, response, text="Human question", **data):
    return _item(
        item_id,
        response,
        {
            "role": "user",
            "user_authored": True,
            "content": [{"type": "input_text", "text": text}],
            **data,
        },
    )


def _assistant(item_id, response):
    return _item(
        item_id,
        response,
        {"role": "assistant", "agent": "codex-native-ui", "content": [], "phase": "final_answer"},
    )


def _wake(item_id, response, session=_SESSION):
    return _human(
        item_id,
        response,
        "INTERNAL RESULT",
        user_authored=False,
        communication={
            "kind": "system",
            "message_id": item_id,
            "destination_conversation_id": session,
        },
    )


def _call(response, source=None, **data):
    return _item(
        f"call-{response}",
        response,
        {
            "agent": "codex-native-ui",
            "name": "turn_diff",
            "call_id": f"codex_turn_diff_{response.removeprefix('codex_')}",
            "arguments": json.dumps({"initiating_source_id": source} if source else {}),
            **data,
        },
        "function_call",
    )


def _output(response, output="patch"):
    return _item(
        f"out-{response}",
        response,
        {"call_id": f"codex_turn_diff_{response.removeprefix('codex_')}", "output": output},
        "function_call_output",
    )


def _edit(item_id, response):
    return _item(
        item_id,
        response,
        {"agent": "codex-native-ui", "name": "apply_patch", "call_id": item_id, "arguments": "{}"},
        "function_call",
    )


def _group(*chronological):
    return group_recorded_user_turns(list(reversed(chronological)), _SESSION)


def _ids(group, prompt):
    return [item.id for item in group.members[prompt]]


def test_prompts_without_captures_are_listed_and_text_is_from_human_only():
    human = _human(
        "first",
        "r1",
        content=[
            {"type": "input_text", "text": "[Attached: /secret/path]\n Fix\n  tests."},
            {"type": "input_file", "text": "SECRET FILE CONTENT"},
            {"type": "output_text", "text": "SECRET OUTPUT"},
        ],
    )
    attachment = _human("second", "r2", content=[{"type": "input_image", "url": "private"}])
    group = _group(human, _assistant("reply", "r1"), attachment)
    assert [row["id"] for row in group.turns] == ["second", "first"]
    assert group.turns[0]["initiating_message"] == {
        "item_id": "second",
        "excerpt": "Attachment-only prompt",
        "text": "",
    }
    assert group.turns[1]["initiating_message"] == {
        "item_id": "first",
        "excerpt": "Fix tests.",
        "text": " Fix\n  tests.",
    }
    assert group.turns[1]["finished"] and not group.turns[1]["has_changes"]
    assert not group.turns[0]["finished"] and not group.turns[0]["has_changes"]
    assert group.members == {"second": [], "first": []}
    assert all(row["id"] not in row["label"] for row in group.turns)


def test_latest_twenty_prompts_only_and_old_response_not_reassigned():
    humans = [_human(f"p{i}", f"r{i}") for i in range(22)]
    group = _group(*humans, _call("r0"), _output("r0"))
    assert [row["id"] for row in group.turns] == [f"p{i}" for i in range(21, 1, -1)]
    assert "r0" not in group.aliases
    assert all(not members for members in group.members.values())


def test_late_output_and_apply_patch_remain_with_original_response():
    group = _group(
        _human("p1", "codex_first"),
        _edit("edit", "codex_first"),
        _call("codex_first"),
        _human("p2", "codex_second"),
        _call("codex_second"),
        _output("codex_second", ""),
        _output("codex_first"),
        _edit("late-edit", "codex_first"),
    )
    assert group.aliases == {"codex_first": "p1", "codex_second": "p2"}
    assert _ids(group, "p1") == ["edit", "call-codex_first", "out-codex_first", "late-edit"]
    assert _ids(group, "p2") == ["call-codex_second", "out-codex_second"]
    assert group.turns[0]["finished"] and not group.turns[0]["has_changes"]
    assert group.turns[1]["finished"] and group.turns[1]["has_changes"]


def test_structural_wakes_continue_but_never_become_human_prompts():
    wake = _wake(_source("wake"), "codex_resume")
    group = _group(
        _human("p", "r"),
        _human("meta", "r", "INJECTED", is_meta=True),
        _human("legacy", "r", "[System: timer t fired]", user_authored=False),
        wake,
        _call("codex_resume", "wake"),
        _output("codex_resume"),
    )
    assert [row["id"] for row in group.turns] == ["p"]
    assert group.aliases["codex_resume"] == "p"
    assert _ids(group, "p") == ["call-codex_resume", "out-codex_resume"]
    assert group.turns[0]["initiating_message"]["excerpt"] == "Human question"


def test_explicit_pointer_to_genuine_prompt_can_link_different_response():
    prompt = _human(_source("original"), "server-request")
    group = _group(prompt, _call("codex_resume", "original"), _output("codex_resume"))
    assert group.aliases == {"server-request": prompt.id, "codex_resume": prompt.id}
    assert _ids(group, prompt.id) == ["call-codex_resume", "out-codex_resume"]


@pytest.mark.parametrize("source", ["old-prompt", "unknown", "other-session"])
def test_conflicting_or_unknown_pointer_does_not_cross_human_boundary(source):
    first = _human(_source("old-prompt"), "old")
    second = _human(_source("other-session", "different"), "new")
    group = _group(first, second, _call("codex_resume", source), _output("codex_resume"))
    assert "codex_resume" not in group.aliases
    assert all(not members for members in group.members.values())


def test_pointer_to_wrong_session_wake_is_not_an_anchor():
    group = _group(
        _human("p", "r"),
        _wake(_source("wake"), "codex_resume", "different"),
        _call("codex_resume", "wake"),
        _output("codex_resume"),
    )
    assert "codex_resume" not in group.aliases
    assert not group.members["p"]


def test_shared_response_never_assigns_whole_capture_to_one_steering_prompt():
    group = _group(
        _human(_source("first"), "codex_shared"),
        _edit("edit1", "codex_shared"),
        _human("second", "codex_shared"),
        _edit("edit2", "codex_shared"),
        _call("codex_shared", "first"),
        _output("codex_shared"),
    )
    assert len(group.turns) == 2
    assert "codex_shared" not in group.aliases
    assert all(not members for members in group.members.values())


def test_positional_read_pointer_requires_same_session_call_and_direct_prompt():
    response = "codex_turn"
    prompt = _human(_source("thread:turn:live"), response)
    call = _call(response, "thread:turn:item-1").model_copy(
        update={"id": _source("thread:turn:turn-diff:call")}
    )
    assert _group(prompt, call, _output(response)).turns[0]["has_changes"]
    for invalid in (
        call.model_copy(update={"id": _source("thread:turn:turn-diff:call", "other")}),
        _call(response, "thread:other:item-1").model_copy(update={"id": call.id}),
        _call(response, "thread:turn:unknown").model_copy(update={"id": call.id}),
    ):
        assert not _group(prompt, invalid, _output(response)).aliases
    unrelated = _human("other", "previous")
    group = _group(unrelated, _assistant("answer", response), call, _output(response))
    assert not group.members[unrelated.id]


def test_submission_alias_cannot_select_another_prompt_or_a_shared_submission():
    first = _human("old", "first", input_stable_id="duplicate")
    second = _human("new", "second", input_stable_id="duplicate")
    collision = _human("other", "third", input_stable_id="old")
    uncertain = _human("pending", "fourth", input_stable_id="pending-id", user_authored=False)
    group = _group(first, second, collision, uncertain)
    assert group.input_aliases == {}


def test_shared_response_requires_trustworthy_inputs_and_a_paired_capture():
    response = "codex_shared"
    first = _human(_source("first"), response)
    second = _human("second", response)
    call = _call(response, "first")
    receipt = _output(response)
    for items in (
        [first, second, call],
        [first, second, _call(response, "unknown"), receipt],
        [first, second, _human("unknown", response, user_authored=False), call, receipt],
        [first, second, _wake("foreign", response, "other"), call, receipt],
        [first, second, call, receipt, _output(response, "conflict")],
    ):
        group = group_recorded_user_turns(items[::-1], _SESSION, requested={response})
        assert response not in group.members


def test_orphan_receipt_and_non_native_lookalike_not_attributed():
    group = _group(
        _human("p", "r"),
        _call("codex_orphan"),
        _output("codex_orphan"),
        _output("r"),
        _call("r", agent="untrusted"),
    )
    assert "codex_orphan" not in group.aliases
    assert not group.members["p"]


def test_overlap_preserves_call_order_and_pairs_late_outputs():
    group = _group(
        _human("p", "r"),
        _wake("w1", "codex_a"),
        _edit("edit-a", "codex_a"),
        _wake("w2", "codex_b"),
        _edit("edit-b", "codex_b"),
        _call("codex_b"),
        _call("codex_a"),
        _output("codex_a"),
        _output("codex_b"),
    )
    assert _ids(group, "p") == [
        "edit-a",
        "edit-b",
        "call-codex_b",
        "out-codex_b",
        "call-codex_a",
        "out-codex_a",
    ]
    assert group.overlapping_responses == {"codex_a", "codex_b"}


def test_late_output_alone_does_not_make_sibling_responses_overlap():
    group = _group(
        _human("p", "r"),
        _wake("w1", "codex_a"),
        _call("codex_a"),
        _wake("w2", "codex_b"),
        _call("codex_b"),
        _output("codex_b"),
        _output("codex_a"),
    )
    assert _ids(group, "p") == [
        "call-codex_a",
        "out-codex_a",
        "call-codex_b",
        "out-codex_b",
    ]
    assert not group.overlapping_responses


def test_positions_override_arrival_and_preserve_bounded_utf8_text():
    text = "é" * 3000
    first = _human("p1", "r1", text).model_copy(update={"position": 1})
    second = _human("p2", "r2").model_copy(update={"position": 3})
    call = _call("r1").model_copy(update={"position": 2})
    output = _output("r1").model_copy(update={"position": 4})
    group = group_recorded_user_turns([first, output, second, call], _SESSION)
    assert [row["id"] for row in group.turns] == ["p2", "p1"]
    assert len(group.turns[1]["initiating_message"]["text"].encode()) == 4096
    assert group.turns[1]["initiating_message"]["excerpt"].endswith("…")
    assert _ids(group, "p1") == ["call-r1", "out-r1"]


def test_trusted_human_literal_system_text_and_missing_content():
    group = _group(
        _human("literal", "r1", "[System: quoted phrase]", user_authored=True),
        _human("empty", "r2", content=[]),
    )
    assert [row["id"] for row in group.turns] == ["empty", "literal"]
    assert group.turns[0]["initiating_message"]["excerpt"] == "User prompt (no text)"
    assert group.turns[1]["initiating_message"]["excerpt"] == "[System: quoted phrase]"


def test_overlapping_human_intervals_keep_ownership_and_flag_ordering_uncertainty():
    group = _group(
        _human("first", "codex_a"),
        _edit("edit-a", "codex_a"),
        _human("second", "codex_b"),
        _call("codex_b"),
        _call("codex_a"),
        _output("codex_a"),
        _output("codex_b"),
    )
    assert _ids(group, "first") == ["edit-a", "call-codex_a", "out-codex_a"]
    assert _ids(group, "second") == ["call-codex_b", "out-codex_b"]
    assert group.overlapping_responses == {"codex_a", "codex_b"}


def test_foreign_wake_cannot_become_continuation_via_assistant_output():
    group = _group(
        _human("p", "r"),
        _wake("foreign", "codex_resume", "other-session"),
        _assistant("reply", "codex_resume"),
        _call("codex_resume"),
        _output("codex_resume"),
    )
    assert "codex_resume" not in group.aliases
    assert not group.members["p"]


def test_conflicting_call_identity_and_conflicting_receipt_are_not_changes():
    first = _call("r1")
    conflicting_call = first.model_copy(
        update={"id": "other-call", "data": first.data.model_copy(update={"agent": "unrelated"})}
    )
    duplicate_output = _output("r2", "other patch").model_copy(update={"id": "other-output"})
    group = _group(
        _human("p1", "r1"),
        first,
        conflicting_call,
        _output("r1"),
        _human("p2", "r2"),
        _call("r2"),
        _output("r2"),
        duplicate_output,
    )
    assert not group.members["p1"]
    assert _ids(group, "p2") == ["call-r2", "out-r2", "other-output"]
    assert all(not row["has_changes"] for row in group.turns)


def test_unconfirmed_user_is_ownership_barrier_not_prompt_or_wake():
    unknown = _human("unconfirmed", "unknown-response", user_authored=False)
    group = _group(
        _human("first", "r1"),
        _call("r1"),
        unknown,
        _assistant("unknown-reply", "unknown-response"),
        _call("unknown-response"),
        _output("unknown-response"),
        _wake("wake", "codex_resume"),
        _call("codex_resume"),
        _output("codex_resume"),
        _output("r1"),  # A paired late receipt still has its original owner.
        _human("next", "r2"),
        _call("r2"),
        _output("r2"),
    )
    assert [row["id"] for row in group.turns] == ["next", "first"]
    assert group.aliases == {"r1": "first", "r2": "next"}
    assert _ids(group, "first") == ["call-r1", "out-r1"]
    assert _ids(group, "next") == ["call-r2", "out-r2"]


def test_unconfirmed_user_sharing_response_invalidates_aggregate():
    group = _group(
        _human("first", "codex_shared"),
        _edit("before", "codex_shared"),
        _human("unconfirmed", "codex_shared", user_authored=False),
        _call("codex_shared"),
        _output("codex_shared"),
    )
    assert [row["id"] for row in group.turns] == ["first"]
    assert "codex_shared" not in group.aliases
    assert not group.members["first"]


@pytest.mark.parametrize(
    "text",
    [
        "[System: timer timer-id fired]",
        "[Request interrupted by user]",
        "<task-notification><task-id>task-id</task-id></task-notification>",
    ],
)
def test_legacy_recognized_wakes_continue_without_becoming_barriers(text):
    group = _group(
        _human("p", "r"),
        _human("legacy", "codex_resume", text, user_authored=False),
        _call("codex_resume"),
        _output("codex_resume"),
    )
    assert [row["id"] for row in group.turns] == ["p"]
    assert _ids(group, "p") == ["call-codex_resume", "out-codex_resume"]


def test_authenticated_account_does_not_establish_human_authorship():
    unknown = _human("unknown", "r", user_authored=False).model_copy(
        update={"created_by": "runner-account"}
    )
    group = _group(unknown, _call("r"), _output("r"))
    assert not group.turns and not group.aliases and not group.members
