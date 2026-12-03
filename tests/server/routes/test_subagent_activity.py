# Modified for Triune.

"""Lifecycle notices remain named, ordered, and idempotent across native delivery races."""

import asyncio
import os
from concurrent.futures import ThreadPoolExecutor
from contextlib import nullcontext
from dataclasses import replace
from pathlib import Path
from threading import Event
from typing import Any
from unittest.mock import Mock

import pytest
from sqlalchemy import Select, event
from sqlalchemy.dialects import postgresql

from omnigent.db.db_models import workspace_scope
from omnigent.entities import MessageData, NewConversationItem
from omnigent.native.child_metadata import child_metadata, display_task_summary
from omnigent.server.routes._sessions.orchestration import (
    _persist_external_conversation_item,
    _persist_external_conversation_items,
)
from omnigent.server.schemas import SessionEventInput
from omnigent.server.subagent_activity import delegation_message_item, record_subagent_activity
from omnigent.stores.conversation_store.sqlalchemy_store import SqlAlchemyConversationStore


@pytest.fixture(params=["codex", "claude"])
def native_rebind(request: pytest.FixtureRequest):
    """Exercise each explicit API through the existing identity/transaction scenarios."""
    native = request.param
    wrapper, id_label, id_argument = (
        ("codex-native-ui-subagent", "omnigent.codex_native.subagent_thread_id", "thread_id")
        if native == "codex"
        else (
            "claude-code-native-ui-subagent",
            "omnigent.claude_native.subagent_id",
            "subagent_id",
        )
    )

    def rebind(store, child_id, **kwargs):
        return getattr(store, f"rebind_{native}_native_child_runner")(
            child_id, **{id_argument: "thread-child"}, **kwargs
        )

    return {"omnigent.wrapper": wrapper, id_label: "thread-child"}, id_label, rebind


@pytest.mark.parametrize("split", [False, True], ids=["shared", "split"])
@pytest.mark.parametrize(
    "change",
    [
        "none",
        "parent-runner",
        "child-runner",
        "null-child",
        "null-child-race",
        "parent",
        "thread",
        "wrapper",
        "side-chat",
        "kind",
        "host",
        "side-chat-label",
        "tenant",
        "legacy-unbound",
        "legacy-bound-child",
    ],
)
def test_native_child_rebind_compares_fresh_identity_and_both_bindings(
    db_uri: str, tmp_path: Path, split: bool, change: str, native_rebind
) -> None:
    labels, native_id_label, rebind = native_rebind
    store = SqlAlchemyConversationStore(
        db_uri, f"sqlite:///{tmp_path}/conversations.db" if split else None
    )
    parent = store.create_conversation(runner_id="runner-b")
    child = store.create_conversation(
        kind="default" if change == "kind" else "sub_agent",
        parent_conversation_id=parent.id,
        runner_id="runner-a",
        labels=labels,
        host_id="1" * 32 if change == "host" else None,
        workspace="/workspace" if change == "host" else None,
    )
    expected_runner = child.runner_id
    if change == "parent-runner":
        store.replace_runner_id(parent.id, "runner-c")
    elif change == "child-runner":
        store.replace_runner_id(child.id, "runner-c")
    elif change == "null-child":
        store.clear_runner_id(child.id)
        expected_runner = None
    elif change == "null-child-race":
        expected_runner = None
        store.replace_runner_id(child.id, "runner-c")
    elif change == "parent":
        parent = store.create_conversation(runner_id="runner-b")
    elif change == "thread":
        store.set_labels(child.id, {native_id_label: "other-thread"})
    elif change == "wrapper":
        store.set_labels(
            child.id,
            {
                "omnigent.wrapper": "codex-native-ui-subagent"
                if labels["omnigent.wrapper"].startswith("claude")
                else "claude-code-native-ui-subagent"
            },
        )
    elif change == "side-chat":
        store.set_labels(child.id, {"omnigent.codex_native.agent_nickname": "Side chat"})
    elif change == "side-chat-label":
        store.set_labels(child.id, {"omnigent.side_chat": "1"})
    elif change.startswith("legacy"):
        store.clear_runner_id(parent.id)
        if change == "legacy-unbound":
            store.clear_runner_id(child.id)
            expected_runner = None
    before = store.get_conversation(child.id)
    assert before is not None
    with workspace_scope(42) if change == "tenant" else nullcontext():
        accepted = rebind(
            store,
            child.id,
            parent_id=parent.id,
            authenticated_runner_id=None if change.startswith("legacy") else "runner-b",
            expected_child_runner_id=expected_runner,
        )
    assert accepted is (change in {"none", "null-child", "legacy-unbound"})
    assert store.get_conversation(child.id) == (
        replace(before, runner_id="runner-b")
        if accepted and change != "legacy-unbound"
        else before
    )


@pytest.mark.parametrize("split", [False, True], ids=["shared", "split"])
@pytest.mark.parametrize("contender_target", ["parent", "child"])
def test_native_child_rebind_holds_parent_binding_until_commit(
    db_uri: str, tmp_path: Path, split: bool, native_rebind, contender_target: str
) -> None:
    labels, _native_id_label, rebind = native_rebind
    store = SqlAlchemyConversationStore(
        db_uri, f"sqlite:///{tmp_path}/conversations.db" if split else None
    )
    parent = store.create_conversation(runner_id="runner-b")
    child = store.create_conversation(
        kind="sub_agent",
        parent_conversation_id=parent.id,
        runner_id="runner-a",
        labels=labels,
    )
    binding_read, release, contender_started = Event(), Event(), Event()

    def hold_binding_read(conn, cursor, statement, parameters, context, executemany):
        if "FROM omnigent_conversation_metadata" in statement and not binding_read.is_set():
            binding_read.set()
            assert release.wait(5), "binding transaction was not released"

    def observe_contender(conn, cursor, statement, parameters, context, executemany):
        if binding_read.is_set() and statement == "BEGIN IMMEDIATE":
            contender_started.set()

    event.listen(store._engine, "after_cursor_execute", hold_binding_read)
    event.listen(store._engine, "before_cursor_execute", observe_contender)
    try:
        with ThreadPoolExecutor(max_workers=2) as pool:
            repair = pool.submit(
                rebind,
                store,
                child.id,
                parent_id=parent.id,
                authenticated_runner_id="runner-b",
                expected_child_runner_id="runner-a",
            )
            try:
                assert binding_read.wait(5)
                contender = pool.submit(
                    store.replace_runner_id,
                    parent.id if contender_target == "parent" else child.id,
                    "runner-c",
                )
                assert contender_started.wait(5)
                assert not contender.done()
            finally:
                release.set()
            assert repair.result(timeout=5)
            assert contender.result(timeout=5).runner_id == "runner-c"
    finally:
        release.set()
        event.remove(store._engine, "after_cursor_execute", hold_binding_read)
        event.remove(store._engine, "before_cursor_execute", observe_contender)
    assert store.get_conversation(child.id).runner_id == (
        "runner-b" if contender_target == "parent" else "runner-c"
    )


@pytest.mark.parametrize("split", [False, True], ids=["shared", "split"])
@pytest.mark.parametrize("writer", ["side-chat", "nickname", "native-id", "delete"])
@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-1fddbc0d4e2c56"
)
def test_native_child_identity_writer_waits_for_binding_commit(
    db_uri: str, tmp_path: Path, split: bool, writer: str, native_rebind
) -> None:
    labels, native_id_label, rebind = native_rebind
    store = SqlAlchemyConversationStore(
        db_uri, f"sqlite:///{tmp_path}/conversations.db" if split else None
    )
    parent = store.create_conversation(runner_id="runner-b")
    child = store.create_conversation(
        kind="sub_agent",
        parent_conversation_id=parent.id,
        runner_id="runner-a",
        labels=labels,
    )
    binding_read, release, writer_started = Event(), Event(), Event()
    key = (
        native_id_label
        if writer == "native-id"
        else "omnigent.side_chat"
        if writer == "side-chat"
        else "omnigent.codex_native.agent_nickname"
    )

    def hold_binding(conn, cursor, statement, parameters, context, executemany):
        if "FROM omnigent_conversation_metadata" in statement and not binding_read.is_set():
            binding_read.set()
            assert release.wait(5)

    def observe_writer(conn, cursor, statement, parameters, context, executemany):
        if binding_read.is_set() and statement == "BEGIN IMMEDIATE":
            writer_started.set()

    def write_identity():
        if writer == "delete":
            return asyncio.run(store.delete_conversation(child.id))
        store.set_labels(child.id, {key: "1" if writer == "side-chat" else "Side chat"})
        return True

    event.listen(store._engine, "after_cursor_execute", hold_binding)
    event.listen(store._conv_engine, "before_cursor_execute", observe_writer)
    try:
        with ThreadPoolExecutor(max_workers=2) as pool:
            repair = pool.submit(
                rebind,
                store,
                child.id,
                parent_id=parent.id,
                authenticated_runner_id="runner-b",
                expected_child_runner_id="runner-a",
            )
            try:
                assert binding_read.wait(5)
                pending_writer = pool.submit(write_identity)
                assert writer_started.wait(5)
                assert not pending_writer.done()
            finally:
                release.set()
            assert repair.result(timeout=5)
            assert pending_writer.result(timeout=5)
    finally:
        release.set()
        event.remove(store._engine, "after_cursor_execute", hold_binding)
        event.remove(store._conv_engine, "before_cursor_execute", observe_writer)
    after = store.get_conversation(child.id)
    if writer == "delete":
        assert after is None
        assert not rebind(
            store,
            child.id,
            parent_id=parent.id,
            authenticated_runner_id="runner-b",
            expected_child_runner_id="runner-b",
        )
    else:
        assert after.runner_id == "runner-b"
        identity_key = key
        assert after.labels[identity_key] == ("1" if writer == "side-chat" else "Side chat")


