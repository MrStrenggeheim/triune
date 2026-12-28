# Modified for Triune.
"""Web events reach the parent's native connection with child identity intact."""

from __future__ import annotations

import asyncio
from pathlib import Path
from unittest.mock import AsyncMock

import httpx
import pytest
from starlette.datastructures import Headers

from omnigent.errors import OmnigentError
from omnigent.harnesses.codex_native import bridge
from omnigent.native.communication import NATIVE_INPUT_CLIENT_ID_PREFIX
from omnigent.runner import create_runner_app
from omnigent.runner.native import child_controls
from omnigent.runtime import pending_inputs
from omnigent.server.auth import LEVEL_EDIT, LEVEL_READ
from omnigent.server.routes import sessions
from omnigent.server.routes._sessions import orchestration
from omnigent.server.routes.sessions import routes_events
from omnigent.server.schemas import SessionEventInput
from omnigent.server.startup_inputs import StartupInputContext
from omnigent.stores.conversation_store.sqlalchemy_store import SqlAlchemyConversationStore
from omnigent.stores.permission_store.sqlalchemy_store import SqlAlchemyPermissionStore
from tests.runner.conftest import _runner_client
from tests.runner.test_native_child_controls import _native_client
from tests.server.helpers import create_test_agent
from tests.server.integration.test_message_queue import message
from tests.server.integration.test_sessions_attribution import _bind_runner


