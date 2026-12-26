# Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
"""Owner authority and idle account changes for personal native chats."""

from __future__ import annotations

import asyncio
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock
from uuid import uuid4

import httpx
import pytest
from fastapi import FastAPI, HTTPException, Request
from fastapi.responses import JSONResponse

from omnigent.errors import OmnigentError
from omnigent.host.frames import (
    CAP_HARNESS_ACCOUNTS,
    CAP_REFRESH_HARNESSES,
    HostLaunchRunnerFrame,
    HostRunnerStatusFrame,
    HostStopRunnerFrame,
    decode_host_frame,
)
from omnigent.runtime import session_stream
from omnigent.server.auth import LEVEL_EDIT, LEVEL_OWNER, UnifiedAuthProvider
from omnigent.server.host_registry import HostRegistry
from omnigent.server.routes._sessions.helpers import _launch_runner_on_host_impl
from omnigent.server.routes._sessions.orchestration import _mark_dispatch_in_flight
from omnigent.server.routes.sessions import create_sessions_router
from omnigent.server.session_harness_accounts import HARNESS_ACCOUNT_LABEL
from omnigent.stores.agent_store.sqlalchemy_store import SqlAlchemyAgentStore
from omnigent.stores.conversation_store.sqlalchemy_store import SqlAlchemyConversationStore
from omnigent.stores.host_store import HostStore
from omnigent.stores.permission_store.sqlalchemy_store import SqlAlchemyPermissionStore

_OWNER = {"X-Forwarded-Email": "owner@example.test"}
_EDITOR = {"X-Forwarded-Email": "editor@example.test"}
_ACCOUNT_ID = "a" * 32


@pytest.fixture
def account_app(
    db_uri: str, monkeypatch: pytest.MonkeyPatch
) -> tuple[FastAPI, SqlAlchemyConversationStore, str, str]:
    conversations = SqlAlchemyConversationStore(db_uri)
    permissions = SqlAlchemyPermissionStore(db_uri)
    hosts = HostStore(db_uri)
    host_id = uuid4().hex
    owner = _OWNER["X-Forwarded-Email"]
    hosts.upsert_on_connect(host_id, "fixture-machine", owner)
    session = conversations.create_conversation(
        host_id=host_id, workspace="/fixture", harness_override="codex-native"
    )
    for headers, level in ((_OWNER, LEVEL_OWNER), (_EDITOR, LEVEL_EDIT)):
        user = headers["X-Forwarded-Email"]
        permissions.ensure_user(user)
        permissions.grant(user, session.id, level)
    registry = Mock(spec=HostRegistry)
    registry.get.return_value = SimpleNamespace(
        host_id=host_id,
        owner=owner,
        account_generation=None,
        registered_with_managed_token=False,
        hello=SimpleNamespace(capabilities=[CAP_HARNESS_ACCOUNTS, CAP_REFRESH_HARNESSES]),
        pending_launches={},
        pending_stops={},
        pending_runner_status={},
    )

    async def confirm_account(*args: object, account_id: str) -> dict[str, object]:
        if account_id != _ACCOUNT_ID:
            raise HTTPException(404, "Account unavailable")
        return {}

    registry.request_harness_accounts = AsyncMock(side_effect=confirm_account)
    app = FastAPI()
    app.state.host_store = hosts
    app.state.host_registry = registry
    monkeypatch.setattr(
        "omnigent.server.routes.hosts._proxy_refresh_harnesses",
        AsyncMock(return_value={"status": "ok", "configured_harnesses": {"codex-native": True}}),
    )
    app.include_router(
        create_sessions_router(
            conversation_store=conversations,
            agent_store=SqlAlchemyAgentStore(db_uri),
            permission_store=permissions,
            auth_provider=UnifiedAuthProvider(source="header", local_single_user=False),
        ),
        prefix="/v1",
    )

    @app.exception_handler(OmnigentError)
    async def app_error(request: Request, exc: OmnigentError) -> JSONResponse:
        return JSONResponse({"error": exc.message}, status_code=exc.http_status)

    return app, conversations, session.id, host_id


@pytest.mark.parametrize("explicit_fast", [True, False])
async def test_codex_speed_is_owner_only_and_clears_on_account_change(
    account_app: tuple[FastAPI, SqlAlchemyConversationStore, str, str],
    explicit_fast: bool,
) -> None:
    from omnigent.server.routes._sessions.common import _model_options_cache

    app, store, session_id, _ = account_app
    path = f"/v1/sessions/{session_id}"
    fast = {"codex_service_tier": "priority"}
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="http://test"
    ) as client:
        assert (await client.patch(path, headers=_EDITOR, json=fast)).status_code == 403
        assert (
            await client.patch(path, headers=_OWNER, json={"codex_service_tier": "fast"})
        ).status_code == 422
        if explicit_fast:
            store.update_conversation(session_id, codex_service_tier="priority")
        store.update_conversation(session_id, reasoning_effort="high")
        original = store.get_conversation(session_id)
        assert original and original.codex_service_tier == ("priority" if explicit_fast else None)
        _model_options_cache[session_id] = [
            {"id": "test", "codex_service_tier_default": "priority"}
        ]
        switched = await client.put(
            f"{path}/harness-account", headers=_OWNER, json={"harness_account_id": _ACCOUNT_ID}
        )
        assert switched.status_code == 200, switched.text
        assert session_id not in _model_options_cache
        current = store.get_conversation(session_id)
        assert current and current.codex_service_tier == "default"
        assert current.reasoning_effort == "high"