@pytest.mark.parametrize("split", [False, True], ids=["shared", "split"])
@pytest.mark.parametrize("operation", ["set-label", "delete-label", "rebind", "delete-session"])
@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-ebe2c06d616bfc"
)
def test_native_identity_operations_use_conversation_first_postgresql_lock_order(
    db_uri: str,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    split: bool,
    operation: str,
    native_rebind,
) -> None:
    labels, _native_id_label, rebind = native_rebind
    store = SqlAlchemyConversationStore(
        db_uri, f"sqlite:///{tmp_path}/conversations.db" if split else None
    )
    parent = store.create_conversation(runner_id="runner-b")
    child = store.create_conversation(
        kind="sub_agent",
        parent_conversation_id=parent.id,
        runner_id="runner-a",
        labels=labels,
    )
    # Exercise the row-lock branches and inspect their PostgreSQL SQL, while
    # the fixture's real SQLite transaction still owns execution and cleanup.
    monkeypatch.setattr(store, "_supports_for_update", True)
    monkeypatch.setattr(store, "_meta_supports_for_update", True)
    statements = []

    def record(conn, statement, multiparams, params, execution_options):
        dialect = postgresql.dialect() if isinstance(statement, Select) else conn.dialect
        statements.append(str(statement.compile(dialect=dialect)))

    event.listen(store._conv_engine, "before_execute", record)
    try:
        if operation == "set-label":
            store.set_labels(child.id, {"omnigent.side_chat": "1"})
        elif operation == "delete-label":
            store.delete_label(child.id, "omnigent.side_chat")
        elif operation == "delete-session":
            assert asyncio.run(store.delete_conversation(parent.id))
        else:
            assert rebind(
                store,
                child.id,
                parent_id=parent.id,
                authenticated_runner_id="runner-b",
                expected_child_runner_id="runner-a",
            )
    finally:
        event.remove(store._conv_engine, "before_execute", record)
    lock = next(
        i
        for i, sql in enumerate(statements)
        if "FROM conversations" in sql and "FOR UPDATE" in sql
    )
    label_access = next(i for i, sql in enumerate(statements) if "conversation_labels" in sql)
    assert lock < label_access
    assert not any("FROM conversation_labels" in sql and "FOR UPDATE" in sql for sql in statements)
    if operation == "delete-session":
        assert "ORDER BY conversations.id" in statements[lock]


@pytest.mark.parametrize("split", [False, True], ids=["shared", "split"])
@pytest.mark.parametrize(
    "change",
    [
        "none",
        "unbound",
        "stale-child",
        "parent",
        "title",
        "agent",
        "kind",
        "host",
        "wrapper",
        "native-id",
        "side-chat",
        "tenant",
        "unauthenticated",
        "missing-agents",
    ],
)
@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-5a89fdb2ab8671"
)
def test_claude_collision_recovery_validates_before_identity_stamp(
    db_uri: str, tmp_path: Path, split: bool, change: str
) -> None:
    store = SqlAlchemyConversationStore(
        db_uri, f"sqlite:///{tmp_path}/conversations.db" if split else None
    )
    parent = store.create_conversation(
        agent_id=None if change == "missing-agents" else "a" * 32,
        runner_id=None if change == "unbound" else "runner-b",
    )
    child = store.create_conversation(
        kind="default" if change == "kind" else "sub_agent",
        parent_conversation_id=parent.id,
        agent_id="b" * 32 if change == "agent" else parent.agent_id,
        runner_id="runner-a" if change == "stale-child" else parent.runner_id,
        title="wrong" if change == "title" else "Explore:native-child",
        host_id="1" * 32 if change == "host" else None,
        workspace="/workspace" if change == "host" else None,
    )
    if change in {"wrapper", "native-id", "side-chat"}:
        key = {
            "wrapper": "omnigent.wrapper",
            "native-id": "omnigent.claude_native.subagent_id",
            "side-chat": "omnigent.side_chat",
        }[change]
        store.set_labels(child.id, {key: "foreign"})
    if change == "parent":
        parent = store.create_conversation(agent_id=parent.agent_id, runner_id="runner-b")
    before = store.get_conversation(child.id)
    with workspace_scope(42) if change == "tenant" else nullcontext():
        accepted = store.recover_claude_native_child_identity(
            child.id,
            parent_id=parent.id,
            subagent_id="native-child",
            agent_type="Explore",
            description="Audit",
            tool_use_id="native-call",
            authenticated_runner_id=None if change == "unauthenticated" else parent.runner_id,
            expected_child_runner_id=before.runner_id,
        )
    assert accepted is (change in {"none", "unbound"})
    after = store.get_conversation(child.id)
    if accepted:
        assert after.runner_id == before.runner_id
        assert after.labels == {
            "omnigent.wrapper": "claude-code-native-ui-subagent",
            "omnigent.claude_native.subagent_id": "native-child",
            "omnigent.claude_native.tool_use_id": "native-call",
            "omnigent.claude_native.description": "Audit",
        }
    else:
        assert after == before


@pytest.mark.parametrize("split", [False, True], ids=["shared", "split"])
@pytest.mark.parametrize("contender_target", ["parent", "child"])
@pytest.mark.parametrize("unbound", [False, True], ids=["bound", "unbound"])
@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-ebc57b62c62048"
)
def test_claude_identity_recovery_holds_binding_fence_through_identity_commit(
    db_uri: str, tmp_path: Path, split: bool, contender_target: str, unbound: bool
) -> None:
    store = SqlAlchemyConversationStore(
        db_uri, f"sqlite:///{tmp_path}/conversations.db" if split else None
    )
    runner = None if unbound else "runner-b"
    parent = store.create_conversation(agent_id="a" * 32, runner_id=runner)
    child = store.create_conversation(
        kind="sub_agent",
        parent_conversation_id=parent.id,
        agent_id=parent.agent_id,
        runner_id=runner,
        title="Explore:native-child",
    )
    identity_commit, release, contender_started = Event(), Event(), Event()

    def hold_identity_commit(conn):
        if not identity_commit.is_set():
            identity_commit.set()
            assert release.wait(5), "identity commit was not released"

    def observe_contender(conn, cursor, statement, parameters, context, executemany):
        if identity_commit.is_set() and statement == "BEGIN IMMEDIATE":
            contender_started.set()

    event.listen(store._conv_engine, "commit", hold_identity_commit)
    event.listen(store._engine, "before_cursor_execute", observe_contender)
    try:
        with ThreadPoolExecutor(max_workers=2) as pool:
            recovery = pool.submit(
                store.recover_claude_native_child_identity,
                child.id,
                parent_id=parent.id,
                subagent_id="native-child",
                agent_type="Explore",
                description="Audit",
                tool_use_id="native-call",
                authenticated_runner_id=runner,
                expected_child_runner_id=runner,
            )
            try:
                assert identity_commit.wait(5)
                contender = pool.submit(
                    store.replace_runner_id,
                    parent.id if contender_target == "parent" else child.id,
                    "runner-c",
                )
                assert contender_started.wait(5)
                with pytest.raises(TimeoutError):
                    contender.result(timeout=0.2)
            finally:
                release.set()
            assert recovery.result(timeout=5)
            assert contender.result(timeout=5).runner_id == "runner-c"
    finally:
        release.set()
        event.remove(store._conv_engine, "commit", hold_identity_commit)
        event.remove(store._engine, "before_cursor_execute", observe_contender)
    after = store.get_conversation(child.id)
    assert after.labels["omnigent.claude_native.subagent_id"] == "native-child"
    assert after.runner_id == (runner if contender_target == "parent" else "runner-c")


@pytest.mark.parametrize("split", [False, True], ids=["shared", "split"])
@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-56218f6b350aab"
)
def test_claude_identity_recovery_rolls_back_failed_identity_commit(
    db_uri: str, tmp_path: Path, split: bool
) -> None:
    store = SqlAlchemyConversationStore(
        db_uri, f"sqlite:///{tmp_path}/conversations.db" if split else None
    )
    parent = store.create_conversation(agent_id="a" * 32, runner_id="runner-b")
    child = store.create_conversation(
        kind="sub_agent",
        parent_conversation_id=parent.id,
        agent_id=parent.agent_id,
        runner_id=parent.runner_id,
        title="Explore:native-child",
    )
    kwargs = {
        "parent_id": parent.id,
        "subagent_id": "native-child",
        "agent_type": "Explore",
        "description": "Audit",
        "tool_use_id": "native-call",
        "authenticated_runner_id": "runner-b",
        "expected_child_runner_id": "runner-b",
    }

    def reject_commit(conn):
        raise RuntimeError("synthetic identity commit failure")

    event.listen(store._conv_engine, "commit", reject_commit)
    try:
        with pytest.raises(RuntimeError, match="synthetic identity commit failure"):
            store.recover_claude_native_child_identity(child.id, **kwargs)
    finally:
        event.remove(store._conv_engine, "commit", reject_commit)
    assert store.get_conversation(child.id) == child
    assert store.recover_claude_native_child_identity(child.id, **kwargs)
    assert (
        store.get_conversation(child.id).labels["omnigent.claude_native.subagent_id"]
        == "native-child"
    )