@pytest.mark.parametrize(
    "action",
    [
        "reply",
        "steer",
        "stop",
        "stale_stop",
        "v2",
        "changed",
        "claude",
        "queued",
        "lost_ack",
        "successor",
    ],
)
async def test_browser_child_event_uses_native_parent_with_truthful_receipts(
    app,
    client: httpx.AsyncClient,
    db_uri: str,
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
    action: str,
):
    agent = await create_test_agent(client)
    store = SqlAlchemyConversationStore(db_uri)
    parent = store.create_conversation(agent_id=agent["id"])
    child = store.create_conversation(
        agent_id=agent["id"],
        kind="sub_agent",
        parent_conversation_id=parent.id,
        sub_agent_name="general-purpose",
        labels={
            "omnigent.wrapper": "claude-code-native-ui-subagent"
            if action == "claude"
            else "codex-native-ui-subagent",
            "omnigent.codex_native.subagent_thread_id": "native-child",
        },
    )
    _bind_runner(db_uri, parent.id)
    runner_headers = _bind_runner(db_uri, child.id)
    monkeypatch.setattr(bridge, "_BRIDGE_ROOT", tmp_path / "bridges")
    bridge_dir = bridge.bridge_dir_for_bridge_id(parent.id)
    parent_state = bridge.CodexNativeBridgeState(
        session_id=parent.id,
        socket_path="ws://127.0.0.1:9999",
        thread_id="native-parent",
        codex_home=str(tmp_path / "codex"),
        active_turn_id="parent-turn",
    )
    bridge.write_bridge_state(bridge_dir, parent_state)
    native = _native_client(
        state="idle" if action in {"reply", "changed", "queued", "lost_ack"} else "active",
        side=action != "v2",
        v2=True if action == "v2" else None,
    )
    monkeypatch.setattr(child_controls, "client_for_transport", lambda *a, **kw: native)
    lookups: list[str | None] = []
    find_child = child_controls.NativeChildControls._child

    async def record_lookup(self, parent_id, child_id, mapping=None):
        lookups.append(mapping)
        return await find_child(self, parent_id, child_id, mapping)

    monkeypatch.setattr(child_controls.NativeChildControls, "_child", record_lookup)
    initialize = AsyncMock()
    stop_parent = AsyncMock()
    monkeypatch.setattr(routes_events, "_ensure_runner_session_initialized", initialize)
    monkeypatch.setattr(routes_events, "_stop_host_runner_intentionally", stop_parent)
    runner = create_runner_app(server_client=client)
    stable_id = "d" * 32
    content = [{"type": "input_text", "text": "  Targeted instruction"}]
    payload = (
        {
            "type": "message",
            "data": {
                "role": "user",
                "content": content,
                "stable_id": stable_id,
                "native_child_action": "steer" if action in {"steer", "changed"} else "message",
            },
        }
        if action not in {"stop", "stale_stop"}
        else {
            "type": "stop_session",
            "data": {"response_id": "codex_old" if action == "stale_stop" else "codex_child-turn"},
        }
    )
    async with _runner_client(runner) as runner_client:
        monkeypatch.setattr(sessions, "_get_runner_client", AsyncMock(return_value=runner_client))
        if action in {"queued", "lost_ack", "successor"}:
            if action == "lost_ack":
                post = runner_client.post

                async def drop_ack(*args, **kwargs):
                    result = await post(*args, **kwargs)
                    assert result.status_code == 202
                    raise httpx.ReadTimeout("Child accepted the reply before disconnecting")

                monkeypatch.setattr(runner_client, "post", drop_ack)
            monkeypatch.setitem(orchestration._session_status_cache, child.id, "running")
            try:
                await _exercise_queued_reply(app, client, child.id, runner_headers, native, action)
                initialize.assert_not_awaited()
                stop_parent.assert_not_awaited()
                assert bridge.read_bridge_state(bridge_dir) == parent_state
            finally:
                await app.state.startup_inputs.shutdown()
            return
        response = await client.post(f"/v1/sessions/{child.id}/events", json=payload)
        refused = action in {"v2", "changed", "claude", "stale_stop"}
        assert response.status_code == (409 if refused else 202), response.text
        capability_response = await client.get(
            f"/v1/sessions/{child.id}/native-child-capabilities"
        )
        assert capability_response.status_code == 200, capability_response.text
        assert capability_response.json()["version"] == 1
        assert capability_response.json()["can_stop"] == (
            action in {"steer", "stop", "stale_stop", "v2"}
        )
        if action == "stale_stop":
            assert not any(
                call.args[0] == "turn/interrupt" for call in native.request.await_args_list
            )
        initialize.assert_not_awaited()
        stop_parent.assert_not_awaited()
        if action == "stop":
            assert [
                call.args[1]
                for call in native.request.await_args_list
                if call.args[0] == "turn/interrupt"
            ] == [{"threadId": "native-child", "turnId": "child-turn"}]
        assert not store.list_items(child.id).data
        if action in {"reply", "steer"}:
            pending = pending_inputs.snapshot_for(child.id)
            assert len(pending) == 1 and pending[0]["content"] == content
            assert response.json()["pending_id"] == pending[0]["pending_id"]
            repeated = await client.post(f"/v1/sessions/{child.id}/events", json=payload)
            assert repeated.status_code == 202 and repeated.json() == response.json()
            conflicting = {
                **payload,
                "data": {
                    **payload["data"],
                    "content": [{"type": "input_text", "text": "different"}],
                },
            }
            assert (
                await client.post(f"/v1/sessions/{child.id}/events", json=conflicting)
            ).status_code == 409
            writes = [
                call for call in native.request.await_args_list if call.args[0].startswith("turn/")
            ]
            assert len(writes) == 1
            capabilities = await orchestration._native_child_capabilities_for_snapshot(
                store.get_conversation(child.id),
                store,
                None,
            )
            assert capabilities["version"] == 1
            assert capabilities["can_reply" if action == "reply" else "can_steer"]
        else:
            assert not pending_inputs.snapshot_for(child.id)
    # The server hands the runner each child row, so no probe pages through siblings.
    assert lookups and None not in lookups
    assert bridge.read_bridge_state(bridge_dir) == parent_state


