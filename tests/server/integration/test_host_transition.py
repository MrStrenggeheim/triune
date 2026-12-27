# Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
"""Exercise host moves through the session and host APIs with a paused launch."""

import asyncio
from unittest.mock import AsyncMock, Mock

import httpx
import pytest
from fastapi import FastAPI

from omnigent.cli_auth import OMNIGENT_SLICE_KEY_HEADER, databricks_request_headers
from omnigent.host.frames import HostLaunchRunnerFrame, decode_host_frame
from omnigent.runner.identity import token_bound_runner_id
from omnigent.runner.routing import RoutedRunner
from omnigent.runner.session_init_protocol import SESSION_INIT_PAYLOAD_KEY
from omnigent.server import message_delivery
from omnigent.server.accounts_store import SqlAlchemyAccountStore
from omnigent.server.auth import LEVEL_OWNER
from omnigent.server.message_queue_store import MessageQueueStore
from omnigent.server.routes._host_worktree import WORKTREE_ROOT_LABEL_KEY
from omnigent.server.session_harness_accounts import HARNESS_ACCOUNT_LABEL
from omnigent.stores.conversation_store.sqlalchemy_store import SqlAlchemyConversationStore
from omnigent.stores.permission_store.sqlalchemy_store import SqlAlchemyPermissionStore
from tests._helpers.polling import poll_until_async
from tests.server.integration.test_host_runner_launch_worktree import (
    _HOST_ID,
    RegisterHost,
    _bare_session,
)
from tests.server.integration.test_host_runner_launch_worktree import (
    app as app,
)
from tests.server.integration.test_host_runner_launch_worktree import (
    register_host as register_host,
)
from tests.server.integration.test_message_queue import message
from tests.server.integration.test_sessions_harness_override import _stub_late_runner_bind

pytestmark = pytest.mark.asyncio