@pytest.mark.parametrize("explicit_turn", [False, True])
@pytest.mark.asyncio
@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-942cb99106ed4b"
)
async def test_lifecycle_publishes_once_per_child_turn(
    db_uri: str, monkeypatch: pytest.MonkeyPatch, explicit_turn: bool
) -> None:
    store = SqlAlchemyConversationStore(db_uri)
    parent = store.create_conversation()
    child = store.create_conversation(parent_conversation_id=parent.id, title="researcher:Audit")
    publish = Mock()
    monkeypatch.setattr("omnigent.server.subagent_activity.session_stream.publish", publish)
    await record_subagent_activity(child.id, "delegated", store, parent_id="wrong-parent")
    await record_subagent_activity(child.id, "returned", store)
    assert store.list_items(parent.id).data == []
    for _ in range(2):
        await record_subagent_activity(child.id, "delegated", store)
    for turn_id in ("first", "second"):
        store.append(
            child.id,
            [
                NewConversationItem(
                    type="message",
                    response_id=turn_id,
                    data=MessageData(
                        role="assistant",
                        phase="final_answer",
                        agent="Claude",
                        content=[{"type": "output_text", "text": "Done"}],
                    ),
                )
            ],
        )
        for _ in range(2):
            await record_subagent_activity(
                child.id, "returned", store, turn_id=turn_id if explicit_turn else None
            )
    items = store.list_items(parent.id).data
    assert [item.data.event_type for item in items] == [
        "session.subagent.delegated",
        "session.subagent.returned",
        "session.subagent.returned",
    ]
    assert publish.call_count == 3
    for call, item in zip(publish.call_args_list, items, strict=True):
        assert call.args[0] == parent.id
        assert call.args[1]["type"] == "response.output_item.done"
        assert call.args[1]["item"]["id"] == item.id
        assert item.data.resource_id == child.id
        assert item.data.resource["title"] == "Audit"
        assert item.data.resource["agent_name"] == "researcher"
        assert item.data.resource["agent_name_source"] == "role"
        if item.data.event_type.endswith("returned"):
            assert item.data.resource["result_text"] == "Done"


@pytest.mark.asyncio
@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-ff879d6e9d1d30"
)
async def test_side_chat_child_records_no_lifecycle_notices(
    db_uri: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    store = SqlAlchemyConversationStore(db_uri)
    parent = store.create_conversation()
    child = store.create_conversation(
        parent_conversation_id=parent.id,
        labels={"omnigent.codex_native.agent_nickname": "Side chat"},
    )
    publish = Mock()
    monkeypatch.setattr("omnigent.server.subagent_activity.session_stream.publish", publish)
    await record_subagent_activity(child.id, "delegated", store)
    await record_subagent_activity(child.id, "returned", store, turn_id="t1")
    assert store.list_items(parent.id).data == []
    publish.assert_not_called()


def _message(text: str) -> dict[str, Any]:
    return {"role": "user", "is_meta": True, "content": [{"type": "input_text", "text": text}]}


@pytest.mark.parametrize(
    ("summary", "expected"),
    [
        ("native_delegation_intake", "Native delegation intake"),
        ("PEPS_contraction_methods", "PEPS contraction methods"),
        ("Review ACL behavior", "Review ACL behavior"),
        ("Inspect foo_bar.py with CLI", "Inspect foo_bar.py with CLI"),
    ],
)
def test_identifier_task_summaries_are_formatted_for_display(summary: str, expected: str) -> None:
    assert display_task_summary(summary) == expected


def test_delegation_message_is_display_only_and_keeps_parent_provenance() -> None:
    item = delegation_message_item(
        "parent",
        "child",
        {
            "dispatch_id": "spawn-1",
            "task_input": "Full original handoff",
            "task_input_ref": {"conversation_id": "parent", "item_id": "call-1"},
        },
        parent_name="Coordinator",
    )

    assert item is not None and isinstance(item.data, MessageData)
    assert item.data.is_meta is True
    assert item.data.content == [{"type": "input_text", "text": "Full original handoff"}]
    assert item.data.communication is not None
    assert item.data.communication.kind == "peer"
    assert item.data.communication.message_id == "call-1"
    assert item.data.communication.source_conversation_id == "parent"
    assert item.data.communication.source_agent_name == "Coordinator"
    assert item.data.communication.destination_conversation_id == "child"
    assert item.data.communication.task_id == "spawn-1"


@pytest.mark.parametrize(
    "late,batched", [(False, False), (False, True), (True, False), (True, True)]
)
@pytest.mark.parametrize(
    "data,return_id,expected",
    [
        ({"call_id": "tool-1", "output": "Done"}, "agent-1", "completed"),
        (_message('<agent-message from="reviewer">Done</agent-message>'), "agent-1", "completed"),
        (
            _message(
                "<task-notification><task-id>agent-1</task-id><status>completed</status>"
                "</task-notification>"
            ),
            None,
            "completed",
        ),
        (
            _message(
                "<task-notification><tool-use-id>tool-1</tool-use-id><status>failed</status>"
                "</task-notification>"
            ),
            None,
            "failed",
        ),
        (
            _message(
                "<task-notification><task-id>agent-1</task-id><status>completed</status>"
                "<summary>Clean summary</summary></task-notification>"
            ),
            None,
            "completed",
        ),
        (
            {"call_id": "tool-1", "output": "Async agent launched successfully. agentId: agent-1"},
            None,
            None,
        ),
        ({"call_id": "tool-1", "output": '{"status":"failed","agentId":"agent-1"}'}, None, None),
        (_message('<teammate-message teammate_id="reviewer">Hi</teammate-message>'), None, None),
    ],
    ids=[
        "tool",
        "handback",
        "notification",
        "failure",
        "summary",
        "launch",
        "unconfirmed",
        "chatter",
    ],
)
@pytest.mark.asyncio
@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-2fad0ba7f2078d"
)
async def test_claude_completion_survives_retries_and_late_child_discovery(
    db_uri: str,
    data: dict[str, Any],
    return_id: str | None,
    expected: str | None,
    late: bool,
    batched: bool,
) -> None:
    store = SqlAlchemyConversationStore(db_uri)
    parent = store.create_conversation()

    async def register_child() -> str:
        child = store.create_conversation(
            parent_conversation_id=parent.id, title="Explore:agent-1"
        )
        store.set_labels(
            child.id,
            {
                "omnigent.claude_native.subagent_id": "agent-1",
                "omnigent.claude_native.tool_use_id": "tool-1",
                "omnigent.claude_native.description": "Inspect authentication",
            },
        )
        await record_subagent_activity(child.id, "delegated", store)
        return child.id

    child_id = None if late else await register_child()
    item_type = "function_call_output" if "call_id" in data else "message"
    body = SessionEventInput(
        type="external_conversation_item",
        data={
            "source_id": "result",
            "response_id": "parent-turn",
            "item_type": item_type,
            "item_data": data,
            "subagent_return_id": return_id,
        },
    )

    async def deliver() -> None:
        if batched:
            await _persist_external_conversation_items(parent.id, [body], store)
        else:
            await _persist_external_conversation_item(parent.id, parent, body, store)

    if late and expected:

        def fail_marker_write(conn, cursor, statement, parameters, context, executemany):
            if statement.startswith("INSERT") and "session.subagent.completion-observed" in str(
                parameters
            ):
                raise RuntimeError("marker write failed")

        event.listen(store._conv_engine, "after_cursor_execute", fail_marker_write)
        try:
            with pytest.raises(RuntimeError, match="marker write failed"):
                await deliver()
        finally:
            event.remove(store._conv_engine, "after_cursor_execute", fail_marker_write)
        assert store.list_items(parent.id).data == []
    for _ in range(2):
        await deliver()
    [persisted] = store.list_items(parent.id, type=item_type).data
    assert persisted.data.subagent_return_id == return_id
    if late:
        # Reconciliation must work even when completion is outside the latest history page.
        store.append(
            parent.id,
            [
                NewConversationItem(
                    type="message",
                    response_id=f"update-{i}",
                    data=MessageData(
                        role="assistant",
                        phase="final_answer",
                        agent="Claude",
                        content=[{"type": "output_text", "text": "Update"}],
                    ),
                )
                for i in range(101)
            ],
        )
        child_id = await register_child()
    assert child_id is not None
    await record_subagent_activity(child_id, "delegated", store)
    activity = [
        row
        for row in store.list_items(parent.id, type="resource_event").data
        if row.data.event_type != "session.subagent.completion-observed"
    ]
    assert [row.data.event_type for row in activity] == ["session.subagent.delegated"] + (
        ["session.subagent.returned"] if expected else []
    )
    assert all(row.data.resource_id == child_id for row in activity)
    resource = activity[-1].data.resource
    assert resource["title"] == "Inspect authentication"
    assert resource["task_summary"] == "Inspect authentication"
    assert resource["dispatch_id"] == "tool-1"
    if expected:
        assert resource["status"] == expected
        if return_id:
            assert resource["result_text"]
            assert resource["result_ref"] == {
                "conversation_id": parent.id,
                "item_id": persisted.id,
            }
        else:
            assert "result_text" not in resource
            assert "result_ref" not in resource


