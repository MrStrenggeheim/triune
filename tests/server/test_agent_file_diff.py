# Modified for Triune.
"""Recorded turn diffs remain distinct from current files and older turns."""

import json
import os
import uuid

import pytest

from triune.entities import ConversationItem
from triune.server.agent_file_diff import (
    recorded_agent_changes,
    recorded_turn_file_diff,
    with_turn_initiating_messages,
)


def _turn(response: str, patch: str) -> list[ConversationItem]:
    call = f"codex_turn_diff_{response}"
    return [
        ConversationItem(
            id=f"out_{response}",
            type="function_call_output",
            status="completed",
            response_id=response,
            created_at=1,
            data={"call_id": call, "output": patch},
        ),
        ConversationItem(
            id=f"call_{response}",
            type="function_call",
            status="completed",
            response_id=response,
            created_at=1,
            data={"agent": "codex", "name": "turn_diff", "call_id": call, "arguments": "{}"},
        ),
    ]


def test_native_capture_resolves_only_corroborated_paths_in_its_response():
    root = "/tmp/capture"
    response = "codex_create"
    patch = (
        "diff --git a/capture/test.md b/capture/test.md\n--- /dev/null\n"
        "+++ b/capture/test.md\n@@ -0,0 +1 @@\n+# Test\n"
    )
    items = _turn(response, patch)

    def native_edit(turn: str, path: str) -> ConversationItem:
        return ConversationItem(
            id=f"file-{turn}-{path}",
            type="function_call",
            status="completed",
            response_id=turn,
            created_at=1,
            data={
                "agent": "codex-native-ui",
                "name": "apply_patch",
                "call_id": "edit",
                "arguments": json.dumps({"changes": [{"path": path, "kind": {"type": "add"}}]}),
            },
        )

    items.append(native_edit("codex_other", root + "/capture/test.md"))
    items.append(native_edit(response, root + "/test.md"))
    result = recorded_agent_changes(items, "", root, turn_id=response)
    assert [(row["path"], row["status"]) for row in result["data"]] == [("test.md", "created")]
    assert recorded_turn_file_diff(items, "test.md", root, response)["patch"] == patch
    assert recorded_turn_file_diff(items, "capture/test.md", root, response) is None
    items.append(native_edit(response, root + "/capture/test.md"))
    assert recorded_agent_changes(items, "", root, turn_id=response)["data"] == []


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-cc17ef92db336d"
)
def test_recorded_patch_selects_one_file_and_preserves_turn_identity() -> None:
    first = "diff --git a/a.txt b/a.txt\n--- a/a.txt\n+++ b/a.txt\n@@ -1 +1 @@\n-old\n+new\n"
    second = (
        "diff --git a/b.txt b/b.txt\n--- a/b.txt\n+++ b/b.txt\n@@ -1 +1 @@\n-other\n+changed\n"
    )
    record = recorded_turn_file_diff(_turn("turn2", first + second), "a.txt", "/workspace")
    assert record is not None
    assert record["patch"] == first
    assert record["turn_id"] == "turn2"
    assert record["before"] is record["after"] is None
    assert recorded_turn_file_diff(_turn("turn2", second), "a.txt", "/workspace") is None


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-af0956c898d16b"
)
def test_newer_turn_without_patch_does_not_reuse_an_older_turn() -> None:
    old = _turn("old", "diff --git a/a b/a\n--- a/a\n+++ b/a\n@@ -1 +1 @@\n-a\n+b\n")
    newer = ConversationItem(
        id="newcall",
        type="function_call",
        status="completed",
        response_id="new",
        created_at=2,
        data={
            "agent": "codex",
            "name": "commandExecution",
            "call_id": "newcall",
            "arguments": "{}",
        },
    )
    assert recorded_turn_file_diff([newer, *old], "a", "/workspace") is None


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-9f391f78d0384c"
)
def test_quoted_paths_work_and_hunk_content_is_not_a_header() -> None:
    patch = (
        'diff --git "a/with space.txt" "b/with space.txt"\n'
        '--- "a/with space.txt"\n+++ "b/with space.txt"\n'
        "@@ -1 +1 @@\n--- other.txt\n+after\n"
    )
    record = recorded_turn_file_diff(_turn("t", patch), "/workspace/with space.txt", "/workspace")
    assert record is not None and record["patch"] == patch
    assert recorded_turn_file_diff(_turn("t", patch), "other.txt", "/workspace") is None


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-AUDIT-20261203-140"
)
def test_new_user_turn_does_not_display_the_previous_patch() -> None:
    user = ConversationItem(
        id="new-user",
        type="message",
        status="completed",
        response_id="request",
        created_at=2,
        data={"role": "user", "content": [{"type": "input_text", "text": "Next"}]},
    )
    old = _turn("old", "diff --git a/a b/a\n--- a/a\n+++ b/a\n@@ -1 +1 @@\n-a\n+b\n")
    assert recorded_turn_file_diff([user, *old], "a", "/workspace") is None