@pytest.mark.parametrize(
    "outcome",
    [
        "success",
        "refused",
        "replaced",
        "cancelled",
        "stale",
        "account",
        "bad-path",
        "no-tunnel",
        "init-failed",
        "disconnected",
        "waiting",
        "late-input",
        "shelf",
        "suspended",
    ],
)
async def test_conditional_host_switch(
    app: FastAPI,
    db_uri: str,
    client: httpx.AsyncClient,
    register_host: RegisterHost,
    monkeypatch: pytest.MonkeyPatch,
    outcome: str,
) -> None:
    register_host()
    session_id = await _bare_session(client, "move-agent")
    store = SqlAlchemyConversationStore(db_uri)
    permissions = SqlAlchemyPermissionStore(db_uri)
    accounts = SqlAlchemyAccountStore(db_uri)
    accounts.create_user_with_password("move-owner", "unused-test-hash")
    permissions.grant("move-owner", session_id, LEVEL_OWNER)
    origin = "a" * 32
    store.set_host_id(session_id, origin, "/source", "old-branch")
    store.set_runner_id(session_id, "runner_original")
    store.update_conversation(session_id, model_override="old-model")
    store.set_labels(session_id, {WORKTREE_ROOT_LABEL_KEY: "old-root"})
    if outcome == "account":
        store.set_labels(session_id, {HARNESS_ACCOUNT_LABEL: "b" * 32})
    queue = MessageQueueStore(store)
    draft = {**message("For the original host"), "author": "editor"}

    def waiting_input() -> None:
        message_delivery.track(
            store,
            session_id,
            draft["stableId"],
            draft["event"]["data"]["content"],
            "editor",
            None,
            False,
            mid_turn=False,
            exact=True,
            request={"type": "message", "stable_id": draft["stableId"]},
        )

    if outcome == "waiting":
        waiting_input()
    if outcome in {"shelf", "suspended"}:
        key = "messages" if outcome == "shelf" else "suspended"
        queue.mutate(session_id, "save_draft", lambda state, _: state.update({key: [draft]}))
    before = queue.read(session_id)
    registry = app.state.host_registry
    send = registry.send_text
    launch = asyncio.get_running_loop().create_future()

    def intercept(conn, text):
        frame = decode_host_frame(text)
        if isinstance(frame, HostLaunchRunnerFrame):
            launch.set_result((frame, conn.pending_launches[frame.request_id]))
        else:
            send(conn, text)

    monkeypatch.setattr(registry, "send_text", intercept)
    stop = Mock()
    monkeypatch.setattr(
        "omnigent.server.routes._sessions.helpers._spawn_superseded_runner_stop", stop
    )
    monkeypatch.setattr(
        "omnigent.server.routes._sessions.common._HOST_RELAUNCH_RUNNER_CONNECT_TIMEOUT_S", 0.02
    )
    body = {
        "session_id": session_id,
        "workspace": "relative" if outcome == "bad-path" else "/target",
        "expected_host_id": origin,
        "expected_runner_id": "stale" if outcome == "stale" else "runner_original",
        "expected_workspace": "/source",
    }
    move = asyncio.create_task(client.post(f"/v1/hosts/{_HOST_ID}/switch", json=body))
    done, _ = await asyncio.wait([launch, move], timeout=10, return_when=asyncio.FIRST_COMPLETED)
    if outcome in {"stale", "account", "bad-path", "waiting", "shelf"}:
        if launch.done():
            move.cancel()
            await asyncio.gather(move, return_exceptions=True)
        assert not launch.done()
        assert (await move).status_code == (400 if outcome == "bad-path" else 409)
        preserved = store.get_conversation(session_id)
        assert preserved and preserved.runner_id == "runner_original"
        assert preserved.model_override == "old-model" and preserved.host_id == origin
        assert queue.read(session_id) == before
        if outcome == "account":
            assert preserved.labels[HARNESS_ACCOUNT_LABEL] == "b" * 32
        return
    assert launch in done, (await move).text
    frame, answer = launch.result()
    runner_id = token_bound_runner_id(frame.binding_token)
    assert frame.workspace == "/target"
    assert frame.harness_account_id is None
    # The tunnel owner lookup must resolve the minted runner even before the host answers.
    bound = store.list_conversations_by_runner_id(runner_id)
    assert [row.id for row in bound] == [session_id]
    assert bound[0].host_id == _HOST_ID
    assert accounts.with_runner_authority(runner_id, lambda owner: owner) == "move-owner"
    response = await client.post(
        f"/v1/sessions/{session_id}/events",
        headers={"Idempotency-Key": "move-test"},
        json={"type": "message", "data": {"role": "user", "content": "during switch"}},
    )
    assert response.status_code == 409, response.text
    if outcome == "success":
        queued = await client.post(
            f"/v1/sessions/{session_id}/queued-messages", json=message("during switch")
        )
        assert queued.status_code == 409 and "Host switch" in queued.text
    unbind = await client.patch(f"/v1/sessions/{session_id}", json={"runner_id": ""})
    assert unbind.status_code == 409, unbind.text
    assert not store.list_pending_inputs(session_id)
    assert not store.list_items(session_id).data
    if outcome == "replaced":
        store.replace_runner_id(session_id, "runner_replacement")
        store.set_host_id(session_id, origin, "/source", "old-branch")
        store.update_conversation(session_id, model_override="replacement-model")
        store.set_labels(session_id, {WORKTREE_ROOT_LABEL_KEY: "replacement-root"})
    if outcome == "late-input":
        # Another writer committed after the destination reservation.
        waiting_input()
        before = queue.read(session_id)
    connected = outcome in {"success", "init-failed", "disconnected", "late-input", "suspended"}
    if connected:
        router = app.state.runner_router
        tunnel = object()
        connection = Mock(return_value=tunnel)
        if outcome == "disconnected":
            connection.side_effect = [tunnel, None]
        monkeypatch.setattr(router, "wait_for_runner", AsyncMock(return_value=True))
        monkeypatch.setattr(router, "runner_connection", connection)
        runner = AsyncMock(spec=httpx.AsyncClient)
        runner.post.return_value = httpx.Response(
            500 if outcome == "init-failed" else 200,
            request=httpx.Request("POST", "http://runner/v1/sessions"),
            json={"missing_input_ids": [draft["stableId"]]} if outcome == "late-input" else {},
        )
        monkeypatch.setattr(
            router,
            "client_for_session_resources",
            Mock(return_value=RoutedRunner(runner_id=runner_id, client=runner)),
        )
        monkeypatch.setattr(
            "omnigent.server.routes._sessions.orchestration._ensure_runner_relay_ready",
            AsyncMock(),
        )
    if outcome == "cancelled":
        move.cancel()
        with pytest.raises(asyncio.CancelledError):
            await move
        await poll_until_async(lambda: not store.list_conversations_by_runner_id(runner_id))
    else:
        answer.set_result(
            {"status": "failed", "error": "refused"}
            if outcome == "refused"
            else {"status": "launched", "runner_id": runner_id}
        )
        result = await move
        if outcome == "late-input":
            assert [call.args[0] for call in runner.post.await_args_list] == ["/v1/sessions"]
            assert queue.read(session_id) == before
        expected_status = {
            "success": 200,
            "suspended": 200,
            "late-input": 409,
            "refused": 502,
            "replaced": 409,
            "no-tunnel": 504,
            "init-failed": 503,
            "disconnected": 409,
        }
        assert result.status_code == expected_status[outcome], result.text
        if connected:
            runner.post.assert_awaited_once()
            payload = runner.post.await_args.kwargs["json"][SESSION_INIT_PAYLOAD_KEY]
            assert payload["suppress_recovery_turn"] and not payload["resume_interrupted_turn"]
            assert payload["snapshot"]["model_override"] is None
            assert payload["snapshot"]["workspace"] == "/target"
    current = store.get_conversation(session_id)
    assert current
    if outcome in {"success", "suspended"}:
        assert queue.read(session_id) == before
        stop.assert_called_once_with(session_id, origin, "runner_original", registry)
        assert (current.host_id, current.workspace, current.runner_id) == (
            _HOST_ID,
            "/target",
            runner_id,
        )
        assert current.git_branch is None and current.model_override is None
        assert WORKTREE_ROOT_LABEL_KEY not in current.labels
        legacy_header = "X-Databricks-Triune-Slice-Key"
        monkeypatch.setenv("OMNIGENT_HOST_SLICE_KEY_ENABLED", "1")
        current_headers = databricks_request_headers(
            "http://127.0.0.1", host_id=origin, org_id="123"
        )
        assert current_headers["X-Databricks-Omnigent-Slice-Key"] == origin
        assert legacy_header not in current_headers
        captured = _stub_late_runner_bind(monkeypatch)
        for headers in [
            current_headers,
            {legacy_header: origin},
            {OMNIGENT_SLICE_KEY_HEADER: _HOST_ID, legacy_header: origin},
            {OMNIGENT_SLICE_KEY_HEADER: origin, legacy_header: _HOST_ID},
            {"X-Triune-Expected-Host-Id": origin, legacy_header: _HOST_ID},
            {"X-Triune-Expected-Host-Id": origin},
            {"X-Triune-Expected-Host-Id": origin, "Idempotency-Key": "move-test"},
        ]:
            stale = await client.post(
                f"/v1/sessions/{session_id}/events",
                headers=headers,
                json=message("delayed")["event"],
            )
            assert stale.status_code == 409 and "binding changed" in stale.text
        assert not store.list_items(session_id).data
        assert not captured
        for headers in [
            {},
            {legacy_header: _HOST_ID},
            {OMNIGENT_SLICE_KEY_HEADER: _HOST_ID},
            {"X-Triune-Expected-Host-Id": _HOST_ID, legacy_header: origin},
        ]:
            accepted = await client.post(
                f"/v1/sessions/{session_id}/events",
                headers=headers,
                json=message("after move")["event"],
            )
            assert accepted.status_code == 202, accepted.text
        assert len(captured["posts"]) == 4
    else:
        await poll_until_async(lambda: stop.called)
        stop.assert_called_once_with(session_id, _HOST_ID, runner_id, registry)
        assert accounts.with_runner_authority(runner_id, lambda owner: owner) is None
        assert current.host_id == origin and current.workspace == "/source"
        assert current.runner_id == (
            "runner_replacement" if outcome == "replaced" else "runner_original"
        )
        assert current.git_branch == "old-branch"
        assert current.model_override == (
            "replacement-model" if outcome == "replaced" else "old-model"
        )
        assert current.labels[WORKTREE_ROOT_LABEL_KEY] == (
            "replacement-root" if outcome == "replaced" else "old-root"
        )