@pytest.mark.asyncio
@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-863b315363e598"
)
async def test_reused_managed_child_keeps_each_dispatch_input_and_result(db_uri: str) -> None:
    store = SqlAlchemyConversationStore(db_uri)
    parent = store.create_conversation()
    child = store.create_conversation(parent_conversation_id=parent.id, title="researcher:Audit")
    requests = []
    for index, prompt in enumerate(("Inspect navigation", "Inspect permissions")):
        request = store.append(
            child.id,
            [
                NewConversationItem(
                    type="message",
                    response_id=f"input-{index}",
                    data=MessageData(
                        role="user", content=[{"type": "input_text", "text": prompt}]
                    ),
                )
            ],
        )[0]
        requests.append(request)
        await record_subagent_activity(child.id, "delegated", store)
        store.append(
            child.id,
            [
                NewConversationItem(
                    type="message",
                    response_id=f"answer-{index}",
                    data=MessageData(
                        role="assistant",
                        phase="final_answer",
                        agent="researcher",
                        content=[{"type": "output_text", "text": f"Result {index}"}],
                        execution={
                            "model": f"observed-model-{index}",
                            "effort": "low",
                            "source": "codex_turn_context",
                            "turn_id": f"native-{index}",
                        },
                    ),
                )
            ],
        )
        await record_subagent_activity(child.id, "returned", store, turn_id=f"answer-{index}")
    # A late repeated completion must still describe the old input.
    await record_subagent_activity(child.id, "returned", store, turn_id="answer-0")
    activities = store.list_items(parent.id).data
    assert len(activities) == 4
    for index in range(2):
        delegated, returned = activities[index * 2 : index * 2 + 2]
        for activity in (delegated, returned):
            assert activity.data.resource["dispatch_id"] == requests[index].id
            assert activity.data.resource["task_input"] == requests[index].data.content[0]["text"]
            assert activity.data.resource["task_input_ref"]["item_id"] == requests[index].id
        assert returned.data.resource["result_text"] == f"Result {index}"
        assert returned.data.resource["execution"]["model"] == f"observed-model-{index}"
        assert returned.data.resource["execution"]["response_id"] == f"answer-{index}"
        assert returned.data.resource["execution"]["source_ref"]["conversation_id"] == child.id


@pytest.mark.parametrize("wrapper", ["codex-native-ui", "claude-code-native-ui"])
@pytest.mark.asyncio
@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-559d22e5048c1a"
)
async def test_managed_native_echo_records_each_assignment_without_creation_placeholder(
    db_uri: str, wrapper: str
) -> None:
    from omnigent.runner.subagent_work import undelivered_subagent_dispatch_id

    store = SqlAlchemyConversationStore(db_uri)
    parent = store.create_conversation()
    child = store.create_conversation(
        parent_conversation_id=parent.id,
        title="Review",
        labels={"omnigent.wrapper": wrapper, "omnigent.ui": "terminal"},
    )
    await record_subagent_activity(child.id, "delegated", store)
    assert store.list_items(parent.id).data == []
    for index in range(2):
        work_id = f"subagent_assignment_{index}"
        store.set_labels(child.id, {"omnigent.subagent.dispatch_id": work_id})
        body = SessionEventInput(
            type="external_conversation_item",
            data={
                "source_id": f"request-{index}",
                "response_id": f"turn-{index}",
                "item_type": "message",
                "item_data": {
                    "role": "user",
                    "content": [{"type": "input_text", "text": f"Inspect item {index}"}],
                },
            },
        )
        for _ in range(2):
            await _persist_external_conversation_item(child.id, child, body, store)
        if index == 0:
            await _persist_external_conversation_item(
                child.id,
                child,
                SessionEventInput(
                    type="external_conversation_item",
                    data={
                        **body.data,
                        "source_id": "steering",
                        "item_data": {
                            "role": "user",
                            "content": [{"type": "input_text", "text": "Include keyboard use"}],
                        },
                    },
                ),
                store,
            )
        rows = store.list_items(parent.id).data
        assert len(rows) == 2 * index + 1
        assigned = rows[-1].data.resource
        assert assigned["dispatch_id"] == work_id
        assert assigned["task_input"] == f"Inspect item {index}"
        assert assigned["task_input_ref"]["conversation_id"] == child.id
        store.append(
            child.id,
            [
                NewConversationItem(
                    type="message",
                    response_id=f"turn-{index}",
                    data=MessageData(
                        role="assistant",
                        phase="final_answer",
                        agent="reviewer",
                        content=[{"type": "output_text", "text": f"Final {index}"}],
                    ),
                )
            ],
        )
        await record_subagent_activity(
            child.id, "returned", store, turn_id=f"turn-{index}", status="completed"
        )
        returned = store.list_items(parent.id).data[-1].data.resource
        assert returned["dispatch_id"] == assigned["dispatch_id"]
        assert returned["result_text"] == f"Final {index}"
        store.set_labels(child.id, {"omnigent.subagent.delivered_id": work_id})
        assert undelivered_subagent_dispatch_id(store.get_conversation(child.id).labels) is None


@pytest.mark.asyncio
@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-586df681af8955"
)
async def test_claude_original_call_and_clean_peer_return_project_into_cards(db_uri: str) -> None:
    import json

    from omnigent.entities import FunctionCallData
    from omnigent.native.communication import native_message_text, native_peer_metadata

    store = SqlAlchemyConversationStore(db_uri)
    parent = store.create_conversation()
    call = store.append(
        parent.id,
        [
            NewConversationItem(
                type="function_call",
                response_id="parent-turn",
                data=FunctionCallData(
                    agent="Claude",
                    name="Agent",
                    call_id="tool-1",
                    arguments=json.dumps(
                        {
                            "name": "Curie",
                            "description": "Inspect auth",
                            "prompt": "Full original task",
                        }
                    ),
                ),
            )
        ],
    )[0]
    child = store.create_conversation(
        parent_conversation_id=parent.id,
        title="general-purpose:agent-1",
        labels={
            "omnigent.claude_native.subagent_id": "agent-1",
            "omnigent.claude_native.tool_use_id": "tool-1",
        },
    )
    await record_subagent_activity(child.id, "delegated", store)
    origin = {
        "kind": "peer",
        "name": "Curie",
        "senderTaskId": "agent-1",
        "handback": True,
        "handbackReportText": "Clean result",
    }
    body = SessionEventInput(
        type="external_conversation_item",
        data={
            "source_id": "handback",
            "response_id": "parent-turn",
            "item_type": "message",
            "item_data": {
                "role": "user",
                "content": [
                    {"type": "input_text", "text": native_message_text(origin, "wrapper")}
                ],
                **native_peer_metadata(origin, "handback"),
            },
            "subagent_return_id": "agent-1",
        },
    )
    await _persist_external_conversation_item(parent.id, parent, body, store)
    activities = [
        row
        for row in store.list_items(parent.id, type="resource_event").data
        if row.data.event_type in {"session.subagent.delegated", "session.subagent.returned"}
    ]
    assert len(activities) == 2
    for activity in activities:
        assert activity.data.resource["agent_name"] == "Curie"
        assert activity.data.resource["task_input"] == "Full original task"
        assert activity.data.resource["task_input_ref"] == {
            "conversation_id": parent.id,
            "item_id": call.id,
        }
    assert activities[-1].data.resource["result_text"] == "Clean result"


@pytest.mark.parametrize("native", [False, True])
@pytest.mark.asyncio
@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-e525df6ed55ed6"
)
async def test_steering_keeps_original_task_identity(db_uri: str, native: bool) -> None:
    store = SqlAlchemyConversationStore(db_uri)
    parent = store.create_conversation()
    child = store.create_conversation(
        parent_conversation_id=parent.id,
        labels={
            "omnigent.wrapper": "codex-native-ui-subagent",
            "omnigent.codex_native.subagent_thread_id": "thread-1",
            "omnigent.codex_native.task_name": "Inspect navigation",
            "omnigent.codex_native.collab_tool_call_id": "spawn-1",
            "omnigent.codex_native.prompt": "Full original navigation task",
        }
        if native
        else {},
    )
    request = store.append(
        child.id,
        [
            NewConversationItem(
                type="message",
                response_id="request-1",
                data=MessageData(
                    role="user",
                    content=[{"type": "input_text", "text": "Full original navigation task"}],
                ),
            )
        ],
    )[0]
    await record_subagent_activity(child.id, "delegated", store)
    store.append(
        child.id,
        [
            NewConversationItem(
                type="message",
                response_id="request-2",
                data=MessageData(
                    role="user",
                    content=[{"type": "input_text", "text": "Also inspect keyboard focus"}],
                ),
            )
        ],
    )
    await record_subagent_activity(child.id, "delegated", store)
    store.append(
        child.id,
        [
            NewConversationItem(
                type="message",
                response_id="answer",
                data=MessageData(
                    role="assistant",
                    phase="final_answer",
                    agent="worker",
                    content=[{"type": "output_text", "text": "Both checks completed"}],
                ),
            )
        ],
    )
    await record_subagent_activity(child.id, "returned", store, turn_id="answer")
    delegated, returned = store.list_items(parent.id).data
    for row in (delegated, returned):
        resource = row.data.resource
        assert resource["dispatch_id"] == ("spawn-1" if native else request.id)
        assert resource["task_input"] == "Full original navigation task"
        assert "keyboard" not in resource["title"]
        assert "keyboard" not in resource["task_summary"]