def test_model_change_downgrades_explicit_fast(
    account_app: tuple[FastAPI, SqlAlchemyConversationStore, str, str],
) -> None:
    _, store, session_id, _ = account_app
    store.update_conversation(session_id, model_override="first")
    store.update_conversation(session_id, codex_service_tier="priority")
    same = store.update_conversation(session_id, reported_model="first")
    assert same and same.codex_service_tier == "priority"
    switched = store.update_conversation(session_id, model_override="second")
    assert switched and switched.codex_service_tier == "default"
    store.update_conversation(session_id, reported_model="second")
    store.update_conversation(session_id, codex_service_tier="priority")
    terminal = store.update_conversation(session_id, reported_model="third")
    assert terminal and terminal.codex_service_tier == "default"
    store.update_conversation(session_id, codex_service_tier="priority")
    assert store.clear_model_override_if_matches(session_id, "second")
    current = store.get_conversation(session_id)
    assert current and current.codex_service_tier == "default"


async def test_switch_retires_runner_and_keeps_chat_private(
    account_app: tuple[FastAPI, SqlAlchemyConversationStore, str, str],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    app, store, session_id, host_id = account_app
    old_runner = uuid4().hex
    store.set_runner_id(session_id, old_runner)
    stop = AsyncMock(return_value=True)
    monkeypatch.setattr(
        "omnigent.server.routes._sessions.orchestration._stop_host_runner_intentionally", stop
    )
    notices: list[str | None] = []

    def observe_notice(conversation_id: str, event: dict[str, object]) -> None:
        if conversation_id != session_id or event.get("type") != "session.runtime_notices":
            return
        assert event["conversation_id"] == session_id
        committed = store.get_conversation(session_id)
        assert committed is not None and committed.runner_id is None
        notices.append(committed.labels.get(HARNESS_ACCOUNT_LABEL))

    monkeypatch.setattr(session_stream, "publish", observe_notice)
    session_path = f"/v1/sessions/{session_id}"
    path = f"{session_path}/harness-account"
    payload = {"harness_account_id": _ACCOUNT_ID}
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="http://test"
    ) as client:
        assert (await client.get(path, headers=_EDITOR)).status_code == 403
        assert (await client.put(path, headers=_EDITOR, json=payload)).status_code == 403
        assert (await client.put(path, headers=_OWNER, json={})).status_code == 422
        assert (
            await client.put(path, headers=_OWNER, json={"harness_account_id": "A" * 32})
        ).status_code == 422
        response = await client.put(path, headers=_OWNER, json=payload)
        assert response.status_code == 200 and response.json() == payload, response.text
        assert notices == [_ACCOUNT_ID]
        assert (await client.get(path, headers=_OWNER)).json() == payload
        labels = (await client.get(f"{session_path}/labels", headers=_EDITOR)).json()["labels"]
        assert HARNESS_ACCOUNT_LABEL not in labels
        assert (
            await client.patch(
                session_path, headers=_OWNER, json={"labels": {HARNESS_ACCOUNT_LABEL: "b" * 32}}
            )
        ).status_code == 400
        assert (
            await client.patch(session_path, headers=_OWNER, json={"runner_id": uuid4().hex})
        ).status_code == 409

        conv = store.get_conversation(session_id)
        assert conv is not None and conv.labels[HARNESS_ACCOUNT_LABEL] == _ACCOUNT_ID
        assert conv.runner_id is None and (conv.host_id, conv.workspace) == (host_id, "/fixture")
        response = await client.put(path, headers=_OWNER, json={"harness_account_id": None})
        assert response.status_code == 200 and response.json() == {"harness_account_id": None}
        assert notices == [_ACCOUNT_ID, None]
    stop.assert_awaited_once_with(
        session_id,
        host_id,
        old_runner,
        app.state.host_registry,
        store,
        expected_connection=app.state.host_registry.get(host_id),
    )
    cleared = store.get_conversation(session_id)
    assert cleared is not None and HARNESS_ACCOUNT_LABEL not in cleared.labels


