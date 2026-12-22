"""Cancelled system inputs must never become recoverable composer drafts."""

from uuid import uuid4

import pytest

from omnigent.entities.communication import MessageCommunication
from omnigent.entities.conversation import MessageData, NewConversationItem
from omnigent.stores.conversation_store import PENDING_INPUT_RESPONSE_ID
from tests.server.integration.test_managed_launch_failure_teardown import (
    _Env,
)
from tests.server.integration.test_managed_launch_failure_teardown import (
    teardown_env as teardown_env,
)
from tests.server.integration.test_managed_startup_inputs import (
    _create,
)
from tests.server.integration.test_managed_startup_inputs import (
    startup_env as startup_env,
)


@pytest.mark.asyncio
@pytest.mark.parametrize("reason", ["interrupt", "stop"])
async def test_cancelled_system_inputs_are_never_drafts(startup_env: _Env, reason: str) -> None:
    env = startup_env
    sid = await _create(env)
    store = env.conv_store
    [manual] = store.list_pending_inputs(sid)
    assert isinstance(manual.data, MessageData)
    content = manual.data.content

    def wake() -> NewConversationItem:
        identity = uuid4().hex
        return NewConversationItem(
            type="message",
            stable_id=identity,
            response_id=PENDING_INPUT_RESPONSE_ID,
            status="in_progress",
            data=MessageData(
                role="user",
                # Identical text exercises attribution independent of content.
                content=content,
                communication=MessageCommunication(
                    kind="system",
                    message_id=identity,
                    destination_conversation_id=sid,
                    source_conversation_id=uuid4().hex,
                    source_resource_scope={"private": True},
                    task_id="native_child_completion",
                ),
            ),
        )

    older, newer = store.append(sid, [wake(), wake()])
    await env.app.state.startup_inputs.cancel(sid, reason)
    path = f"/v1/sessions/{sid}/startup-input-receipts"
    legacy = await env.client.get(path, params={"limit": 1, "include_peer_failures": True})
    legacy.raise_for_status()
    [draft] = legacy.json()["data"]
    assert not legacy.json()["has_more"]
    assert draft["item_id"] == manual.id
    assert draft["content"] == manual.data.content
    assert "communication" not in draft

    params = {"limit": 2, "include_system_receipts": True}
    system = await env.client.get(path, params=params)
    system.raise_for_status()
    assert system.json()["has_more"]
    for row, item in zip(system.json()["data"], [newer, older], strict=True):
        assert row == {
            "item_id": item.id,
            "created_at": item.created_at,
            "position": item.position,
            "state": "cancelled_before_sending",
            "reason": reason,
            "cancelled_at": draft["cancelled_at"],
            "communication": {"kind": "system"},
            "user_authored": False,
            "content": [],
        }
    tail = await env.client.get(path, params={**params, "before_position": older.position})
    assert tail.json() == {"data": [draft], "has_more": False}