@pytest.mark.parametrize("batched", [False, True])
@pytest.mark.asyncio
@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-87ded2faf30676"
)
async def test_return_before_transcript_enriches_same_event_and_republishes(
    db_uri: str,
    monkeypatch: pytest.MonkeyPatch,
    batched: bool,
) -> None:
    store = SqlAlchemyConversationStore(db_uri)
    parent = store.create_conversation()
    child = store.create_conversation(
        parent_conversation_id=parent.id,
        labels={
            "omnigent.wrapper": "codex-native-ui-subagent",
            "omnigent.codex_native.subagent_thread_id": "native-child",
            "omnigent.codex_native.task_name": "Inspect navigation",
            "omnigent.codex_native.collab_tool_call_id": "spawn-1",
        },
    )
    publish = Mock()
    monkeypatch.setattr("omnigent.server.subagent_activity.session_stream.publish", publish)
    await record_subagent_activity(child.id, "delegated", store)
    await record_subagent_activity(child.id, "returned", store, turn_id="native-turn")
    delegated, initial = store.list_items(parent.id).data
    assert delegated.data.resource["task_summary"] == "Inspect navigation"
    assert "task_input" not in delegated.data.resource
    assert "result_text" not in initial.data.resource
    bodies = [
        SessionEventInput(
            type="external_conversation_item",
            data={
                "source_id": f"part-{index}",
                "response_id": "native-turn",
                "item_type": "message",
                "item_data": {
                    "role": "assistant",
                    "phase": "final_answer",
                    "agent": "worker",
                    "content": [{"type": "output_text", "text": text}],
                },
            },
        )
        for index, text in enumerate(("First part", "Second part"))
    ]
    for body in bodies:
        if batched:
            await _persist_external_conversation_items(child.id, [body], store)
        else:
            await _persist_external_conversation_item(child.id, child, body, store)
    await record_subagent_activity(child.id, "returned", store, turn_id="native-turn")
    _, enriched = store.list_items(parent.id).data
    assert enriched.id == initial.id
    assert enriched.created_at == initial.created_at
    assert enriched.response_id == initial.response_id
    assert enriched.data.resource["result_text"] == "First part\n\nSecond part"
    assert len(enriched.data.resource["result_refs"]) == 2
    assert [part["text"] for part in enriched.data.resource["result_parts"]] == [
        "First part",
        "Second part",
    ]
    assert [
        {key: part[key] for key in ("conversation_id", "item_id")}
        for part in enriched.data.resource["result_parts"]
    ] == enriched.data.resource["result_refs"]
    for ref in enriched.data.resource["result_refs"]:
        assert ref["conversation_id"] == child.id
        assert store.get_item(child.id, ref["item_id"]).response_id == "native-turn"
    updates = [
        call.args[1]
        for call in publish.call_args_list
        if call.args[1]["type"] == "response.output_item.updated"
    ]
    assert len(updates) == 2
    assert updates[-1]["item"]["id"] == initial.id
    assert updates[-1]["item"]["resource"]["result_text"] == "First part\n\nSecond part"


@pytest.mark.asyncio
@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-ac9634dd04f0b0"
)
async def test_codex_terminal_side_marker_is_persisted_only_on_its_child(
    client, db_uri: str
) -> None:
    from omnigent.harnesses.codex_native.side_chat import (
        SIDE_CHAT_DISPLAY_NAME,
        TERMINAL_ONLY_SIDE_CHAT_LABEL,
    )
    from omnigent.server.routes._sessions.orchestration import (
        _persist_external_codex_subagent_start,
    )
    from tests.server.helpers import create_test_agent

    agent = await create_test_agent(client)
    store = SqlAlchemyConversationStore(db_uri)
    parent = store.create_conversation(agent_id=agent["id"])

    async def register(thread_id: str, **fields: object) -> str:
        return await _persist_external_codex_subagent_start(
            parent.id,
            parent,
            SessionEventInput(
                type="external_codex_subagent_start", data={"thread_id": thread_id, **fields}
            ),
            store,
        )

    terminal = await register(
        "terminal-side", agent_nickname=SIDE_CHAT_DISPLAY_NAME, terminal_only_side_chat=True
    )
    web = await register("web-side", agent_nickname=SIDE_CHAT_DISPLAY_NAME)
    ordinary = await register(
        "ordinary-child", agent_nickname="Worker", terminal_only_side_chat=True
    )
    snapshot = await client.get(f"/v1/sessions/{terminal}")
    assert snapshot.status_code == 200, snapshot.text
    assert snapshot.json()["labels"][TERMINAL_ONLY_SIDE_CHAT_LABEL] == "1"
    assert store.get_conversation(terminal).labels[TERMINAL_ONLY_SIDE_CHAT_LABEL] == "1"
    for session_id in (web, ordinary, parent.id):
        assert TERMINAL_ONLY_SIDE_CHAT_LABEL not in store.get_conversation(session_id).labels


@pytest.mark.asyncio
@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-388babc6d1704f"
)
async def test_native_v2_registration_keeps_named_task_without_inventing_prompt(
    client,
    db_uri: str,
) -> None:
    from omnigent.server.routes._sessions.orchestration import (
        _persist_external_codex_subagent_start,
    )
    from tests.server.helpers import create_test_agent

    agent = await create_test_agent(client)
    store = SqlAlchemyConversationStore(db_uri)
    parent = store.create_conversation(agent_id=agent["id"])
    child_id = await _persist_external_codex_subagent_start(
        parent.id,
        parent,
        SessionEventInput(
            type="external_codex_subagent_start",
            data={
                "thread_id": "thread-1",
                "tool_call_id": "spawn-1",
                "task_name": "sleep_three_minutes",
                "native_payload": "opaque-encrypted-data",
            },
        ),
        store,
    )
    await _persist_external_codex_subagent_start(
        parent.id,
        parent,
        SessionEventInput(
            type="external_codex_subagent_start",
            data={
                "thread_id": "thread-1",
                "tool_call_id": "steering-2",
                "task_name": "follow-up",
            },
        ),
        store,
    )
    [delegated] = store.list_items(parent.id).data
    assert delegated.data.resource["dispatch_id"] == "spawn-1"
    assert delegated.data.resource["task_summary"] == "Sleep three minutes"
    assert "task_input" not in delegated.data.resource
    child = store.get_conversation(child_id)
    assert child.labels["omnigent.codex_native.task_name"] == "sleep_three_minutes"
    assert child.labels["omnigent.codex_native.collab_tool_call_id"] == "spawn-1"


@pytest.mark.asyncio
@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-fe70d60ed06ba1"
)
async def test_native_registration_persists_each_full_handoff_once_without_call_source(
    client,
    db_uri: str,
) -> None:
    from omnigent.server.routes._sessions.orchestration import (
        _persist_external_codex_subagent_start,
    )
    from tests.server.helpers import create_test_agent

    agent = await create_test_agent(client)
    store = SqlAlchemyConversationStore(db_uri)
    parent = store.create_conversation(agent_id=agent["id"])
    first_prompt = "First full delegation without a parent call. " * 20
    first = SessionEventInput(
        type="external_codex_subagent_start",
        data={
            "thread_id": "thread-full-handoffs",
            "tool_call_id": "spawn-first",
            "task_name": "first_assignment",
            "prompt": first_prompt,
        },
    )
    child_id = await _persist_external_codex_subagent_start(parent.id, parent, first, store)

    def activities():
        return store.list_items(parent.id, type="resource_event").data

    def handoffs():
        return [
            row
            for row in store.list_items(child_id, type="message").data
            if isinstance(row.data, MessageData)
            and row.data.is_meta
            and row.data.communication is not None
            and row.data.communication.source_conversation_id == parent.id
        ]

    [first_activity] = activities()
    [first_handoff] = handoffs()
    first_snapshot = dict(first_activity.data.resource)
    assert len(first_prompt) > 256
    assert first_snapshot["dispatch_id"] == "spawn-first"
    assert first_snapshot["task_input"] == first_prompt
    assert first_handoff.data.content == [{"type": "input_text", "text": first_prompt}]
    assert first_handoff.data.communication is not None
    assert first_handoff.data.communication.kind == "peer"
    assert first_handoff.data.communication.task_id == "spawn-first"

    await _persist_external_codex_subagent_start(parent.id, parent, first, store)
    assert len(activities()) == 1
    assert len(handoffs()) == 1

    second_prompt = "Second distinct full delegation. " * 18
    second = SessionEventInput(
        type="external_codex_subagent_start",
        data={
            "thread_id": "thread-full-handoffs",
            "tool_call_id": "spawn-second",
            "task_name": "second_assignment",
            "prompt": second_prompt,
        },
    )
    assert (
        await _persist_external_codex_subagent_start(parent.id, parent, second, store) == child_id
    )
    first_after, second_activity = activities()
    first_message, second_message = handoffs()
    assert first_after.data.resource == first_snapshot
    assert second_activity.data.resource["dispatch_id"] == "spawn-second"
    assert second_activity.data.resource["task_input"] == second_prompt
    assert first_message.id == first_handoff.id
    assert first_message.data.content == [{"type": "input_text", "text": first_prompt}]
    assert second_message.data.content == [{"type": "input_text", "text": second_prompt}]

    await _persist_external_codex_subagent_start(parent.id, parent, first, store)
    assert len(activities()) == 2
    assert len(handoffs()) == 2
    child = store.get_conversation(child_id)
    assert child.labels["omnigent.subagent.dispatch_id"] == "spawn-second"
    assert child.labels["omnigent.codex_native.collab_tool_call_id"] == "spawn-second"
    assert child.labels["omnigent.codex_native.task_name"] == "second_assignment"
    assert activities()[0].data.resource == first_snapshot

    store.replace_runner_id(child_id, "runner-before-restart")
    parent = store.replace_runner_id(parent.id, "runner-after-restart")
    store.set_labels(child_id, {"omnigent.subagent.completed_dispatch_id": "spawn-second"})
    store.set_session_live_status(child_id, "idle")
    before_replay = store.get_conversation(child_id)
    items_before = {
        sid: [row.model_dump() for row in store.list_items(sid).data]
        for sid in (parent.id, child_id)
    }
    # A historical registration must reconcile its inherited binding before
    # the existing old-dispatch replay return, without reactivating that task.
    assert (
        await _persist_external_codex_subagent_start(
            parent.id, parent, first, store, authenticated_parent_runner_id="runner-after-restart"
        )
        == child_id
    )
    assert store.get_conversation(child_id) == replace(
        before_replay, runner_id="runner-after-restart"
    )
    assert {
        sid: [row.model_dump() for row in store.list_items(sid).data]
        for sid in (parent.id, child_id)
    } == items_before