async def _exercise_queued_reply(app, client, sid, runner_headers, native, action):
    startup = app.state.startup_inputs
    store = startup.conversations
    queue = startup.message_queue
    path = f"/v1/sessions/{sid}"
    body = message("  Targeted instruction")
    stable_id = body["stableId"]
    binding = (await client.get(path)).json()["queue_binding"]
    headers = {"X-Triune-Expected-Queue-Binding": binding}
    posted = await client.post(path + "/queued-messages", json=body, headers=headers)
    assert posted.status_code == 201, posted.text
    assert not store.list_pending_inputs(sid)
    orchestration._session_status_cache[sid] = "idle"
    await queue.status(app, sid, "idle", "codex_previous")
    await asyncio.gather(*startup._deliveries.values())

    def turns():
        return [
            call.args
            for call in native.request.await_args_list
            if call.args[0].startswith("turn/")
        ]

    if action == "successor":
        assert not turns()
        assert store.get_item(sid, stable_id).status == "failed"
        assert not pending_inputs.snapshot_for(sid)
        return
    assert turns() == [
        (
            "turn/start",
            {
                "threadId": "native-child",
                "input": [{"type": "text", "text": body["text"]}],
                "clientUserMessageId": NATIVE_INPUT_CLIENT_ID_PREFIX + stable_id,
            },
        )
    ]
    assert store.get_item(sid, stable_id).status == "incomplete"
    pending_inputs.reset_for_tests()
    await queue.recover_all(app)
    unrelated = await client.post(
        path + "/events",
        headers=runner_headers,
        json={
            "type": "external_conversation_item",
            "data": {
                "item_type": "message",
                "source_id": "unrelated-native-input",
                "item_data": {"role": "user", "content": body["event"]["data"]["content"]},
                "response_id": "codex_unrelated",
            },
        },
    )
    assert unrelated.status_code == 202, unrelated.text
    assert store.get_item(sid, stable_id).status == "incomplete"
    assert queue.store.read(sid)["inflight"] == stable_id
    echo = await client.post(
        path + "/events",
        headers=runner_headers,
        json={
            "type": "external_conversation_item",
            "data": {
                "item_type": "message",
                "source_id": "actual-native-reply",
                "item_data": {"role": "user", "content": body["event"]["data"]["content"]},
                "response_id": "codex_new-child-turn",
                "input_stable_id": stable_id,
            },
        },
    )
    assert echo.status_code == 202, echo.text
    [receipt] = [
        item for item in store.list_items(sid, type="message").data if item.data.input_stable_id
    ]
    assert receipt.id != stable_id and receipt.data.input_stable_id == stable_id
    replay = await client.post(path + "/events", json=body["event"], headers=headers)
    assert replay.status_code == 202 and replay.json()["item_id"] == receipt.id, replay.text
    repeated = await client.post(path + "/queued-messages", json=body, headers=headers)
    assert repeated.status_code == 201 and repeated.json()["data"] == []
    replay = await client.post(path + "/events", json=body["event"], headers=headers)
    assert replay.status_code == 202 and replay.json()["item_id"] == receipt.id, replay.text
    conflicting = message("different child instruction", stable_id=stable_id)
    refused = await client.post(path + "/events", json=conflicting["event"], headers=headers)
    assert refused.status_code == 409, refused.text
    assert not store.list_pending_inputs(sid)
    assert len(turns()) == 1


async def test_saved_child_reply_requires_exact_pending_input(app):
    startup = app.state.startup_inputs
    store = startup.conversations
    parent = store.create_conversation()
    child = store.create_conversation(
        kind="sub_agent",
        parent_conversation_id=parent.id,
        labels={
            "omnigent.wrapper": "codex-native-ui-subagent",
            "omnigent.codex_native.subagent_thread_id": "native-child",
        },
    )
    event = SessionEventInput.model_validate(message("original")["event"])
    item = await startup.enqueue(child.id, event, user_id="alice", headers=Headers(), first=False)
    runner = AsyncMock()

    async def forward(body, author="alice"):
        return await orchestration._forward_native_child_event(
            child,
            body,
            runner,
            created_by=author,
            conversation_store=store,
            startup_input=StartupInputContext(app, Headers(), author, item.id),
        )

    for fields in (
        {"stable_id": "f" * 32},
        {"content": [{"type": "input_text", "text": "edited"}]},
        {"content": [{"type": "input_file", "file_id": "private"}]},
        {"native_child_action": "steer"},
        {"response_id": "codex_previous"},
    ):
        with pytest.raises(OmnigentError):
            await forward(SessionEventInput(type="message", data={**event.data, **fields}))
    with pytest.raises(OmnigentError):
        await forward(event, "bob")
    assert store.get_item(child.id, item.id).status == "in_progress"
    await startup.cancel(child.id, "stop")
    stale = await forward(event)
    assert stale.item_id is None and stale.pending_id is None
    assert not pending_inputs.snapshot_for(child.id)
    runner.post.assert_not_awaited()