async def test_account_switch_rejects_pending_activity_and_unknown_profiles(
    account_app: tuple[FastAPI, SqlAlchemyConversationStore, str, str],
) -> None:
    app, store, session_id, _ = account_app
    path = f"/v1/sessions/{session_id}/harness-account"
    payload = {"harness_account_id": _ACCOUNT_ID}
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="http://test"
    ) as client:
        with _mark_dispatch_in_flight(session_id):
            assert (await client.put(path, headers=_OWNER, json=payload)).status_code == 409
        store.set_session_live_status(session_id, "running")
        assert (await client.put(path, headers=_OWNER, json=payload)).status_code == 409
        store.set_session_live_status(session_id, "idle")
        store.set_pending_elicitation_count(session_id, 1)
        assert (await client.put(path, headers=_OWNER, json=payload)).status_code == 409
        store.set_pending_elicitation_count(session_id, 0)
        app.state.host_registry.request_harness_accounts.assert_not_awaited()
        response = await client.put(path, headers=_OWNER, json={"harness_account_id": "b" * 32})
        assert response.status_code == 404
    conv = store.get_conversation(session_id)
    assert conv is not None and HARNESS_ACCOUNT_LABEL not in conv.labels


async def test_unsigned_profile_preserves_current_account_and_runner(
    account_app: tuple[FastAPI, SqlAlchemyConversationStore, str, str],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    app, store, session_id, host_id = account_app
    previous_account_id = "b" * 32
    previous_runner_id = uuid4().hex
    store.set_labels(session_id, {HARNESS_ACCOUNT_LABEL: previous_account_id})
    store.set_runner_id(session_id, previous_runner_id)
    registry = app.state.host_registry
    registry.request_harness_accounts.side_effect = HTTPException(400, "Not signed in")
    stop = AsyncMock()
    monkeypatch.setattr(
        "omnigent.server.routes._sessions.orchestration._stop_host_runner_intentionally", stop
    )
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="http://test"
    ) as client:
        response = await client.put(
            f"/v1/sessions/{session_id}/harness-account",
            headers=_OWNER,
            json={"harness_account_id": _ACCOUNT_ID},
        )
    assert response.status_code == 409, response.text
    registry.request_harness_accounts.assert_awaited_once_with(
        registry.get(host_id), "codex-native", "check", account_id=_ACCOUNT_ID
    )
    stop.assert_not_awaited()
    conv = store.get_conversation(session_id)
    assert conv is not None and conv.runner_id == previous_runner_id
    assert conv.labels[HARNESS_ACCOUNT_LABEL] == previous_account_id


@pytest.mark.parametrize(("reason", "status"), [("needs-auth", 409), ("auth-probe-failed", 503)])
async def test_unsigned_default_preserves_named_runner(
    account_app: tuple[FastAPI, SqlAlchemyConversationStore, str, str],
    monkeypatch: pytest.MonkeyPatch,
    reason: str,
    status: int,
) -> None:
    app, store, session_id, _ = account_app
    previous_runner_id = uuid4().hex
    store.set_labels(session_id, {HARNESS_ACCOUNT_LABEL: _ACCOUNT_ID})
    store.set_runner_id(session_id, previous_runner_id)
    monkeypatch.setattr(
        "omnigent.server.routes.hosts._proxy_refresh_harnesses",
        AsyncMock(return_value={"status": "ok", "configured_harnesses": {"codex-native": reason}}),
    )
    stop = AsyncMock()
    monkeypatch.setattr(
        "omnigent.server.routes._sessions.orchestration._stop_host_runner_intentionally", stop
    )
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="http://test"
    ) as client:
        response = await client.put(
            f"/v1/sessions/{session_id}/harness-account",
            headers=_OWNER,
            json={"harness_account_id": None},
        )
    assert response.status_code == status, response.text
    assert ("Sign in" in response.text) == (reason == "needs-auth")
    stop.assert_not_awaited()
    conv = store.get_conversation(session_id)
    assert conv is not None and conv.runner_id == previous_runner_id
    assert conv.labels[HARNESS_ACCOUNT_LABEL] == _ACCOUNT_ID


async def test_racing_send_cannot_reach_runner_during_account_switch(
    account_app: tuple[FastAPI, SqlAlchemyConversationStore, str, str],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    app, store, session_id, _ = account_app
    entered, release = asyncio.Event(), asyncio.Event()

    async def check_account(*args: object, **kwargs: object) -> dict[str, object]:
        entered.set()
        await release.wait()
        return {}

    app.state.host_registry.request_harness_accounts.side_effect = check_account
    stop = AsyncMock(return_value=True)
    monkeypatch.setattr(
        "omnigent.server.routes._sessions.orchestration._stop_host_runner_intentionally", stop
    )
    runner_id = uuid4().hex
    store.set_runner_id(session_id, runner_id)
    path = f"/v1/sessions/{session_id}"
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="http://test"
    ) as client:
        switch = asyncio.create_task(
            client.put(
                f"{path}/harness-account", headers=_OWNER, json={"harness_account_id": _ACCOUNT_ID}
            )
        )
        try:
            await asyncio.wait_for(entered.wait(), timeout=5)
            send = await client.post(
                f"{path}/events",
                headers=_OWNER,
                json={
                    "type": "message",
                    "data": {"role": "user", "content": [{"type": "input_text", "text": "hello"}]},
                },
            )
            assert send.status_code == 409, send.text
            assert "Harness account change in progress" in send.text
            stop.assert_not_awaited()
            assert store.list_items(session_id).data == []
        finally:
            release.set()
            switched = await switch
    assert switched.status_code == 200, switched.text
    stop.assert_awaited_once()