@pytest.mark.asyncio
@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-bafd4017b735e0"
)
async def test_late_native_name_refreshes_only_the_same_dispatch(db_uri: str) -> None:
    store = SqlAlchemyConversationStore(db_uri)
    parent = store.create_conversation()
    child = store.create_conversation(
        parent_conversation_id=parent.id,
        labels={
            "omnigent.wrapper": "codex-native-ui-subagent",
            "omnigent.codex_native.subagent_thread_id": "thread-1",
            "omnigent.codex_native.collab_tool_call_id": "spawn-1",
            "omnigent.codex_native.agent_role": "Codex",
            "omnigent.codex_native.task_name": "research_PEPS_contraction",
            "omnigent.codex_native.prompt": "Full original handoff",
        },
    )
    await record_subagent_activity(child.id, "delegated", store)
    [delegated] = store.list_items(parent.id).data
    assert delegated.data.resource["agent_name"] == "Codex"
    assert delegated.data.resource["task_summary"] == "Research PEPS contraction"

    store.set_labels(child.id, {"omnigent.codex_native.agent_nickname": "Hooke"})
    refreshed = store.get_conversation(child.id)
    await record_subagent_activity(refreshed.id, "delegated", store)
    [delegated] = store.list_items(parent.id).data
    assert delegated.data.resource["agent_name"] == "Hooke"
    assert delegated.data.resource["task_input"] == "Full original handoff"

    old_metadata = dict(delegated.data.resource)
    store.set_labels(
        child.id,
        {
            "omnigent.codex_native.agent_nickname": "Peirce",
            "omnigent.codex_native.collab_tool_call_id": "spawn-2",
            "omnigent.codex_native.task_name": "new_assignment",
            "omnigent.subagent.dispatch_id": "spawn-2",
        },
    )
    current = child_metadata(store.get_conversation(child.id))
    from omnigent.server.subagent_activity import _refresh_native_identity

    unchanged = _refresh_native_identity(current, old_metadata)
    assert unchanged["agent_name"] == "Hooke"
    assert unchanged["task_summary"] == "Research PEPS contraction"