def test_rename_only_patch_remains_available_for_the_new_path() -> None:
    patch = (
        "diff --git a/old.txt b/new.txt\nsimilarity index 100%\n"
        "rename from old.txt\nrename to new.txt\n"
    )
    result = recorded_turn_file_diff(_turn("t", patch), "new.txt", "/workspace")
    assert result is not None and result["patch"] == patch


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-36e9d97dac9440"
)
def test_persisted_choices_scope_and_explicit_previous_turn_selection() -> None:
    from triune.server.agent_file_diff import recorded_agent_changes

    old_patch = (
        "diff --git a/inside/a b/inside/a\n--- a/inside/a\n+++ b/inside/a\n"
        "@@ -1 +1 @@\n-old\n+new\n"
    )
    new_patch = (
        "diff --git a/outside/b b/outside/b\n--- a/outside/b\n+++ /dev/null\n"
        "@@ -1 +0,0 @@\n-gone\n"
    )
    items = [*_turn("new", new_patch), *_turn("old", old_patch)]
    latest = recorded_agent_changes(items, "inside", "/workspace")
    assert latest["source"] == "agent" and latest["data"] == []
    assert [turn["id"] for turn in latest["turns"]] == ["new", "old"]
    assert all(turn["finished"] for turn in latest["turns"])
    selected = recorded_agent_changes(items, "inside", "/workspace", turn_id="old")
    assert [row["path"] for row in selected["data"]] == ["inside/a"]
    assert selected["data"][0]["lines_added"] == selected["data"][0]["lines_removed"] == 1
    assert recorded_turn_file_diff(items, "inside/a", "/workspace", "old")["patch"] == old_patch
    assert recorded_turn_file_diff(items, "inside/a", "/workspace", "new") is None
    assert recorded_agent_changes(items, "inside", "/workspace", turn_id="current")["data"] == []
    assert recorded_agent_changes([], "", "/workspace")["warning"] is None


def test_persisted_history_pagination_is_bounded_and_follows_descending_cursor() -> None:
    from types import SimpleNamespace

    from triune.server.agent_file_diff import read_recorded_turn_items

    class Store:
        def __init__(self):
            self.calls = []

        def list_items(self, session_id, *, limit, after, order):
            self.calls.append((session_id, limit, after, order))
            number = len(self.calls)
            return SimpleNamespace(
                data=_turn(str(number), "patch"), has_more=True, last_id=str(number)
            )

    store = Store()
    items, truncated = read_recorded_turn_items(store, "session")
    assert truncated and len(store.calls) == 8 and len(items) == 16
    assert store.calls[0] == ("session", 512, None, "desc")
    assert store.calls[-1] == ("session", 512, "7", "desc")


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-a20013fd5629af"
)
def test_recorded_turns_stop_at_the_workspace_boundary_without_relabeling_old_patches():
    from types import SimpleNamespace

    from triune.server.agent_file_diff import read_recorded_turn_items, recorded_agent_changes

    patch = (
        "diff --git a/same.txt b/same.txt\n--- a/same.txt\n+++ b/same.txt\n"
        "@@ -1 +1 @@\n-old\n+new\n"
    )
    current = _turn("current-root", patch)
    boundary = _turn("old-root", patch)
    store = SimpleNamespace(
        list_items=lambda *_args, **_kwargs: SimpleNamespace(
            data=[*current, *boundary], has_more=False, last_id=boundary[-1].id
        )
    )
    items, truncated = read_recorded_turn_items(store, "chat", after_item_id=boundary[0].id)
    assert items == current
    assert truncated is False
    changes = recorded_agent_changes(items, "", "/new-root", "session")
    assert changes["turns"] == changes["data"] == []  # No human prompt in the new workspace yet.
    assert recorded_turn_file_diff(items, "same.txt", "/new-root", "old-root") is None


