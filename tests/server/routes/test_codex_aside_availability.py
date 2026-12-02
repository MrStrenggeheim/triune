# Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).

"""Availability changes affect only a direct Codex aside's metadata."""

from __future__ import annotations

import asyncio
from typing import Any

import httpx
import pytest

from omnigent.entities import MessageData, NewConversationItem
from omnigent.harnesses.codex_native.side_chat import (
    SIDE_CHAT_DISPLAY_NAME,
    TERMINAL_ONLY_SIDE_CHAT_LABEL,
)
from omnigent.runner.identity import RUNNER_TUNNEL_TOKEN_HEADER, token_bound_runner_id
from omnigent.runtime import session_stream
from omnigent.server.routes._sessions.helpers import (
    CODEX_SIDE_CHAT_OBSERVATION_LOST_LABEL,
    CODEX_SIDE_CHAT_ORIGIN_LABEL,
)
from omnigent.stores.conversation_store.sqlalchemy_store import SqlAlchemyConversationStore
from tests.server.helpers import create_test_agent


@pytest.mark.asyncio
async def test_direct_aside_observation_loss_is_scoped_and_latched(
    client: httpx.AsyncClient, db_uri: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    agent = await create_test_agent(client)
    store = SqlAlchemyConversationStore(db_uri)
    token = "codex-aside-current"
    runner_id = token_bound_runner_id(token)
    headers = {RUNNER_TUNNEL_TOKEN_HEADER: token}
    parent, other_parent = [
        store.create_conversation(
            agent_id=agent["id"],
            runner_id=runner_id,
            labels={"omnigent.wrapper": "codex-native-ui"},
        )
        for _ in range(2)
    ]
    path = f"/v1/sessions/{parent.id}/events"

    async def register(
        thread_id: str, terminal_only: bool | None, *, native_parent: str = "native-parent"
    ) -> str:
        data: dict[str, Any] = {
            "thread_id": thread_id,
            "parent_thread_id": native_parent,
            "agent_nickname": SIDE_CHAT_DISPLAY_NAME,
        }
        if terminal_only is not None:
            data["terminal_only_side_chat"] = terminal_only
        response = await client.post(
            path, json={"type": "external_codex_subagent_start", "data": data}, headers=headers
        )
        assert response.status_code == 202, response.text
        return response.json()["child_session_id"]

    async def lose(
        thread_id: str = "native-child",
        native_parent: str = "native-parent",
        *,
        event_path: str = path,
        request_headers: dict[str, str] = headers,
    ) -> httpx.Response:
        return await client.post(
            event_path,
            headers=request_headers,
            json={
                "type": "external_codex_side_chat_observation_lost",
                "data": {"thread_id": thread_id, "parent_thread_id": native_parent},
            },
        )

    child_id = await register("native-child", True)
    child_path = f"/v1/sessions/{child_id}"
    web_id = await register("web-side", None)
    other_id = await register("other-direct", False, native_parent="native-replacement")
    early_loss_id = await register("early-loss", True)
    early_loss = await lose("early-loss")
    assert early_loss.status_code == 202 and early_loss.json() == {"queued": False}
    assert await register("early-loss", False) == early_loss_id
    early = store.get_conversation(early_loss_id)
    assert early.labels[CODEX_SIDE_CHAT_OBSERVATION_LOST_LABEL] == "1"
    assert early.labels[TERMINAL_ONLY_SIDE_CHAT_LABEL] == "1"
    discovered = store.get_conversation(child_id)
    assert discovered.labels[CODEX_SIDE_CHAT_ORIGIN_LABEL] == "direct_tui"
    assert discovered.labels[TERMINAL_ONLY_SIDE_CHAT_LABEL] == "1"
    assert CODEX_SIDE_CHAT_OBSERVATION_LOST_LABEL not in discovered.labels

    store.append(
        child_id,
        [
            NewConversationItem(
                type="message",
                response_id="codex_confirmed_turn",
                data=MessageData(
                    role="assistant",
                    agent="codex-native-ui",
                    content=[{"type": "output_text", "text": "Saved reply"}],
                ),
            )
        ],
    )
    failure = await client.post(
        f"{child_path}/events",
        headers=headers,
        json={
            "type": "external_session_status",
            "data": {
                "status": "failed",
                "response_id": "codex_confirmed_turn",
                "output": "Confirmed provider failure",
            },
        },
    )
    assert failure.status_code == 202, failure.text
    before = (await client.get(child_path)).json()
    assert before["last_task_error"]["message"] == "Confirmed provider failure"
    parent_items = store.list_items(parent.id).data
    child_items = store.list_items(child_id).data
    published: list[tuple[str, dict[str, Any]]] = []
    monkeypatch.setattr(
        session_stream, "publish", lambda sid, event: published.append((sid, event))
    )

    forged_upgrade = await client.post(
        path,
        json={
            "type": "external_codex_subagent_start",
            "data": {
                "thread_id": "native-child",
                "parent_thread_id": "native-parent",
                "agent_nickname": SIDE_CHAT_DISPLAY_NAME,
                "terminal_only_side_chat": False,
            },
        },
    )
    assert forged_upgrade.status_code == 403, forged_upgrade.text
    assert await register("native-child", False) == child_id
    assert await register("native-child", True) == child_id
    assert store.get_conversation(child_id).labels[TERMINAL_ONLY_SIDE_CHAT_LABEL] == "0"
    for wrong_headers in ({}, {RUNNER_TUNNEL_TOKEN_HEADER: "previous-runner"}):
        response = await lose(request_headers=wrong_headers)
        assert response.status_code == 403, response.text
    invalid = await lose(native_parent="")
    assert invalid.status_code == 400, invalid.text

    for response in (
        await lose("unknown"),
        await lose("web-side"),
        await lose("other-direct"),
        await lose(event_path=f"/v1/sessions/{other_parent.id}/events"),
        await lose(event_path=f"{child_path}/events"),
    ):
        assert response.status_code == 202 and response.json() == {"queued": False}
    assert store.get_conversation(child_id).labels[TERMINAL_ONLY_SIDE_CHAT_LABEL] == "0"
    assert store.get_conversation(other_id).labels[TERMINAL_ONLY_SIDE_CHAT_LABEL] == "0"
    assert TERMINAL_ONLY_SIDE_CHAT_LABEL not in store.get_conversation(web_id).labels

    for response in await asyncio.gather(lose(), lose()):
        assert response.status_code == 202 and response.json() == {"queued": False}
    assert await register("native-child", False) == child_id
    lost = store.get_conversation(child_id)
    assert lost.labels[CODEX_SIDE_CHAT_ORIGIN_LABEL] == "direct_tui"
    assert lost.labels[CODEX_SIDE_CHAT_OBSERVATION_LOST_LABEL] == "1"
    assert lost.labels[TERMINAL_ONLY_SIDE_CHAT_LABEL] == "1"
    forged_label = await client.patch(
        child_path, json={"labels": {TERMINAL_ONLY_SIDE_CHAT_LABEL: "0"}}
    )
    assert forged_label.status_code == 400, forged_label.text
    assert store.list_items(parent.id).data == parent_items
    assert store.list_items(child_id).data == child_items
    assert store.count_child_conversations([parent.id])[parent.id] == 4

    assert [sid for sid, _ in published] == [child_id, parent.id, child_id, parent.id]
    for index, terminal_only in enumerate((False, True)):
        assert published[index * 2][1] == {
            "type": "session.codex_side_chat.availability_changed",
            "conversation_id": child_id,
            "terminal_only": terminal_only,
        }
        rail = published[index * 2 + 1][1]
        assert rail["type"] == "session.child_session.updated"
        assert rail["child_session_id"] == child_id
        assert rail["conversation_id"] == parent.id
        assert set(rail["child"]) == {"labels"}
        assert rail["child"]["labels"][TERMINAL_ONLY_SIDE_CHAT_LABEL] == str(int(terminal_only))

    # The durable latch wins even over a late raw availability write from another replica.
    store.set_labels(child_id, {TERMINAL_ONLY_SIDE_CHAT_LABEL: "0"})
    after = (await client.get(child_path)).json()
    assert after["labels"][TERMINAL_ONLY_SIDE_CHAT_LABEL] == "1"
    assert after["status"] == before["status"]
    assert after["last_task_error"] == before["last_task_error"]
    children = (await client.get(f"/v1/sessions/{parent.id}/child_sessions")).json()["data"]
    rail_child = next(child for child in children if child["id"] == child_id)
    assert rail_child["labels"][TERMINAL_ONLY_SIDE_CHAT_LABEL] == "1"

    next_token = "codex-aside-replacement"
    store.replace_runner_id(parent.id, token_bound_runner_id(next_token))
    stale = await lose("other-direct", "native-replacement")
    assert stale.status_code == 403, stale.text
    rebound = await lose(
        "other-direct",
        "native-replacement",
        request_headers={RUNNER_TUNNEL_TOKEN_HEADER: next_token},
    )
    assert rebound.status_code == 202 and rebound.json() == {"queued": False}
    assert store.get_conversation(other_id).labels[TERMINAL_ONLY_SIDE_CHAT_LABEL] == "0"