@pytest.mark.parametrize("allowed", [False, True])
@pytest.mark.asyncio
@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-1de0b16da061ca"
)
async def test_legacy_report_uses_authorized_exact_refs_without_mutating_history(
    client,
    db_uri: str,
    allowed: bool,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from unittest.mock import AsyncMock

    from omnigent.entities import ResourceEventData
    from omnigent.server.subagent_activity import recover_subagent_activity

    store = SqlAlchemyConversationStore(db_uri)
    parent = store.create_conversation()
    child = store.create_conversation(
        parent_conversation_id=parent.id,
        labels={
            "omnigent.subagent.task_summary": "New unrelated task",
        },
    )
    original, result, _ = store.append(
        child.id,
        [
            NewConversationItem(
                type="message",
                response_id="input-1",
                data=MessageData(
                    role="user", content=[{"type": "input_text", "text": "Full original task"}]
                ),
            ),
            NewConversationItem(
                type="message",
                response_id="old-turn",
                data=MessageData(
                    role="assistant",
                    phase="final_answer",
                    agent="worker",
                    content=[{"type": "output_text", "text": "Full original result"}],
                ),
            ),
            NewConversationItem(
                type="message",
                response_id="new-turn",
                data=MessageData(
                    role="assistant",
                    phase="final_answer",
                    agent="worker",
                    content=[{"type": "output_text", "text": "New unrelated result"}],
                ),
            ),
        ],
    )
    [legacy] = store.append(
        parent.id,
        [
            NewConversationItem(
                type="resource_event",
                response_id="legacy",
                data=ResourceEventData(
                    event_type="session.subagent.returned",
                    resource_type="session",
                    resource_id=child.id,
                    resource={
                        "dispatch_id": original.id,
                        "turn_id": "old-turn",
                        "task_input": "Full",
                        "result_text": "Full",
                        "result_parts": [
                            {"text": "Full", "conversation_id": child.id, "item_id": result.id}
                        ],
                        "task_input_ref": {"conversation_id": child.id, "item_id": original.id},
                        "result_ref": {"conversation_id": child.id, "item_id": result.id},
                    },
                ),
            )
        ],
    )
    authorize = AsyncMock(return_value=allowed)
    [recovered] = await recover_subagent_activity(parent.id, [legacy], store, authorize)
    authorize.assert_awaited_once_with(child.id)
    if allowed:
        assert recovered.data.resource["task_input"] == "Full original task"
        assert recovered.data.resource["result_text"] == "Full original result"
        response = await client.get(f"/v1/sessions/{parent.id}/items")
        assert response.status_code == 200, response.text
        assert response.json()["data"][0]["resource"]["result_text"] == "Full original result"
        point_read = Mock(wraps=store.get_item)
        monkeypatch.setattr(store, "get_item", point_read)
        page = await recover_subagent_activity(parent.id, [legacy] * 40, store, authorize)
        assert point_read.call_count == 64
        assert (
            sum(row.data.resource.get("result_text") == "Full original result" for row in page)
            == 32
        )
        point_read.reset_mock()
        foreign = legacy.model_copy(
            update={
                "data": legacy.data.model_copy(
                    update={
                        "resource": {
                            "task_input_ref": {
                                "conversation_id": "another-chat",
                                "item_id": original.id,
                            },
                            "result_ref": {
                                "conversation_id": "another-chat",
                                "item_id": result.id,
                            },
                        }
                    }
                )
            }
        )
        [unresolved] = await recover_subagent_activity(parent.id, [foreign], store, authorize)
        point_read.assert_not_called()
        assert "result_text" not in unresolved.data.resource
    else:
        assert recovered.data.resource["task_input"] == "Full"
        assert recovered.data.resource["result_text"] == "Full"
    assert store.get_item(parent.id, legacy.id).data.resource == legacy.data.resource


@pytest.mark.parametrize("legacy", [False, True])
@pytest.mark.asyncio
async def test_late_old_report_updates_only_original_dispatch(
    db_uri: str,
    monkeypatch: pytest.MonkeyPatch,
    legacy: bool,
) -> None:
    from omnigent.entities import ResourceEventData
    from omnigent.server.subagent_activity import _activity_id

    store = SqlAlchemyConversationStore(db_uri)
    parent = store.create_conversation()
    child = store.create_conversation(parent_conversation_id=parent.id)
    [request] = store.append(
        child.id,
        [
            NewConversationItem(
                type="message",
                response_id="old-input",
                data=MessageData(
                    role="user", content=[{"type": "input_text", "text": "Original task"}]
                ),
            )
        ],
    )
    await record_subagent_activity(child.id, "delegated", store)
    if legacy:
        store.append(
            parent.id,
            [
                NewConversationItem(
                    type="resource_event",
                    response_id="legacy-result",
                    stable_id=_activity_id(child.id, "returned", request.id),
                    data=ResourceEventData(
                        event_type="session.subagent.returned",
                        resource_type="session",
                        resource_id=child.id,
                        resource={
                            "dispatch_id": request.id,
                            "turn_id": "old-turn",
                            "task_summary": "Original task",
                            "task_input_ref": {"conversation_id": child.id, "item_id": request.id},
                        },
                    ),
                )
            ],
        )
    await record_subagent_activity(child.id, "returned", store, turn_id="old-turn")
    initial = store.list_items(parent.id).data[-1]
    [new_request] = store.append(
        child.id,
        [
            NewConversationItem(
                type="message",
                response_id="new-input",
                data=MessageData(
                    role="user", content=[{"type": "input_text", "text": "New unrelated task"}]
                ),
            )
        ],
    )
    await record_subagent_activity(child.id, "delegated", store)
    publish = Mock()
    monkeypatch.setattr("omnigent.server.subagent_activity.session_stream.publish", publish)
    body = SessionEventInput(
        type="external_conversation_item",
        data={
            "source_id": "old-late-result",
            "response_id": "old-turn",
            "item_type": "message",
            "item_data": {
                "role": "assistant",
                "phase": "final_answer",
                "agent": "worker",
                "content": [{"type": "output_text", "text": "Original task result"}],
            },
        },
    )
    await _persist_external_conversation_items(child.id, [body], store)
    rows = store.list_items(parent.id).data
    assert len(rows) == 3
    old, current = rows[1:]
    assert old.id == initial.id
    assert old.data.resource["task_summary"] == "Original task"
    assert old.data.resource["result_text"] == "Original task result"
    assert current.data.resource["task_summary"] == "New unrelated task"
    assert current.data.resource["dispatch_id"] == new_request.id
    assert "result_text" not in current.data.resource
    assert (
        store.get_conversation(child.id).labels["omnigent.subagent.dispatch_id"] == new_request.id
    )
    updates = [
        call.args[1]
        for call in publish.call_args_list
        if call.args[1]["type"] == "response.output_item.updated"
    ]
    assert len(updates) == 1
    assert updates[0]["item"]["id"] == initial.id


@pytest.mark.asyncio
async def test_full_native_input_survives_label_limit_and_exact_reference(
    client,
    db_uri: str,
) -> None:
    import json

    from omnigent.entities import FunctionCallData
    from omnigent.server.routes._sessions.orchestration import (
        _persist_external_codex_subagent_start,
    )
    from tests.server.helpers import create_test_agent

    agent = await create_test_agent(client)
    store = SqlAlchemyConversationStore(db_uri)
    parent = store.create_conversation(agent_id=agent["id"])
    prompt = "Full original task. " * 80
    [source] = store.append(
        parent.id,
        [
            NewConversationItem(
                type="function_call",
                response_id="parent-turn",
                data=FunctionCallData(
                    agent="worker",
                    name="spawn_agent",
                    call_id="spawn-long",
                    arguments=json.dumps({"task_name": "Audit", "prompt": prompt}),
                ),
            )
        ],
    )
    child_id = await _persist_external_codex_subagent_start(
        parent.id,
        parent,
        SessionEventInput(
            type="external_codex_subagent_start",
            data={
                "thread_id": "long-task",
                "tool_call_id": "spawn-long",
                "task_name": "Audit",
                "prompt": prompt,
            },
        ),
        store,
    )
    child = store.get_conversation(child_id)
    assert len(child.labels["omnigent.codex_native.prompt"]) == 256
    [delegated] = store.list_items(parent.id, type="resource_event").data
    assert delegated.data.resource["task_input"] == prompt
    assert delegated.data.resource["task_input_ref"] == {
        "conversation_id": parent.id,
        "item_id": source.id,
    }
    original = dict(delegated.data.resource)
    [original_handoff] = store.list_items(child_id, type="message").data
    followup_prompt = "Steering instructions " * 100
    await _persist_external_codex_subagent_start(
        parent.id,
        parent,
        SessionEventInput(
            type="external_codex_subagent_start",
            data={
                "thread_id": "long-task",
                "tool_call_id": "steer-long",
                "prompt": followup_prompt,
            },
        ),
        store,
    )
    first, second = store.list_items(parent.id, type="resource_event").data
    assert first.data.resource == original
    assert second.data.resource["dispatch_id"] == "steer-long"
    assert second.data.resource["task_input"] == followup_prompt
    first_handoff, second_handoff = store.list_items(child_id, type="message").data
    assert first_handoff.id == original_handoff.id
    assert first_handoff.data.content == [{"type": "input_text", "text": prompt}]
    assert second_handoff.data.content == [{"type": "input_text", "text": followup_prompt}]


@pytest.mark.asyncio
@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-47e543998375c9"
)
async def test_complete_activity_refresh_skips_source_authorization_and_reads(
    client,
    db_uri: str,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from unittest.mock import AsyncMock

    from omnigent.server.routes.sessions import routes_items
    from omnigent.server.subagent_activity import recover_subagent_activity

    store = SqlAlchemyConversationStore(db_uri)
    parent = store.create_conversation()
    child = store.create_conversation(parent_conversation_id=parent.id)
    store.append(
        child.id,
        [
            NewConversationItem(
                type="message",
                response_id="input",
                data=MessageData(
                    role="user",
                    content=[{"type": "input_text", "text": "Complete input " * 40}],
                ),
            )
        ],
    )
    await record_subagent_activity(child.id, "delegated", store)
    await record_subagent_activity(child.id, "returned", store, turn_id="answer")
    initial = store.list_items(parent.id).data[-1]
    authorize = AsyncMock(return_value=True)
    [incomplete] = await recover_subagent_activity(parent.id, [initial], store, authorize)
    authorize.assert_awaited_once_with(child.id)
    assert "result_text" not in incomplete.data.resource
    for index, text in enumerate(("First report part", "Second report part")):
        await _persist_external_conversation_items(
            child.id,
            [
                SessionEventInput(
                    type="external_conversation_item",
                    data={
                        "source_id": f"complete-part-{index}",
                        "response_id": "answer",
                        "item_type": "message",
                        "item_data": {
                            "role": "assistant",
                            "phase": "final_answer",
                            "agent": "worker",
                            "content": [{"type": "output_text", "text": text}],
                        },
                    },
                )
            ],
            store,
        )
    rows = store.list_items(parent.id).data
    assert all(row.data.resource["task_input_captured"] is True for row in rows)
    assert len(rows[-1].data.resource["result_parts"]) == 2
    assert rows[-1].id == initial.id

    point_read = Mock()
    child_read = Mock()
    access_calls = Mock()
    get_item = SqlAlchemyConversationStore.get_item
    get_conversation = SqlAlchemyConversationStore.get_conversation
    require_access = routes_items._require_access_and_level

    def read_item(self, conversation_id, item_id):
        point_read(conversation_id, item_id)
        return get_item(self, conversation_id, item_id)

    def read_conversation(self, conversation_id):
        if conversation_id == child.id:
            child_read(conversation_id)
        return get_conversation(self, conversation_id)

    async def check_access(user_id, session_id, *args):
        access_calls(session_id)
        return await require_access(user_id, session_id, *args)

    monkeypatch.setattr(SqlAlchemyConversationStore, "get_item", read_item)
    monkeypatch.setattr(SqlAlchemyConversationStore, "get_conversation", read_conversation)
    monkeypatch.setattr(routes_items, "_require_access_and_level", check_access)
    authorize.reset_mock()
    # Complete rows neither consume recovery budget nor resolve their sources.
    projected = await recover_subagent_activity(parent.id, rows * 40, store, authorize)
    assert projected == rows * 40
    authorize.assert_not_awaited()
    for _ in range(3):
        response = await client.get(f"/v1/sessions/{parent.id}/items")
        assert response.status_code == 200, response.text
        returned = response.json()["data"][-1]
        assert returned["resource"]["result_text"] == "First report part\n\nSecond report part"
    assert [call.args[0] for call in access_calls.call_args_list] == [parent.id] * 3
    point_read.assert_not_called()
    child_read.assert_not_called()


@pytest.mark.asyncio
@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-0565046de18508"
)
async def test_progress_shorter_final_atomic_replacement_and_old_turn_guard(db_uri):
    store = SqlAlchemyConversationStore(db_uri)
    parent = store.create_conversation()
    child = store.create_conversation(parent_conversation_id=parent.id)
    store.append(
        child.id,
        [
            NewConversationItem(
                type="message",
                response_id="t-final",
                data=MessageData(
                    role="user", content=[{"type": "input_text", "text": "Do the task"}]
                ),
            )
        ],
    )
    await record_subagent_activity(child.id, "delegated", store)
    [progress] = store.append(
        child.id,
        [
            NewConversationItem(
                type="message",
                response_id="t-final",
                data=MessageData(
                    role="assistant",
                    agent="worker",
                    phase="commentary",
                    content=[{"type": "output_text", "text": "Long progress details"}],
                ),
            )
        ],
    )
    await record_subagent_activity(
        child.id, "returned", store, turn_id="t-final", status="completed"
    )
    returned = store.list_items(parent.id).data[-1]
    assert "result_text" not in returned.data.resource
    legacy = {
        **returned.data.resource,
        "result_text": "A long historical report",
        "result_finality": "unknown",
        "result_ref": {"conversation_id": child.id, "item_id": progress.id},
        "result_refs": [{"conversation_id": child.id, "item_id": progress.id}],
    }
    assert store.enrich_resource_event(parent.id, returned.id, legacy)
    [final] = store.append(
        child.id,
        [
            NewConversationItem(
                type="message",
                response_id="t-final",
                data=MessageData(
                    role="assistant",
                    agent="worker",
                    phase="final_answer",
                    content=[{"type": "output_text", "text": "Done"}],
                ),
            )
        ],
    )
    for _ in range(2):
        await record_subagent_activity(
            child.id, "returned", store, turn_id="t-final", status="completed"
        )
    updated = store.get_item(parent.id, returned.id)
    assert updated.data.resource["result_text"] == "Done"
    assert updated.data.resource["result_refs"] == [
        {"conversation_id": child.id, "item_id": final.id}
    ]
    assert (
        len(
            [
                row
                for row in store.list_items(parent.id).data
                if row.data.event_type.endswith("returned")
            ]
        )
        == 1
    )
    assert (
        store.enrich_resource_event(
            parent.id,
            returned.id,
            {
                **updated.data.resource,
                "turn_id": "another-turn",
                "result_finality": "handback",
                "result_text": "Wrong",
            },
        )
        is None
    )