async def test_child_queue_rechecks_parent_edit_permission(
    auth_client, auth_app, db_uri, monkeypatch
):
    alice = "alice@example.test"
    headers = {"X-Forwarded-Email": alice}
    agent = await create_test_agent(auth_client, user=alice)
    startup = auth_app.state.startup_inputs
    store = startup.conversations
    parent = store.create_conversation(agent_id=agent["id"])
    child = store.create_conversation(
        kind="sub_agent",
        parent_conversation_id=parent.id,
        agent_id=agent["id"],
        labels={
            "omnigent.wrapper": "codex-native-ui-subagent",
            "omnigent.codex_native.subagent_thread_id": "native-child",
        },
    )
    permissions = SqlAlchemyPermissionStore(db_uri)
    permissions.grant(alice, parent.id, LEVEL_READ)
    path = f"/v1/sessions/{child.id}/queued-messages"
    body = message("private follow-up")
    assert (await auth_client.post(path, headers=headers, json=body)).status_code == 403
    permissions.grant(alice, parent.id, LEVEL_EDIT)
    monkeypatch.setitem(orchestration._session_status_cache, child.id, "running")
    runner = AsyncMock()

    async def revoke_during_lookup(session_id, *args, **kwargs):
        assert session_id == parent.id
        permissions.grant(alice, parent.id, LEVEL_READ)
        return runner

    lookup = AsyncMock(side_effect=revoke_during_lookup)
    monkeypatch.setattr(sessions, "_get_runner_client", lookup)
    try:
        posted = await auth_client.post(path, headers=headers, json=body)
        assert posted.status_code == 201, posted.text
        await startup.message_queue.status(auth_app, child.id, "idle", "codex_previous")
        await asyncio.gather(*startup._deliveries.values())
        lookup.assert_awaited()
        runner.post.assert_not_awaited()
        saved = store.get_item(child.id, body["stableId"])
        assert saved.created_by == alice and saved.status == "failed"
    finally:
        await startup.shutdown()


async def test_native_child_capabilities_require_read_and_actions_require_edit(
    auth_client: httpx.AsyncClient,
    db_uri: str,
    monkeypatch: pytest.MonkeyPatch,
):
    store = SqlAlchemyConversationStore(db_uri)
    parent = store.create_conversation()
    child = store.create_conversation(
        kind="sub_agent",
        parent_conversation_id=parent.id,
        sub_agent_name="Explore",
        labels={"omnigent.wrapper": "claude-code-native-ui-subagent"},
    )
    permissions = SqlAlchemyPermissionStore(db_uri)
    reader = "native-reader@example.test"
    permissions.ensure_user(reader)
    permissions.grant(reader, parent.id, LEVEL_READ)
    lookup = AsyncMock()
    monkeypatch.setattr(sessions, "_get_runner_client", lookup)
    path = f"/v1/sessions/{child.id}"
    response = await auth_client.get(
        path + "/native-child-capabilities",
        headers={"X-Forwarded-Email": reader},
    )
    assert response.status_code == 200
    assert response.json()["reason"] == "native_child_one_shot"
    for identity in ("unrelated@example.test",):
        response = await auth_client.get(
            path + "/native-child-capabilities",
            headers={"X-Forwarded-Email": identity},
        )
        assert response.status_code == 404
    response = await auth_client.post(
        path + "/events",
        headers={"X-Forwarded-Email": reader},
        json={"type": "stop_session"},
    )
    assert response.status_code == 403
    lookup.assert_not_awaited()