async def test_relaunch_rejects_signed_out_profile_before_rebinding(
    account_app: tuple[FastAPI, SqlAlchemyConversationStore, str, str],
) -> None:
    app, store, session_id, host_id = account_app
    runner_id = uuid4().hex
    store.set_labels(session_id, {HARNESS_ACCOUNT_LABEL: _ACCOUNT_ID})
    store.set_runner_id(session_id, runner_id)
    registry = app.state.host_registry
    registry.request_harness_accounts.side_effect = HTTPException(409, "Not signed in")
    conv = store.get_conversation(session_id)
    assert conv is not None
    with pytest.raises(OmnigentError, match="Sign in to the selected harness account"):
        await _launch_runner_on_host_impl(conv, store, registry, registry.get(host_id))
    registry.send_text.assert_not_called()
    registry.admit_launch.assert_not_awaited()
    current = store.get_conversation(session_id)
    assert current is not None and current.runner_id == runner_id


@pytest.mark.parametrize(
    ("stop_status", "runner_status", "switch_status"),
    [
        ("stopped", None, 200),
        ("failed", "dead", 200),
        ("failed", "unknown", 503),
        ("failed", "alive", 503),
    ],
)
async def test_switch_waits_for_idle_and_confirmed_runner_exit(
    account_app: tuple[FastAPI, SqlAlchemyConversationStore, str, str],
    stop_status: str,
    runner_status: str | None,
    switch_status: int,
) -> None:
    app, store, session_id, host_id = account_app
    registry = app.state.host_registry
    conn = registry.get(host_id)
    runner_id = uuid4().hex
    store.set_runner_id(session_id, runner_id)
    store.set_session_live_status(session_id, "running")

    def answer(connection: object, text: str) -> None:
        assert connection is conn
        frame = decode_host_frame(text)
        if isinstance(frame, HostStopRunnerFrame):
            assert frame.runner_id == runner_id
            conn.pending_stops[frame.request_id].set_result({"status": stop_status})
        else:
            assert isinstance(frame, HostRunnerStatusFrame) and frame.runner_id == runner_id
            conn.pending_runner_status[frame.request_id].set_result({"status": runner_status})

    registry.send_text.side_effect = answer
    path = f"/v1/sessions/{session_id}/harness-account"
    payload = {"harness_account_id": _ACCOUNT_ID}
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="http://test"
    ) as client:
        assert (await client.put(path, headers=_OWNER, json=payload)).status_code == 409
        registry.send_text.assert_not_called()
        store.set_session_live_status(session_id, "idle")
        response = await client.put(path, headers=_OWNER, json=payload)
        assert response.status_code == switch_status, response.text

    conv = store.get_conversation(session_id)
    assert conv is not None
    if switch_status == 200:
        assert conv.runner_id is None and conv.labels[HARNESS_ACCOUNT_LABEL] == _ACCOUNT_ID
    else:
        assert conv.runner_id == runner_id and HARNESS_ACCOUNT_LABEL not in conv.labels


async def test_relaunch_reads_account_selected_after_callers_snapshot(
    account_app: tuple[FastAPI, SqlAlchemyConversationStore, str, str],
) -> None:
    app, store, session_id, host_id = account_app
    registry = app.state.host_registry
    conn = registry.get(host_id)
    stale = store.get_conversation(session_id)
    assert stale is not None and HARNESS_ACCOUNT_LABEL not in stale.labels
    store.set_labels(session_id, {HARNESS_ACCOUNT_LABEL: _ACCOUNT_ID})

    def acknowledge(connection: object, text: str) -> None:
        assert connection is conn
        frame = decode_host_frame(text)
        assert isinstance(frame, HostLaunchRunnerFrame)
        assert frame.harness == "codex-native" and frame.harness_account_id == _ACCOUNT_ID
        conn.pending_launches[frame.request_id].set_result({"status": "launched"})

    registry.send_text.side_effect = acknowledge
    result = await _launch_runner_on_host_impl(stale, store, registry, conn)
    assert result.acknowledged
    registry.send_text.assert_called_once()