@pytest.mark.asyncio
@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-838084ddaee0d2"
)
async def test_native_missing_task_summary_uses_nonblocking_cached_title_coordinator(
    db_uri: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    from omnigent.server.routes._sessions.orchestration import (
        _persist_external_codex_subagent_start,
    )

    store = SqlAlchemyConversationStore(db_uri)
    agent_id = "1234567890abcdef1234567890abcdef"
    parent = store.create_conversation(agent_id=agent_id)
    coordinator = Mock()
    monkeypatch.setattr("omnigent.server.subagent_activity.session_stream.publish", Mock())
    body = SessionEventInput(
        type="external_codex_subagent_start",
        data={
            "thread_id": "native-child",
            "tool_call_id": "spawn",
            "prompt": "Please inspect all navigation behavior and report exact risks.",
        },
    )
    child_id = await _persist_external_codex_subagent_start(
        parent.id, parent, body, store, background_title_coordinator=coordinator
    )
    coordinator.schedule_task_summary.assert_called_once_with(
        session_id=child_id,
        prompt=body.data["prompt"],
        agent_id=agent_id,
        harness_override="codex-native",
        sub_agent_name="Codex",
    )
    assert "task_summary" not in child_metadata(store.get_conversation(child_id))
    store.set_task_summary(child_id, "Navigation review")
    assert child_metadata(store.get_conversation(child_id))["task_summary"] == "Navigation review"
    await _persist_external_codex_subagent_start(
        parent.id,
        parent,
        SessionEventInput(
            type="external_codex_subagent_start",
            data={
                "thread_id": "native-child",
                "tool_call_id": "steer",
                "prompt": "Please also inspect mobile.",
            },
        ),
        store,
        background_title_coordinator=coordinator,
    )
    coordinator.schedule_task_summary.assert_called_once()
    assert (
        store.get_conversation(child_id).labels["omnigent.subagent.card_summary"]
        == "Navigation review"
    )


@pytest.mark.parametrize("allowed", [False, True])
@pytest.mark.asyncio
@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-8840ca197c3c0c"
)
async def test_loaded_child_summary_uses_original_authorized_input_and_cached_generator(
    db_uri: str, allowed: bool
) -> None:
    from unittest.mock import AsyncMock

    from omnigent.server.routes._sessions.orchestration import (
        _schedule_missing_child_task_summaries,
    )

    store = SqlAlchemyConversationStore(db_uri)
    parent = store.create_conversation()
    child = store.create_conversation(parent_conversation_id=parent.id)
    original = "Please review the original navigation and keep the task identity."
    store.append(
        child.id,
        [
            NewConversationItem(
                type="message",
                response_id="first",
                data=MessageData(
                    role="user",
                    content=[{"type": "input_text", "text": original}],
                ),
            ),
            NewConversationItem(
                type="message",
                response_id="steer",
                data=MessageData(
                    role="user",
                    content=[{"type": "input_text", "text": "Working agreement update"}],
                ),
            ),
        ],
    )
    coordinator = Mock()
    can_read = AsyncMock(return_value=allowed)
    await _schedule_missing_child_task_summaries([child], store, coordinator, can_read)
    can_read.assert_awaited_once_with(child.id)
    if allowed:
        coordinator.schedule_task_summary.assert_called_once_with(
            session_id=child.id,
            prompt=original,
            agent_id=None,
            sub_agent_name=None,
        )
        store.set_task_summary(child.id, "Navigation review")
        await _schedule_missing_child_task_summaries(
            [store.get_conversation(child.id)], store, coordinator, can_read
        )
        coordinator.schedule_task_summary.assert_called_once()
    else:
        coordinator.schedule_task_summary.assert_not_called()


@pytest.mark.asyncio
@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-6c4ead017259fa"
)
async def test_child_summary_fill_runs_in_background_once_per_child(db_uri: str) -> None:
    """A child list read starts the fill and returns; a concurrent read does not repeat it."""
    from unittest.mock import AsyncMock

    from omnigent.server.routes._sessions.orchestration import (
        _CHILD_SUMMARY_TASKS,
        _start_missing_child_task_summaries,
    )

    store = SqlAlchemyConversationStore(db_uri)
    parent = store.create_conversation()
    child = store.create_conversation(parent_conversation_id=parent.id)
    store.append(
        child.id,
        [
            NewConversationItem(
                type="message",
                response_id="first",
                data=MessageData(
                    role="user",
                    content=[{"type": "input_text", "text": "Review the navigation code"}],
                ),
            )
        ],
    )
    release = asyncio.Event()

    async def wait_then_allow(child_id: str) -> bool:
        await release.wait()
        return True

    can_read = AsyncMock(side_effect=wait_then_allow)
    coordinator = Mock()
    _start_missing_child_task_summaries([child], store, coordinator, can_read)
    _start_missing_child_task_summaries([child], store, coordinator, can_read)
    fills = list(_CHILD_SUMMARY_TASKS)
    assert len(fills) == 1 and not fills[0].done()
    release.set()
    await asyncio.gather(*fills)
    can_read.assert_awaited_once_with(child.id)
    assert store.get_conversation(child.id).task_summary


@pytest.mark.asyncio
@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-286d36aadadd5a"
)
async def test_pending_summary_steering_cannot_mask_later_generated_card_name(db_uri) -> None:
    from omnigent.server.routes._sessions.orchestration import (
        _persist_external_codex_subagent_start,
    )

    store = SqlAlchemyConversationStore(db_uri)
    parent = store.create_conversation(agent_id="1234567890abcdef1234567890abcdef")
    coordinator = Mock()
    body = SessionEventInput(
        type="external_codex_subagent_start",
        data={
            "thread_id": "summary-race",
            "tool_call_id": "spawn",
            "prompt": "Please review navigation carefully and report the resulting behavior.",
        },
    )
    child_id = await _persist_external_codex_subagent_start(
        parent.id,
        parent,
        body,
        store,
        background_title_coordinator=coordinator,
    )
    store.set_task_summary(child_id, "Delegated task")
    store.set_labels(child_id, {"omnigent.subagent.card_summary": "Delegated task"})
    await _persist_external_codex_subagent_start(
        parent.id,
        parent,
        SessionEventInput(
            type="external_codex_subagent_start",
            data={
                "thread_id": "summary-race",
                "tool_call_id": "steer",
                "prompt": "Working agreement update",
            },
        ),
        store,
        background_title_coordinator=coordinator,
    )
    store.set_task_summary(child_id, "Navigation review")
    assert child_metadata(store.get_conversation(child_id))["card_summary"] == "Navigation review"


@pytest.mark.asyncio
async def test_child_list_backfills_legacy_raw_summary_once_with_title_preference(
    client, app, db_uri, monkeypatch
) -> None:
    import asyncio
    from unittest.mock import AsyncMock

    from omnigent.server.routes._sessions.orchestration import _CHILD_SUMMARY_TASKS

    store = SqlAlchemyConversationStore(db_uri)
    parent = store.create_conversation()
    original = (
        "Please inspect navigation, preserve every draft and validate the original task. " * 5
    )
    child = store.create_conversation(
        kind="sub_agent",
        parent_conversation_id=parent.id,
        labels={
            "omnigent.subagent.card_summary": original,
            "omnigent.subagent.task_summary": original,
        },
    )
    store.set_task_summary(child.id, original)
    [source] = store.append(
        child.id,
        [
            NewConversationItem(
                type="message",
                response_id="initial",
                data=MessageData(
                    role="user",
                    content=[{"type": "input_text", "text": original}],
                ),
            )
        ],
    )
    coordinator = app.state.background_title_coordinator
    generated = AsyncMock(return_value="Navigation review")
    monkeypatch.setattr(coordinator, "_generator", generated)
    path = f"/v1/sessions/{parent.id}/child_sessions"
    disabled = await client.get(path, headers={"x-omnigent-background-session-titles": "off"})
    assert disabled.status_code == 200
    generated.assert_not_called()
    assert store.get_conversation(child.id).task_summary == original
    enabled = await client.get(path)
    assert enabled.status_code == 200
    # The list read only starts the fill; wait for it, then for the generator it schedules.
    await asyncio.gather(*tuple(_CHILD_SUMMARY_TASKS))
    await asyncio.gather(*tuple(coordinator._pending))
    generated.assert_awaited_once()
    assert generated.call_args.args[0].prompt == original
    refreshed = await client.get(path)
    assert refreshed.json()["data"][0]["task_summary"] == "Navigation review"
    generated.assert_awaited_once()
    assert store.get_item(child.id, source.id).data.content[0]["text"] == original
    legacy = store.get_conversation(child.id).labels["omnigent.subagent.legacy_task_summary"]
    assert legacy and original.startswith(legacy)