def test_chat_does_not_infer_agent_files_from_an_arbitrary_tool_or_shell_output():
    patch = "diff --git a/a b/a\n--- /dev/null\n+++ b/a\n@@ -0,0 +1 @@\n+one\n"
    output, call = _turn("one", patch)
    for data in [
        call.data.model_copy(update={"agent": "unrelated"}),
        call.data.model_copy(update={"name": "shell"}),
        call.data.model_copy(update={"call_id": "unrelated-call"}),
    ]:
        fake = call.model_copy(update={"data": data})
        paired = output.model_copy(
            update={"data": output.data.model_copy(update={"call_id": data.call_id})}
        )
        result = recorded_agent_changes(
            [paired, fake, _input("prompt", "one", "Inspect")], "", "/root", baseline="session"
        )
        assert result["data"] == [] and result["coverage"] == "unavailable"
    conflict = output.model_copy(
        update={"data": output.data.model_copy(update={"output": patch + "extra"})}
    )
    result = recorded_agent_changes(
        [conflict, output, call, _input("prompt", "one", "Inspect")],
        "",
        "/root",
        baseline="session",
    )
    assert result["data"] == [] and result["coverage"] == "partial"


def _input(item_id: str, response_id: str, text: str) -> ConversationItem:
    return ConversationItem(
        id=item_id,
        type="message",
        status="completed",
        response_id=response_id,
        created_at=1,
        data={
            "role": "user",
            "user_authored": True,
            "content": [{"type": "input_text", "text": text}],
        },
    )


def test_capture_item_id_resolves_only_visible_transcript_input():
    turns = [{"id": "capture", "initiating_item_id": "initial"}, {"id": "legacy"}]
    transcript = [
        _input("nearby", "different", "Never use nearby text"),
        _input("initial", "server-request", "  Fix\n the tests.  "),
    ]
    assert with_turn_initiating_messages(turns, transcript, "chat") == [
        {
            "id": "capture",
            "initiating_message": {"item_id": "initial", "excerpt": "Fix the tests."},
        },
        {"id": "legacy"},
    ]
    assert with_turn_initiating_messages(turns, transcript[:1], "chat") == [
        {"id": "capture"},
        {"id": "legacy"},
    ]


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-c9c9deba8f61c4"
)
def test_native_capture_resolves_explicit_input_and_ignores_same_response_steering():
    response_id = "codex_turn"
    source_id = "thread:turn:source"
    native_item_id = uuid.uuid5(uuid.NAMESPACE_URL, f"triune-external-item:chat:{source_id}").hex
    pointer = _turn(response_id, "patch")[1]
    pointer.data = pointer.data.model_copy(
        update={
            "agent": "codex-native-ui",
            "arguments": json.dumps({"initiating_source_id": source_id}),
        }
    )
    turns = [{"id": response_id}]
    steering = _input("steering", response_id, "Steer later")
    initial = _input(native_item_id, response_id, "Start editing " + "a" * 170)
    assert with_turn_initiating_messages(turns, [pointer, steering, initial], "chat") == [
        {
            "id": response_id,
            "initiating_message": {
                "item_id": native_item_id,
                "excerpt": "Start editing " + "a" * 145 + "…",
            },
        }
    ]
    wrong_turn = initial.model_copy(update={"response_id": "codex_other"})
    assert with_turn_initiating_messages(turns, [pointer, steering, wrong_turn], "chat") == turns
    assert with_turn_initiating_messages(turns, [steering, initial], "chat") == turns
