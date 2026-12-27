# Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
"""``POST /v1/sessions/{id}/switch-agent``: in-place switches between native harnesses.

The machine and the runner's startup are simulated at their protocol boundary. Everything
the server decides (admission, reservation, confirmation, rollback, recovery) is real.
"""

from __future__ import annotations

import json
from collections.abc import Awaitable, Callable
from dataclasses import dataclass, field
from pathlib import Path
from types import SimpleNamespace
from typing import Any, Literal
from unittest.mock import AsyncMock, Mock
from uuid import uuid4

import httpx
import pytest
from fastapi import FastAPI, HTTPException, Request
from fastapi.responses import JSONResponse
from sqlalchemy import text

from omnigent.codex_approval_modes import CODEX_NEXT_TURN_LABEL
from omnigent.db.utils import builtin_agent_id, get_or_create_engine
from omnigent.entities import MessageData, NewConversationItem, ResourceEventData
from omnigent.errors import ErrorCode, OmnigentError
from omnigent.host.frames import (
    CAP_HARNESS_ACCOUNTS,
    CAP_REFRESH_HARNESSES,
    HostLaunchRunnerFrame,
    HostRunnerStatusFrame,
    HostStopRunnerFrame,
    decode_host_frame,
)
from omnigent.native.native_coding_agents import (
    CLAUDE_NATIVE_AGENT_NAME,
    CODEX_NATIVE_AGENT_NAME,
    native_coding_agent_for_agent_name,
)
from omnigent.runner.identity import (
    RUNNER_TUNNEL_TOKEN_HEADER,
    SWITCH_BRIDGE_HEADER,
    token_bound_runner_id,
)
from omnigent.runtime import session_stream
from omnigent.runtime.agent_cache import AgentCache
from omnigent.server.app import _ensure_default_native_agents
from omnigent.server.auth import LEVEL_EDIT, LEVEL_OWNER, UnifiedAuthProvider
from omnigent.server.execution_defaults import CODEX_ARGS
from omnigent.server.host_registry import HostRegistry
from omnigent.server.message_queue_store import MessageQueueStore
from omnigent.server.native_switch import approval_after_switch, recover_host_switches
from omnigent.server.routes._host_launch import resolve_host_launch
from omnigent.server.routes._sessions.orchestration import _mark_dispatch_in_flight
from omnigent.server.routes.sessions import create_sessions_router
from omnigent.server.session_harness_accounts import HARNESS_ACCOUNT_LABEL
from omnigent.stores.agent_store.sqlalchemy_store import SqlAlchemyAgentStore
from omnigent.stores.artifact_store.local import LocalArtifactStore
from omnigent.stores.conversation_store.sqlalchemy_store import SqlAlchemyConversationStore
from omnigent.stores.harness_identity_store import Profile
from omnigent.stores.host_store import HostStore
from omnigent.stores.permission_store.sqlalchemy_store import SqlAlchemyPermissionStore

_OWNER = {"X-Forwarded-Email": "owner@example.test"}
_EDITOR = {"X-Forwarded-Email": "editor@example.test"}
_STRANGER = {"X-Forwarded-Email": "stranger@example.test"}
_CLAUDE = builtin_agent_id(CLAUDE_NATIVE_AGENT_NAME)
_CODEX = builtin_agent_id(CODEX_NATIVE_AGENT_NAME)
_ACCOUNT_ID = "a" * 32
_WORKSPACE = "/fixture"
_CLAUDE_MODE = "omnigent.claude_native.permission_mode"


@dataclass
class _Machine:
    """A host that owns runner processes and answers the server's frames."""

    conn: Any = None
    tokens: dict[str, str] = field(default_factory=dict)
    running: set[str] = field(default_factory=set)
    launches: list[HostLaunchRunnerFrame] = field(default_factory=list)
    refuse: bool = False
    silent: bool = False
    report_mode: bool = True
    startup: Callable[[str], Awaitable[None]] | None = None

    def answer(self, connection: Any, frame_text: str) -> None:
        frame = decode_host_frame(frame_text)
        if isinstance(frame, HostLaunchRunnerFrame):
            self.launches.append(frame)
            if self.refuse:
                result = {"status": "failed", "error_code": "harness_not_configured"}
            else:
                runner_id = token_bound_runner_id(frame.binding_token)
                self.tokens[runner_id] = frame.binding_token
                self.running.add(runner_id)
                result = {"status": "launched"}
            connection.pending_launches[frame.request_id].set_result(result)
        elif isinstance(frame, HostStopRunnerFrame):
            if self.silent:
                raise ConnectionError("machine went away")
            known = frame.runner_id in self.running
            self.running.discard(frame.runner_id)
            connection.pending_stops[frame.request_id].set_result(
                {"status": "stopped" if known else "failed"}
            )
        else:
            assert isinstance(frame, HostRunnerStatusFrame)
            if self.silent:
                raise ConnectionError("machine went away")
            status = "alive" if frame.runner_id in self.running else "unknown"
            connection.pending_runner_status[frame.request_id].set_result({"status": status})


@dataclass
class _Lab:
    app: FastAPI
    store: SqlAlchemyConversationStore
    machine: _Machine
    router: Any
    host_id: str
    db_uri: str
    session_id: str
    client: httpx.AsyncClient

    @property
    def path(self) -> str:
        return f"/v1/sessions/{self.session_id}"

    async def switch(
        self,
        agent_id: str = _CLAUDE,
        account: str | None = None,
        headers: Any = _OWNER,
        **options: Any,
    ) -> httpx.Response:
        return await self.client.post(
            f"{self.path}/switch-agent",
            headers=headers,
            json={"agent_id": agent_id, "harness_account_id": account, **options},
        )

    def chat(self) -> Any:
        conv = self.store.get_conversation(self.session_id)
        assert conv is not None
        return conv

    def raw_transition(self) -> dict[str, Any] | None:
        with get_or_create_engine(self.db_uri).connect() as connection:
            rows = connection.execute(
                text(
                    "SELECT workspace_transition FROM omnigent_conversation_metadata"
                    " WHERE workspace_transition IS NOT NULL"
                )
            ).scalars()
            found = list(rows)
        return json.loads(found[0]) if found else None

    async def runner_records(self, native_id: str = "rebuilt", *, proof: bool = True) -> Any:
        """The reserved runner reports the native session it rebuilt."""
        conv = self.chat()
        headers = {**_OWNER, RUNNER_TUNNEL_TOKEN_HEADER: self.machine.tokens[conv.runner_id]}
        if proof:
            harness = conv.harness_override.replace("-", "_")
            headers[SWITCH_BRIDGE_HEADER] = conv.labels[f"omnigent.{harness}.bridge_id"]
        return await self.client.patch(
            self.path, headers=headers, json={"external_session_id": native_id}
        )

    async def recover(self) -> None:
        await recover_host_switches(
            self.host_id,
            store=self.store,
            registry=self.app.state.host_registry,
            router=self.router,
        )


def _message(role: Literal["user", "assistant"], body: str) -> NewConversationItem:
    kind = "input_text" if role == "user" else "output_text"
    return NewConversationItem(
        type="message",
        response_id=uuid4().hex,
        data=MessageData(
            role=role,
            content=[{"type": kind, "text": body}],
            agent=None if role == "user" else "codex",
        ),
    )


@pytest.fixture
async def lab(
    runtime_init: None, db_uri: str, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> Any:
    store = SqlAlchemyConversationStore(db_uri)
    agents = SqlAlchemyAgentStore(db_uri)
    permissions = SqlAlchemyPermissionStore(db_uri)
    hosts = HostStore(db_uri)
    artifacts = LocalArtifactStore(str(tmp_path / "artifacts"))
    cache = AgentCache(artifact_store=artifacts, cache_dir=tmp_path / "cache")
    _ensure_default_native_agents(agents, artifacts, cache)

    host_id, owner = uuid4().hex, _OWNER["X-Forwarded-Email"]
    hosts.upsert_on_connect(host_id, "fixture-machine", owner)
    codex = native_coding_agent_for_agent_name(CODEX_NATIVE_AGENT_NAME)
    assert codex is not None
    session = store.create_conversation(
        agent_id=_CODEX,
        host_id=host_id,
        workspace=_WORKSPACE,
        labels={**codex.presentation_labels, "omnigent.codex_native.bridge_id": "original-bridge"},
        terminal_launch_args=["--sandbox", "read-only"],
    )
    store.append(session.id, [_message("user", "remember 42"), _message("assistant", "ok")])
    store.set_external_session_id(session.id, "original-thread")
    store.update_conversation(session.id, model_override="gpt-original", reasoning_effort="high")
    for headers, level in ((_OWNER, LEVEL_OWNER), (_EDITOR, LEVEL_EDIT)):
        permissions.ensure_user(headers["X-Forwarded-Email"])
        permissions.grant(headers["X-Forwarded-Email"], session.id, level)
    permissions.ensure_user(_STRANGER["X-Forwarded-Email"])

    machine = _Machine()
    machine.conn = SimpleNamespace(
        host_id=host_id,
        owner=owner,
        account_generation=None,
        registered_with_managed_token=False,
        hello=SimpleNamespace(capabilities=[CAP_HARNESS_ACCOUNTS, CAP_REFRESH_HARNESSES]),
        pending_launches={},
        pending_stops={},
        pending_runner_status={},
    )
    original_runner = token_bound_runner_id("original-token")
    machine.running.add(original_runner)
    store.set_runner_id(session.id, original_runner)

    registry = Mock(spec=HostRegistry)
    registry.get.side_effect = lambda _host_id: machine.conn
    registry.send_text.side_effect = machine.answer
    registry.admit_launch = AsyncMock()

    async def accounts(_conn: Any, _harness: str, action: str, **kwargs: Any) -> dict[str, Any]:
        if action == "check" and kwargs["account_id"] != _ACCOUNT_ID:
            raise HTTPException(404, "Account unavailable")
        return {"signed_in": True}

    registry.request_harness_accounts = AsyncMock(side_effect=accounts)
    connection = object()

    async def environment(*args: Any, **kwargs: Any) -> httpx.Response:
        return httpx.Response(200, json={"metadata": {"root": _WORKSPACE}})

    router = SimpleNamespace(
        runner_is_online=lambda _runner_id: False,
        runner_connection=lambda _runner_id: connection,
        client_for_session_resources=lambda *args, **kwargs: SimpleNamespace(
            client=SimpleNamespace(get=environment)
        ),
        require_mcp_registry_support=lambda _conv: None,
    )
    monkeypatch.setattr(
        "omnigent.server.routes.hosts._proxy_refresh_harnesses",
        AsyncMock(
            return_value={
                "status": "ok",
                "configured_harnesses": {"codex-native": True, "claude-native": True},
            }
        ),
    )

    async def start_runner(
        _request: Any, _store: Any, _session_id: str, runner_id: str, *_binding: Any
    ) -> object:
        assert machine.startup is not None
        await machine.startup(runner_id)
        current = store.get_conversation(_session_id)
        if (
            machine.report_mode
            and current
            and current.harness_override == "claude-native"
            and current.terminal_launch_args
        ):
            store.set_labels(_session_id, {_CLAUDE_MODE: current.terminal_launch_args[-1]})
        return connection

    monkeypatch.setattr("omnigent.server.host_transition.require_destination_ready", start_runner)
    monkeypatch.setattr(
        "omnigent.server.routes.sessions.routes_core._ensure_runner_relay_ready",
        AsyncMock(return_value=SimpleNamespace(task=SimpleNamespace(done=lambda: False))),
    )

    app = FastAPI()
    app.state.host_store = hosts
    app.state.host_registry = registry
    app.state.runner_router = router
    app.include_router(
        create_sessions_router(
            conversation_store=store,
            agent_store=agents,
            runner_router=router,
            permission_store=permissions,
            agent_cache=cache,
            artifact_store=artifacts,
            auth_provider=UnifiedAuthProvider(source="header", local_single_user=False),
        ),
        prefix="/v1",
    )

    @app.exception_handler(OmnigentError)
    async def app_error(request: Request, exc: OmnigentError) -> JSONResponse:
        body = {"error": {"code": exc.code, "message": exc.message}}
        return JSONResponse(body, status_code=exc.http_status)

    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="http://test"
    ) as client:
        result = _Lab(app, store, machine, router, host_id, db_uri, session.id, client)

        async def healthy_start(_runner_id: str) -> None:
            recorded = await result.runner_records()
            assert recorded.status_code == 200, recorded.text

        machine.startup = healthy_start
        yield result


@pytest.mark.parametrize("adapter", ["codex", "claude", "claude-hook"])
@pytest.mark.parametrize("named", [True, False])
async def test_native_clear_keeps_the_running_login(
    lab: _Lab, tmp_path: Path, monkeypatch: pytest.MonkeyPatch, adapter: str, named: bool
) -> None:
    """Run the native adapters against real create, bind, transfer and detach routes."""
    from omnigent.harnesses.claude_native import bridge, forwarder
    from omnigent.harnesses.codex_native.forwarder import _create_thread_replacement_session

    provider = adapter.split("-")[0]
    if provider == "claude":
        switched = await lab.switch(_CLAUDE, account=_ACCOUNT_ID if named else None)
        assert switched.status_code == 200, switched.text
    elif named:
        lab.store.set_labels(lab.session_id, {HARNESS_ACCOUNT_LABEL: _ACCOUNT_ID})
    if named:
        # Alternate spellings and tool restrictions must survive a cold restart.
        lab.store.update_conversation(
            lab.session_id,
            terminal_launch_args=(
                ["--sandbox=read-only", "-a", "on-request"]
                if provider == "codex"
                else ["--permission-mode=plan", "--disallowedTools", "Write"]
            ),
        )
    old = lab.chat()
    owner = _OWNER["X-Forwarded-Email"]
    identities = lab.app.state.host_store.harness_identities
    original = identities.link(
        owner,
        identities.read(owner).revision,
        f"{provider}-native",
        Profile(host_id=lab.host_id, account_id=_ACCOUNT_ID if named else None),
        identity_id=None,
        name="Original login",
    )
    identities.update(owner, original.identities[0].id, None, True)
    changed = identities.link(
        owner,
        identities.read(owner).revision,
        f"{provider}-native",
        Profile(host_id=lab.host_id, account_id="b" * 32),
        identity_id=None,
        name="Another login",
    )
    preferred = changed.identities[-1].id
    identities.update(owner, preferred, None, True)
    identities.save_defaults(
        owner,
        old.agent_id if named else None,
        {
            "account": preferred,
            "model": "another-model",
            "approval": "bypass" if provider == "codex" else "bypassPermissions",
        },
        expected_revision=identities.read(owner).revision,
    )
    token = lab.machine.tokens.get(old.runner_id, "original-token")
    lab.client.headers.update({**_OWNER, RUNNER_TUNNEL_TOKEN_HEADER: token})
    ordinary = await lab.client.post(
        "/v1/sessions",
        json={
            "agent_id": old.agent_id,
            "labels": {f"omnigent.{provider}_native.bridge_id": old.id},
        },
    )
    assert ordinary.status_code == 400
    assert "A personal account requires a selected machine" in ordinary.text
    lab.router.runner_is_online = lambda rid: rid in lab.machine.running
    lab.router.runner_owner = lambda rid: owner
    lab.app.state.runner_session_initializer = Mock()
    init = AsyncMock(return_value=httpx.Response(200, json={}))
    lab.router.client_for_session_resources = lambda *a, **kw: SimpleNamespace(
        client=SimpleNamespace(post=init)
    )
    terminal = f"terminal_{provider}_main"
    transfer = AsyncMock(return_value=httpx.Response(200, json={"id": terminal}))
    monkeypatch.setattr(
        "omnigent.server.routes.sessions.routes_resources._get_runner_client_for_resource_access",
        AsyncMock(return_value=SimpleNamespace(post=transfer)),
    )
    before = [item.id for item in lab.store.list_items(old.id).data]
    if provider == "codex":
        new_id = await _create_thread_replacement_session(
            client=lab.client,
            old_session_id=old.id,
            bridge_dir=tmp_path,
            app_server_url="ws://fixture",
            new_thread_id="replacement",
        )
    else:
        monkeypatch.setattr(bridge, "_BRIDGE_ROOT", tmp_path / "root")
        folder = bridge.prepare_bridge_dir(
            old.id, bridge_id=old.labels[bridge.BRIDGE_ID_LABEL_KEY], workspace=tmp_path
        )
        if adapter == "claude-hook":
            from fastapi.testclient import TestClient

            from omnigent.harnesses.claude_native import hook

            with TestClient(lab.app, headers=dict(lab.client.headers)) as client:
                new_id = hook._create_clear_replacement_session(
                    client, "http://testserver", old.id, folder
                )
        else:
            new_id = await forwarder._create_clear_replacement_session(
                client=lab.client, old_session_id=old.id, bridge_dir=folder
            )
    transfer.assert_awaited_once_with(
        f"{lab.path}/resources/terminals/{terminal}/transfer",
        json={"target_session_id": new_id},
        timeout=10.0,
    )
    new = lab.store.get_conversation(new_id)
    init.assert_awaited_once()
    assert init.await_args.kwargs["json"]["session_id"] == new_id
    assert new and new.id != old.id
    assert (new.agent_id, new.runner_id, new.host_id, new.workspace) == (
        old.agent_id,
        old.runner_id,
        old.host_id,
        old.workspace,
    )
    assert new.labels.get(HARNESS_ACCOUNT_LABEL) == (_ACCOUNT_ID if named else None)
    assert new.harness_override == old.harness_override
    assert (
        new.model_override == old.model_override and new.reasoning_effort == old.reasoning_effort
    )
    assert new.terminal_launch_args == old.terminal_launch_args
    assert all(item.type == "resource_event" for item in lab.store.list_items(new_id).data)
    assert (
        lab.chat().runner_id is None and lab.chat().external_session_id == old.external_session_id
    )
    bridge_key = f"omnigent.{provider}_native.bridge_id"
    assert new.labels[bridge_key] == old.labels[bridge_key]
    assert lab.chat().labels[bridge_key] != new.labels[bridge_key]
    assert lab.chat().labels.get(HARNESS_ACCOUNT_LABEL) == new.labels.get(HARNESS_ACCOUNT_LABEL)
    assert [
        item.id for item in lab.store.list_items(old.id).data if item.type == "message"
    ] == before
    assert lab.machine.running == {old.runner_id}
    assert (await lab.client.get(f"/v1/sessions/{new_id}", headers=_EDITOR)).status_code in (
        403,
        404,
    )
    from omnigent.runner.session_init_protocol import build_runner_session_init_payload
    from omnigent.server.routes._sessions.helpers import _launch_runner_on_host_impl

    lab.machine.running.remove(old.runner_id)
    stopped = lab.store.clear_runner_id(new_id)
    launch = await _launch_runner_on_host_impl(
        stopped, lab.store, lab.app.state.host_registry, lab.machine.conn
    )
    assert launch.acknowledged
    frame = lab.machine.launches[-1]
    assert (frame.harness, frame.harness_account_id) == (
        f"{provider}-native",
        _ACCOUNT_ID if named else None,
    )
    resumed = lab.store.get_conversation(new_id)
    assert resumed and resumed.runner_id != old.runner_id
    envelope = build_runner_session_init_payload(resumed, server_version="fixture")
    assert envelope["session_init"]["snapshot"]["terminal_launch_args"] == old.terminal_launch_args


async def test_native_clear_requires_the_original_owner_runner_and_executor(lab: _Lab) -> None:
    from omnigent.native._native_supersession import NATIVE_ROTATION_SOURCE_HEADER

    lab.store.set_labels(lab.session_id, {HARNESS_ACCOUNT_LABEL: _ACCOUNT_ID})
    old = lab.chat()
    before = lab.store.list_items(old.id).data
    proof = {NATIVE_ROTATION_SOURCE_HEADER: old.id, RUNNER_TUNNEL_TOKEN_HEADER: "original-token"}
    labels = {"omnigent.codex_native.bridge_id": "original-bridge"}
    body = {"agent_id": old.agent_id, "labels": labels}
    lab.router.runner_is_online = lambda rid: rid in lab.machine.running
    lab.router.runner_owner = lambda rid: _OWNER["X-Forwarded-Email"]
    for headers, updates, status in (
        (_OWNER | {NATIVE_ROTATION_SOURCE_HEADER: old.id}, {}, 403),
        (_EDITOR | proof, {}, 403),
        (_STRANGER | proof, {}, 403),
        (_OWNER | proof | {RUNNER_TUNNEL_TOKEN_HEADER: "retired"}, {}, 403),
        (_OWNER | proof, {"agent_id": _CLAUDE}, 409),
        (_OWNER | proof, {"labels": {"omnigent.codex_native.bridge_id": "other"}}, 400),
        (_OWNER | proof, {"terminal_launch_args": ["--approve-for-me"]}, 400),
        (_OWNER | proof, {"harness_account_id": "b" * 32}, 400),
        (_OWNER | proof, {"harness_override": "claude-native"}, 400),
        (_OWNER | proof, {"host_id": uuid4().hex, "workspace": "/other"}, 400),
    ):
        response = await lab.client.post("/v1/sessions", headers=headers, json=body | updates)
        assert response.status_code == status, response.text
    for headers, status in (
        (_OWNER, 409),
        (_OWNER | proof | {RUNNER_TUNNEL_TOKEN_HEADER: "retired"}, 403),
    ):
        detach = await lab.client.patch(lab.path, headers=headers, json={"runner_id": ""})
        assert detach.status_code == status, detach.text
    assert lab.chat() == old
    assert lab.store.list_items(old.id).data == before
    assert lab.machine.running == {old.runner_id}
    assert len(lab.store.list_conversations_by_runner_id(old.runner_id)) == 1


async def test_native_clear_cannot_detach_a_replacement_runner(
    lab: _Lab, monkeypatch: pytest.MonkeyPatch
) -> None:
    from omnigent.native._native_supersession import NATIVE_ROTATION_SOURCE_HEADER

    lab.store.set_labels(lab.session_id, {HARNESS_ACCOUNT_LABEL: _ACCOUNT_ID})
    replace = lab.store.replace_runner_id
    new_runner = token_bound_runner_id("new-runner")

    def race(session_id, runner_id, **kwargs):
        replace(session_id, new_runner)
        return replace(session_id, runner_id, **kwargs)

    monkeypatch.setattr(lab.store, "replace_runner_id", race)
    response = await lab.client.patch(
        lab.path,
        headers={
            **_OWNER,
            NATIVE_ROTATION_SOURCE_HEADER: lab.session_id,
            RUNNER_TUNNEL_TOKEN_HEADER: "original-token",
        },
        json={"runner_id": "", "labels": {"omnigent.codex_native.bridge_id": "stale"}},
    )
    assert response.status_code == 409, response.text
    assert lab.chat().runner_id == new_runner
    assert lab.chat().labels["omnigent.codex_native.bridge_id"] == "original-bridge"


async def test_native_clear_refuses_a_profile_switch_during_creation(
    lab: _Lab, monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    from omnigent.harnesses.codex_native.forwarder import _create_thread_replacement_session
    from omnigent.server import execution_defaults

    lab.client.headers.update({**_OWNER, RUNNER_TUNNEL_TOKEN_HEADER: "original-token"})
    lab.router.runner_is_online = lambda rid: rid in lab.machine.running
    lab.router.runner_owner = lambda rid: _OWNER["X-Forwarded-Email"]
    old = lab.chat()
    apply = execution_defaults.apply_chat_defaults

    async def change_account(*args, **kwargs):
        body = await apply(*args, **kwargs)
        lab.store.set_labels(old.id, {HARNESS_ACCOUNT_LABEL: _ACCOUNT_ID})
        return body

    monkeypatch.setattr(execution_defaults, "apply_chat_defaults", change_account)
    with pytest.raises(httpx.HTTPStatusError) as failure:
        await _create_thread_replacement_session(
            client=lab.client,
            old_session_id=old.id,
            bridge_dir=tmp_path,
            app_server_url="ws://fixture",
            new_thread_id="replacement",
        )
    assert failure.value.response.status_code == 409
    assert lab.chat().runner_id == old.runner_id
    assert lab.chat().labels[HARNESS_ACCOUNT_LABEL] == _ACCOUNT_ID
    assert len(lab.store.list_conversations_by_runner_id(old.runner_id)) == 1


def _assert_original(lab: _Lab) -> None:
    """The chat is back on Codex and usable, without the retired runner's authority."""
    conv = lab.chat()
    assert conv.agent_id == _CODEX and conv.harness_override is None
    assert conv.external_session_id == "original-thread"
    assert conv.model_override == "gpt-original" and conv.reasoning_effort == "high"
    assert conv.terminal_launch_args == ["--sandbox", "read-only"]
    assert conv.labels["omnigent.codex_native.bridge_id"] == "original-bridge"
    assert "omnigent.claude_native.bridge_id" not in conv.labels
    assert conv.runner_id is None and conv.workspace_transition is None
    assert lab.raw_transition() is None


async def test_switch_there_and_back_keeps_the_chat_and_rebuilds_its_recording(
    lab: _Lab,
) -> None:
    before = [item.id for item in lab.store.list_items(lab.session_id).data]
    original_runner = lab.chat().runner_id
    connector = "omnigent.mcp_service.mail"
    lab.store.set_labels(lab.session_id, {connector: "1"})
    lab.store.update_conversation(lab.session_id, codex_service_tier="priority")

    switched = await lab.switch(_CLAUDE, account=_ACCOUNT_ID)

    assert switched.status_code == 200, switched.text
    assert switched.json() == {
        "status": "ready",
        "session_id": lab.session_id,
        "agent_id": _CLAUDE,
        "harness": "claude-native",
    }
    conv = lab.chat()
    claude = native_coding_agent_for_agent_name(CLAUDE_NATIVE_AGENT_NAME)
    assert claude is not None
    assert (conv.agent_id, conv.harness_override) == (_CLAUDE, "claude-native")
    assert claude.presentation_labels.items() <= conv.labels.items()
    assert conv.labels[HARNESS_ACCOUNT_LABEL] == _ACCOUNT_ID
    assert conv.external_session_id == "rebuilt" and conv.workspace_transition is None
    # Choices that only fit the previous harness do not reach the new one.
    assert conv.model_override is None and conv.reasoning_effort is None
    assert conv.codex_service_tier is None and connector not in conv.labels
    assert "omnigent.codex_native.bridge_id" not in conv.labels
    assert [item.id for item in lab.store.list_items(lab.session_id).data] == before
    assert original_runner not in lab.machine.running
    assert lab.machine.running == {conv.runner_id}
    [launch] = lab.machine.launches
    assert (launch.harness, launch.harness_account_id) == ("claude-native", _ACCOUNT_ID)

    first_bridge = conv.labels["omnigent.claude_native.bridge_id"]
    assert (await lab.switch(_CODEX)).status_code == 200
    returned = lab.chat()
    assert returned.codex_service_tier == "default" and returned.model_override is None
    assert connector not in returned.labels
    assert (await lab.switch(_CLAUDE)).status_code == 200
    conv = lab.chat()
    assert HARNESS_ACCOUNT_LABEL not in conv.labels
    assert conv.labels["omnigent.claude_native.bridge_id"] != first_bridge


async def test_read_only_chat_starts_read_only_in_each_harness(lab: _Lab) -> None:
    started_with: list[list[str] | None] = []

    async def start(_runner_id: str) -> None:
        started_with.append(lab.chat().terminal_launch_args)
        assert (await lab.runner_records()).status_code == 200

    lab.machine.startup = start
    for target in (_CLAUDE, _CODEX, _CLAUDE):
        switched = await lab.switch(target)
        assert switched.status_code == 200, switched.text
    planning = ["--permission-mode", "plan"]
    assert started_with == [planning, CODEX_ARGS["read-only"], planning]


@pytest.mark.parametrize("fault", ["silent", "mismatch", "changed_at_confirmation"])
async def test_switch_requires_the_selected_claude_mode(
    lab: _Lab, monkeypatch: pytest.MonkeyPatch, fault: str
) -> None:
    lab.machine.report_mode = False
    if fault == "silent":
        monkeypatch.setattr(
            "omnigent.server.routes._sessions.common._HOST_RELAUNCH_RUNNER_CONNECT_TIMEOUT_S", 0
        )
    else:

        async def start(_runner: str) -> None:
            assert (await lab.runner_records()).status_code == 200
            mode = "default" if fault == "mismatch" else "plan"
            lab.store.set_labels(lab.session_id, {_CLAUDE_MODE: mode})

        lab.machine.startup = start
    if fault == "changed_at_confirmation":
        switch = lab.store.switch_native_agent

        def change_mode(*args: Any, **kwargs: Any) -> None:
            if kwargs["phase"] == "confirm":
                lab.store.set_labels(lab.session_id, {_CLAUDE_MODE: "default"})
            switch(*args, **kwargs)

        monkeypatch.setattr(lab.store, "switch_native_agent", change_mode)

    result = await lab.switch()
    assert result.status_code == (504 if fault == "silent" else 409), result.text
    _assert_original(lab)
    assert not lab.machine.running


@pytest.mark.parametrize("when", ["before_stop", "after_stop", "reserve"])
@pytest.mark.parametrize(
    "change", ["confirm", "other_mode", "other_label", "account", "runner", "args"]
)
async def test_immediate_return_checks_claude_startup_report(
    lab: _Lab, monkeypatch: pytest.MonkeyPatch, when: str, change: str
) -> None:
    assert (await lab.switch(_CLAUDE, account=_ACCOUNT_ID)).status_code == 200
    # A chat opened by an earlier release may still lack its first pane observation.
    lab.store.delete_label(lab.session_id, _CLAUDE_MODE)
    source = lab.chat()
    assert _CLAUDE_MODE not in source.labels
    assert source.terminal_launch_args == ["--permission-mode", "plan"]
    lab.machine.launches.clear()

    def report() -> None:
        labels = {_CLAUDE_MODE: "default" if change == "other_mode" else "plan"}
        if change == "other_label":
            labels["unrelated"] = "changed"
        if change == "account":
            labels[HARNESS_ACCOUNT_LABEL] = "b" * 32
        if change == "runner":
            lab.store.replace_runner_id(lab.session_id, "replacement")
        if change == "args":
            lab.store.update_conversation(
                lab.session_id, terminal_launch_args=["--permission-mode", "default"]
            )
        lab.store.set_labels(lab.session_id, labels)

    if when == "before_stop":
        admission = lab.app.state.host_registry.admit_launch

        def first_admission(*_: Any) -> None:
            admission.side_effect = None
            report()

        admission.side_effect = first_admission
    elif when == "after_stop":

        def answer(connection: Any, raw: str) -> None:
            lab.machine.answer(connection, raw)
            if isinstance(decode_host_frame(raw), HostStopRunnerFrame):
                report()

        lab.app.state.host_registry.send_text.side_effect = answer
    else:
        switch = lab.store.switch_native_agent

        def reserve(*args: Any, **kwargs: Any) -> None:
            if kwargs["phase"] == "reserve":
                report()
            switch(*args, **kwargs)

        monkeypatch.setattr(lab.store, "switch_native_agent", reserve)

    result = await lab.switch(_CODEX)
    current = lab.chat()
    assert current.workspace_transition is None and current.host_id == lab.host_id
    if change == "confirm":
        assert result.status_code == 200, result.text
        assert current.agent_id == _CODEX
        assert current.terminal_launch_args == CODEX_ARGS["read-only"]
        assert lab.machine.running == {current.runner_id}
        assert _CLAUDE_MODE not in current.labels and HARNESS_ACCOUNT_LABEL not in current.labels
        return
    assert result.status_code == 409, result.text
    assert current.agent_id == _CLAUDE
    assert current.external_session_id == source.external_session_id
    expected_account = "b" * 32 if change == "account" else _ACCOUNT_ID
    assert current.labels[HARNESS_ACCOUNT_LABEL] == expected_account
    assert current.labels[_CLAUDE_MODE] == ("default" if change == "other_mode" else "plan")
    expected_mode = "default" if change == "args" else "plan"
    assert current.terminal_launch_args == ["--permission-mode", expected_mode]
    assert not lab.machine.launches
    assert lab.machine.running == ({source.runner_id} if when == "before_stop" else set())
    if change == "runner":
        assert current.runner_id == "replacement"
    else:
        assert current.runner_id == (source.runner_id if when == "before_stop" else None)
    if change == "other_mode":
        refused = await lab.switch(_CODEX)
        assert refused.json()["error"]["code"] == "permission_confirmation_required"
        assert not lab.machine.launches
    if change == "other_label":
        assert current.labels["unrelated"] == "changed"
        lab.app.state.host_registry.send_text.side_effect = lab.machine.answer
        assert (await lab.switch(_CODEX)).status_code == 200
        assert lab.chat().terminal_launch_args == CODEX_ARGS["read-only"]


async def test_claude_confirmation_cannot_disappear_during_stop(lab: _Lab) -> None:
    assert (await lab.switch(_CLAUDE)).status_code == 200
    registry = lab.app.state.host_registry
    lab.store.delete_label(lab.session_id, _CLAUDE_MODE)
    registry.admit_launch.side_effect = lambda *_: lab.store.set_labels(
        lab.session_id, {_CLAUDE_MODE: "plan"}
    )

    def remove_report(connection: Any, raw: str) -> None:
        lab.machine.answer(connection, raw)
        if isinstance(decode_host_frame(raw), HostStopRunnerFrame):
            lab.store.delete_label(lab.session_id, _CLAUDE_MODE)

    registry.send_text.side_effect = remove_report
    result = await lab.switch(_CODEX)
    assert result.status_code == 409
    assert lab.chat().agent_id == _CLAUDE and lab.chat().runner_id is None
    assert lab.chat().terminal_launch_args == ["--permission-mode", "plan"]


async def test_broader_target_needs_consent_and_a_refusal_changes_nothing(lab: _Lab) -> None:
    assert (await lab.switch(_CLAUDE)).status_code == 200
    lab.store.update_conversation(
        lab.session_id, terminal_launch_args=["--permission-mode", "default"]
    )
    lab.store.set_labels(lab.session_id, {"omnigent.claude_native.permission_mode": "default"})
    before, items = lab.chat(), lab.store.list_items(lab.session_id).data
    launches = list(lab.machine.launches)

    refused = await lab.switch(_CODEX)

    assert refused.status_code == 409
    assert refused.json()["error"]["code"] == "permission_confirmation_required"
    assert lab.chat() == before and lab.raw_transition() is None
    assert lab.store.list_items(lab.session_id).data == items
    assert lab.machine.running == {before.runner_id} and lab.machine.launches == launches

    confirmed = await lab.switch(_CODEX, confirm_broader_permissions=True)
    assert confirmed.status_code == 200, confirmed.text
    assert lab.chat().terminal_launch_args == CODEX_ARGS["ask-for-approval"]


async def test_fork_into_the_other_harness_follows_the_same_rule(lab: _Lab) -> None:
    async def fork(agent_id: str, **options: Any) -> httpx.Response:
        return await lab.client.post(
            f"{lab.path}/fork", headers=_OWNER, json={"agent_id": agent_id, **options}
        )

    def forked(response: httpx.Response) -> Any:
        assert response.status_code == 201, response.text
        return lab.store.get_conversation(response.json()["id"])

    def chats() -> int:
        with get_or_create_engine(lab.db_uri).connect() as connection:
            return connection.execute(text("SELECT COUNT(*) FROM conversations")).scalar_one()

    lab.store.set_labels(lab.session_id, {CODEX_NEXT_TURN_LABEL: "read-only"})
    planning = forked(await fork(_CLAUDE))
    assert planning.terminal_launch_args == ["--permission-mode", "plan"]
    assert CODEX_NEXT_TURN_LABEL not in planning.labels

    profile = {"host_id": lab.host_id, "harness": "claude-native", "account_id": _ACCOUNT_ID}
    named = forked(await fork(_CLAUDE, harness_account=profile))
    assert named.host_id is None and named.runner_id is None
    assert named.labels["omnigent.fork.account_host_id"] == lab.host_id
    assert named.labels[HARNESS_ACCOUNT_LABEL] == _ACCOUNT_ID
    assert HARNESS_ACCOUNT_LABEL not in lab.chat().labels
    owner = _OWNER["X-Forwarded-Email"]
    other_host = uuid4().hex
    lab.app.state.host_store.upsert_on_connect(other_host, "other", owner)
    for machine in (lab.host_id, other_host):
        lab.app.state.host_registry.get.side_effect = lambda key: SimpleNamespace(host_id=key)
        try:
            target = resolve_host_launch(
                user_id=owner,
                host_id=machine,
                session_id=named.id,
                host_store=lab.app.state.host_store,
                host_registry=lab.app.state.host_registry,
                conversation_store=lab.store,
                permission_store=None,
            )
        except OmnigentError as exc:
            assert machine == other_host and exc.code == ErrorCode.CONFLICT
        else:
            assert target.host.host_id == machine == lab.host_id
    lab.app.state.host_registry.get.side_effect = lambda _key: lab.machine.conn
    before = chats()
    for changed in ({"account_id": "b" * 32}, {"host_id": "other"}, {"harness": "codex-native"}):
        rejected = await fork(_CLAUDE, harness_account=profile | changed)
        assert rejected.status_code in {404, 409}
    assert chats() == before

    assert (await lab.switch(_CLAUDE)).status_code == 200
    lab.store.update_conversation(
        lab.session_id, terminal_launch_args=["--permission-mode", "default"]
    )
    before = chats()
    refused = await fork(_CODEX)
    assert refused.status_code == 409
    assert refused.json()["error"]["code"] == "permission_confirmation_required"
    assert chats() == before

    confirmed = forked(await fork(_CODEX, confirm_broader_permissions=True))
    assert confirmed.terminal_launch_args == CODEX_ARGS["ask-for-approval"]
    picked = forked(await fork(_CODEX, terminal_launch_args=CODEX_ARGS["read-only"]))
    assert picked.terminal_launch_args == CODEX_ARGS["read-only"]


async def test_mode_changed_during_the_checks_keeps_the_runner(lab: _Lab) -> None:
    runner_id = lab.chat().runner_id

    async def owner_changes_mode(*_: Any) -> None:
        lab.store.update_conversation(
            lab.session_id, terminal_launch_args=["--sandbox", "workspace-write"]
        )

    lab.app.state.host_registry.admit_launch.side_effect = owner_changes_mode
    assert (await lab.switch()).status_code == 409
    assert lab.machine.running == {runner_id} and lab.chat().agent_id == _CODEX


@pytest.mark.parametrize(
    ("reported", "args", "expected"),
    [
        ("read-only", None, "plan"),
        (None, ["--sandbox=read-only"], "plan"),
        (None, ["-c", 'default_permissions=":read-only"'], "plan"),
        ("ask-for-approval", None, "default"),
        ("approve-for-me", ["--approve-for-me"], "default"),
        ("", ["-c", 'default_permissions="mine"'], "default"),
        (None, None, "default"),
        ("full-access", ["--sandbox", "read-only"], "default"),
        ("full-access", None, None),
    ],
)
def test_codex_chat_moves_to_a_claude_mode_that_asks(
    reported: str | None, args: list[str] | None, expected: str | None
) -> None:
    labels = {} if reported is None else {CODEX_NEXT_TURN_LABEL: reported}
    chat: Any = SimpleNamespace(labels=labels, terminal_launch_args=args)
    assert approval_after_switch(chat, "claude-native") == (expected, False)
    chat.labels["omnigent.codex_native.collaboration_mode"] = "plan"
    assert approval_after_switch(chat, "claude-native") == ("plan", False)


@pytest.mark.parametrize(
    ("reported", "args", "expected"),
    [
        ("plan", None, ("read-only", False)),
        (None, ["--permission-mode", "plan"], ("read-only", False)),
        ("auto", ["--permission-mode", "auto"], ("approve-for-me", False)),
        ("bypassPermissions", ["--dangerously-skip-permissions"], (None, False)),
        ("default", None, ("ask-for-approval", True)),
        ("acceptEdits", None, ("ask-for-approval", True)),
        ("dontAsk", None, ("ask-for-approval", True)),
        (None, None, ("ask-for-approval", True)),
        ("auto", ["--permission-mode", "plan"], ("ask-for-approval", True)),
        ("auto", ["--disallowedTools", "Bash"], ("ask-for-approval", True)),
    ],
)
def test_claude_chat_that_asks_or_limits_tools_needs_consent_for_codex(
    reported: str | None, args: list[str] | None, expected: tuple[str | None, bool]
) -> None:
    labels = {} if reported is None else {"omnigent.claude_native.permission_mode": reported}
    chat: Any = SimpleNamespace(labels=labels, terminal_launch_args=args)
    assert approval_after_switch(chat, "codex-native") == expected


async def test_only_the_owner_can_switch(lab: _Lab) -> None:
    assert (await lab.switch(headers=_EDITOR)).status_code == 403
    assert (await lab.switch(headers=_STRANGER)).status_code in {403, 404}
    assert (await lab.switch(headers={})).status_code == 401
    missing_account = await lab.client.post(
        f"{lab.path}/switch-agent", headers=_OWNER, json={"agent_id": _CLAUDE}
    )
    assert missing_account.status_code == 422
    assert lab.machine.launches == [] and lab.chat().agent_id == _CODEX


async def test_unavailable_targets_leave_the_running_chat_alone(lab: _Lab) -> None:
    runner_id = lab.chat().runner_id
    assert (await lab.switch(_CODEX)).status_code == 409
    assert (await lab.switch(builtin_agent_id("pi-native-ui"))).status_code == 409
    assert (await lab.switch(uuid4().hex)).status_code == 404
    assert (await lab.switch(account="b" * 32)).status_code == 404
    lab.app.state.host_registry.request_harness_accounts.side_effect = None
    lab.app.state.host_registry.request_harness_accounts.return_value = {"signed_in": False}
    assert (await lab.switch()).status_code == 409
    assert lab.machine.running == {runner_id}
    assert lab.chat().runner_id == runner_id and lab.chat().agent_id == _CODEX


@pytest.mark.parametrize("waiting", [True, False], ids=["awaiting-read", "shelf"])
async def test_another_clients_pending_message_keeps_its_target(lab: _Lab, waiting: bool) -> None:
    queue = MessageQueueStore(lab.store)
    runner_id = lab.chat().runner_id
    stable = uuid4().hex

    def save(state: dict[str, Any], _: Any) -> None:
        if waiting:
            state["followups"] = {stable: {"state": "pending", "author": "other"}}
        else:
            state["messages"] = [{"stableId": stable, "author": "other"}]

    queue.mutate(lab.session_id, "save_other_input", save)
    before = queue.read(lab.session_id)
    account = await lab.client.put(
        f"{lab.path}/harness-account", headers=_OWNER, json={"harness_account_id": _ACCOUNT_ID}
    )
    for result in (account, await lab.switch()):
        assert result.status_code == 409 and "before switching" in result.text
    assert queue.read(lab.session_id) == before
    assert lab.machine.running == {runner_id} and lab.machine.launches == []


async def _browser_binding(client: httpx.AsyncClient, path: str) -> str | None:
    """Compare the editor's snapshot with both paged and lightweight sidebar rows."""
    snapshot = await client.get(path)
    assert snapshot.status_code == 200, snapshot.text
    binding = snapshot.json()["queue_binding"]
    for query in ("limit=1", "limit=1&sidebar=roots", "limit=1&sidebar=matches"):
        page = await client.get(f"/v1/sessions?{query}")
        assert page.status_code == 200, page.text
        [row] = page.json()["data"]
        assert row["id"] == snapshot.json()["id"]
        assert row["queue_binding"] == binding
        assert HARNESS_ACCOUNT_LABEL not in row["labels"]
    return binding


@pytest.mark.parametrize(
    "target", ["harness", "machine-to-named", "named-to-named", "named-to-machine"]
)
async def test_offline_browser_queue_keeps_the_editors_target(
    lab: _Lab, target: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    from omnigent.server.auth import LEVEL_READ
    from tests.server.integration.test_message_queue import message
    from tests.server.integration.test_sessions_web_send_stable_id import _stub_runner

    editor_id = _EDITOR["X-Forwarded-Email"]
    permissions = SqlAlchemyPermissionStore(lab.db_uri)
    if target.startswith("named-to-"):
        lab.store.set_labels(lab.session_id, {HARNESS_ACCOUNT_LABEL: "b" * 32})
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=lab.app), base_url="http://test", headers=_EDITOR
    ) as editor:
        captured = await _browser_binding(editor, lab.path)
        assert captured and lab.host_id not in captured and editor_id not in captured
        draft = message("offline follow-up")
        headers = {
            "X-Triune-Expected-Host-Id": lab.host_id,
            "X-Triune-Expected-Queue-Binding": captured,
            "Idempotency-Key": draft["stableId"],
            "x-omnigent-hold-when-host-offline": "on",
        }
        events = f"{lab.path}/events"
        permissions.grant(editor_id, lab.session_id, LEVEL_READ)
        denied = await editor.post(events, headers=headers, json=draft["event"])
        assert denied.status_code == 403, denied.text
        if target == "harness":
            changed = await lab.switch(_CLAUDE)
        else:
            changed = await lab.client.put(
                f"{lab.path}/harness-account",
                headers=_OWNER,
                json={"harness_account_id": None if target == "named-to-machine" else _ACCOUNT_ID},
            )
        assert changed.status_code == 200, changed.text
        assert lab.chat().host_id == lab.host_id
        assert lab.chat().agent_id == (_CLAUDE if target == "harness" else _CODEX)
        permissions.grant(editor_id, lab.session_id, LEVEL_EDIT)
        current = await _browser_binding(editor, lab.path)
        assert current and current != captured and _ACCOUNT_ID not in current
        lab.store.set_runner_id(lab.session_id, uuid4().hex)
        lab.store.update_conversation(lab.session_id, title="Renamed after reconnect")
        assert await _browser_binding(editor, lab.path) == current

        calls: list[dict[str, Any]] = []
        runner = _stub_runner(monkeypatch, calls)
        relay_ready = "omnigent.server.routes.sessions._ensure_runner_relay_ready"
        monkeypatch.setattr(relay_ready, AsyncMock())
        try:
            stale = await editor.post(events, headers=headers, json=draft["event"])
            assert stale.status_code == 409, stale.text
            assert stale.json()["error"]["message"] == (
                "Chat target changed. Review before sending."
            )
            assert not calls and not lab.store.get_item(lab.session_id, draft["stableId"])
            assert not lab.store.list_pending_inputs(lab.session_id)
            # Only an explicit review submits this same input against the new target.
            headers["X-Triune-Expected-Queue-Binding"] = current
            accepted = await editor.post(events, headers=headers, json=draft["event"])
            assert accepted.status_code == 202, accepted.text
            assert [c["content"] for c in calls if c.get("type") == "message"] == [
                draft["event"]["data"]["content"]
            ]
        finally:
            await runner.aclose()


async def test_invalid_stored_login_is_an_explicit_null_browser_target(lab: _Lab) -> None:
    lab.store.set_labels(lab.session_id, {HARNESS_ACCOUNT_LABEL: "malformed"})
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=lab.app), base_url="http://test", headers=_EDITOR
    ) as editor:
        assert await _browser_binding(editor, lab.path) is None


@pytest.mark.parametrize("target", ["account", "harness"])
@pytest.mark.parametrize("immediate", [False, True])
async def test_suspended_editor_draft_survives_owner_switch(
    lab: _Lab, target: str, immediate: bool, monkeypatch: pytest.MonkeyPatch
) -> None:
    from omnigent.server.message_queue import QueuedStartupInputs, execution_scope
    from omnigent.server.routes.message_queue import create_message_queue_router
    from tests.server.integration.test_message_queue import message

    permissions = SqlAlchemyPermissionStore(lab.db_uri)
    startup = QueuedStartupInputs(lab.store, lab.app.state.host_registry)
    lab.app.state.startup_inputs = startup
    queue = startup.message_queue
    lab.app.include_router(
        create_message_queue_router(
            queue,
            auth_provider=UnifiedAuthProvider(source="header", local_single_user=False),
            permission_store=permissions,
            file_store=None,
        ),
        prefix="/v1",
    )
    path = f"{lab.path}/queued-messages"
    draft = message("private editor draft")
    draft["requiresRetry"] = True
    original = "b" * 32
    lab.store.set_labels(lab.session_id, {HARNESS_ACCOUNT_LABEL: original})
    scope = execution_scope(lab.chat())

    async def switch(headers: dict[str, str] = _OWNER) -> httpx.Response:
        if target == "account":
            return await lab.client.put(
                f"{lab.path}/harness-account",
                headers=headers,
                json={"harness_account_id": _ACCOUNT_ID},
            )
        return await lab.switch(headers=headers)

    try:
        assert (await lab.client.post(path, headers=_EDITOR, json=draft)).status_code == 201
        if immediate:
            active = queue.store.read(lab.session_id)
            assert (await switch(_EDITOR)).status_code == 403
            assert (await switch()).status_code == 409
            assert queue.store.read(lab.session_id) == active
        permissions.revoke(_EDITOR["X-Forwarded-Email"], lab.session_id)
        if not immediate:
            await queue.recover(lab.app, lab.session_id)
        with monkeypatch.context() as checks:
            recovery = AsyncMock(side_effect=AssertionError("Switch must not recover deliveries"))
            checks.setattr(queue, "recover", recovery)
            before = queue.store.read(lab.session_id)
            if immediate:

                async def start_turn(*_: Any) -> None:
                    lab.store.set_session_live_status(lab.session_id, "running")
                    raise HTTPException(403)

                denied = await switch(_STRANGER)
                assert denied.status_code == 404 and original not in denied.text
                lab.store.set_session_live_status(lab.session_id, "running")
                assert (await switch()).status_code == 409
                lab.store.set_session_live_status(lab.session_id, "idle")
                with monkeypatch.context() as fault:
                    fault.setattr(queue, "authorize", AsyncMock(side_effect=HTTPException(503)))
                    unavailable = await switch()
                    assert unavailable.status_code == 409 and original not in unavailable.text
                    fault.setattr(queue, "authorize", start_turn)
                    assert (await switch()).status_code == 409
                    assert lab.chat().live_status == "running"
                    lab.store.set_session_live_status(lab.session_id, "idle")
                assert queue.store.read(lab.session_id) == before
                assert lab.chat().labels[HARNESS_ACCOUNT_LABEL] == original
                assert lab.machine.running == {lab.chat().runner_id}
            result = await switch()
            assert result.status_code == 200, result.text
            assert original not in result.text and draft["text"] not in result.text
            recovery.assert_not_awaited()
            assert not lab.store.list_pending_inputs(lab.session_id)
        permissions.grant(_EDITOR["X-Forwarded-Email"], lab.session_id, LEVEL_EDIT)
        assert lab.session_id not in startup._host_work_ids(lab.host_id)
        await startup._recover_session(lab.app, lab.session_id, lab.machine.conn)
        assert not lab.store.list_pending_inputs(lab.session_id)
        assert execution_scope(lab.chat()) != scope
        [saved] = queue.store.read(lab.session_id)["suspended"]
        assert saved["scope"] == scope and saved["text"] == draft["text"]
        assert (await lab.client.get(path, headers=_OWNER)).json()["data"] == []
        reviewed = await lab.client.get(path, headers=_EDITOR)
        assert original not in reviewed.text and reviewed.json()["data"][0]["requiresRetry"]
    finally:
        await startup.shutdown()


async def test_busy_chats_are_rejected_before_their_runner_stops(lab: _Lab) -> None:
    runner_id = lab.chat().runner_id
    with _mark_dispatch_in_flight(lab.session_id):
        assert (await lab.switch()).status_code == 409
    for status in ("running", "waiting"):
        lab.store.set_session_live_status(lab.session_id, status)
        assert (await lab.switch()).status_code == 409
    lab.store.set_session_live_status(lab.session_id, "idle")
    lab.store.set_pending_elicitation_count(lab.session_id, 1)
    assert (await lab.switch()).status_code == 409
    lab.store.set_pending_elicitation_count(lab.session_id, 0)
    shared = lab.store.create_conversation(host_id=lab.host_id, workspace=_WORKSPACE)
    lab.store.set_runner_id(shared.id, runner_id)
    assert (await lab.switch()).status_code == 409
    assert lab.machine.running == {runner_id} and lab.machine.launches == []


async def test_messages_and_edits_are_refused_while_the_target_starts(lab: _Lab) -> None:
    seen: list[httpx.Response] = []

    async def start(_runner_id: str) -> None:
        body = {"role": "user", "content": [{"type": "input_text", "text": "too early"}]}
        seen.append(
            await lab.client.post(
                f"{lab.path}/events", headers=_OWNER, json={"type": "message", "data": body}
            )
        )
        seen.append(await lab.switch(_CODEX))
        seen.append(
            await lab.client.patch(lab.path, headers=_OWNER, json={"model_override": "opus"})
        )
        retired = {**_OWNER, RUNNER_TUNNEL_TOKEN_HEADER: "original-token"}
        seen.append(
            await lab.client.patch(lab.path, headers=retired, json={"external_session_id": "x"})
        )
        assert (await lab.runner_records()).status_code == 200

    lab.machine.startup = start
    before = len(lab.store.list_items(lab.session_id).data)
    assert (await lab.switch()).status_code == 200
    assert [response.status_code for response in seen] == [409, 409, 409, 409]
    assert len(lab.store.list_items(lab.session_id).data) == before
    assert lab.chat().external_session_id == "rebuilt"


async def test_terminal_startup_notice_does_not_undo_the_switch(lab: _Lab) -> None:
    async def start(_runner_id: str) -> None:
        assert (await lab.runner_records()).status_code == 200
        notice = ResourceEventData(
            event_type="session.resource.created",
            resource_id="terminal_claude",
            resource_type="terminal",
        )
        lab.store.append(
            lab.session_id,
            [NewConversationItem(type="resource_event", response_id="terminal", data=notice)],
        )

    lab.machine.startup = start
    switched = await lab.switch()
    assert switched.status_code == 200, switched.text
    assert lab.chat().agent_id == _CLAUDE


@pytest.mark.parametrize("fault", ["refused", "crashed", "no_recording", "unproven", "late_item"])
@pytest.mark.parametrize("named", [False, True], ids=["machine", "named"])
async def test_failed_target_restores_the_original_harness(
    lab: _Lab, fault: str, named: bool
) -> None:
    original = "c" * 32 if named else None
    target = _ACCOUNT_ID if named else None
    if original:
        lab.store.set_labels(lab.session_id, {HARNESS_ACCOUNT_LABEL: original})

    async def start(runner_id: str) -> None:
        if fault == "crashed":
            # The host reaps an exited runner and no longer knows it.
            lab.machine.running.discard(runner_id)
            raise HTTPException(504, "The destination runner did not connect.")
        if fault == "unproven":
            unproven = await lab.runner_records("blank-session", proof=False)
            assert unproven.status_code == 409, unproven.text
        if fault == "late_item":
            assert (await lab.runner_records()).status_code == 200
            lab.store.append(lab.session_id, [_message("user", "missing from the recording")])

    lab.machine.startup = start
    lab.machine.refuse = fault == "refused"
    response = await lab.switch(account=target)

    expected = {"refused": 503, "crashed": 504}.get(fault, 409)
    assert response.status_code == expected, response.text
    _assert_original(lab)
    assert lab.chat().labels.get(HARNESS_ACCOUNT_LABEL) == original
    assert lab.machine.launches[-1].harness_account_id == target
    assert lab.machine.running == set()
    # The restored chat accepts another attempt.
    lab.machine.refuse = False

    async def healthy(_runner_id: str) -> None:
        assert (await lab.runner_records()).status_code == 200

    lab.machine.startup = healthy
    assert (await lab.switch(account=target)).status_code == 200
    assert lab.chat().labels.get(HARNESS_ACCOUNT_LABEL) == target


async def test_chat_without_model_history_needs_no_rebuilt_recording(lab: _Lab) -> None:
    codex = native_coding_agent_for_agent_name(CODEX_NATIVE_AGENT_NAME)
    assert codex is not None
    fresh = lab.store.create_conversation(
        agent_id=_CODEX,
        host_id=lab.host_id,
        workspace=_WORKSPACE,
        labels=codex.presentation_labels,
    )
    SqlAlchemyPermissionStore(lab.db_uri).grant(_OWNER["X-Forwarded-Email"], fresh.id, LEVEL_OWNER)
    lab.session_id = fresh.id

    async def start(_runner_id: str) -> None:
        assert (await lab.runner_records("blank-session", proof=False)).status_code == 200

    lab.machine.startup = start
    assert (await lab.switch()).status_code == 200
    assert lab.chat().external_session_id == "blank-session"


async def test_stale_snapshots_and_generations_cannot_settle(lab: _Lab) -> None:
    stale = lab.chat()
    claude = native_coding_agent_for_agent_name(CLAUDE_NATIVE_AGENT_NAME)
    assert claude is not None

    def write(phase: Any, operation: str, runner: str, previous: Any = None) -> None:
        lab.store.switch_native_agent(
            previous or lab.chat(),
            phase=phase,
            runner_id=runner,
            agent_id=_CLAUDE,
            harness="claude-native",
            account_id=None,
            launch_args=None,
            presentation=claude.presentation_labels,
            operation_id=operation,
        )

    lab.store.update_conversation(lab.session_id, reasoning_effort="low")
    with pytest.raises(OmnigentError, match="Chat changed"):
        write("reserve", "1" * 32, "runner-1", stale)
    lab.store.update_conversation(lab.session_id, reasoning_effort="high")

    source = lab.chat()
    write("reserve", "1" * 32, "runner-1", source)
    for phase, operation, runner in (
        ("reserve", "2" * 32, "runner-2"),
        ("confirm", "2" * 32, "runner-1"),
        ("confirm", "1" * 32, "runner-2"),
        ("confirm", "1" * 32, "runner-1"),  # no native recording yet
    ):
        with pytest.raises(OmnigentError, match="Chat changed"):
            write(phase, operation, runner)
    for operation, runner in (("2" * 32, "runner-1"), ("1" * 32, "runner-2")):
        with pytest.raises(OmnigentError, match="Chat changed"):
            lab.store.restore_native_switch(
                lab.session_id, operation_id=operation, runner_id=runner
            )
    lab.store.set_external_session_id(lab.session_id, "rebuilt")
    write("confirm", "1" * 32, "runner-1", source)
    # A rollback arriving after confirmation must not undo the accepted switch.
    with pytest.raises(OmnigentError, match="Chat changed"):
        lab.store.restore_native_switch(
            lab.session_id, operation_id="1" * 32, runner_id="runner-1"
        )
    assert lab.chat().agent_id == _CLAUDE


async def test_private_recovery_data_never_leaves_the_store(lab: _Lab) -> None:
    lab.store.set_labels(lab.session_id, {HARNESS_ACCOUNT_LABEL: "c" * 32})
    bodies: list[str] = []

    async def start(_runner_id: str) -> None:
        raw = lab.raw_transition()
        assert raw is not None and raw["_native_backup"]["external"] == "original-thread"
        assert raw["_native_backup"]["labels"][HARNESS_ACCOUNT_LABEL] == "c" * 32
        state = lab.chat().workspace_transition
        assert state["kind"] == "native_switch" and state["blocked"]
        assert "_native_backup" not in state
        for path in (lab.path, f"{lab.path}/labels", f"{lab.path}/items", "/v1/sessions"):
            for headers in (_OWNER, _EDITOR):
                response = await lab.client.get(path, headers=headers)
                assert response.status_code == 200, (path, response.text)
                bodies.append(response.text)
        assert (await lab.runner_records()).status_code == 200

    lab.machine.startup = start
    assert (await lab.switch()).status_code == 200
    for body in bodies:
        assert "_native_backup" not in body
        assert "original-thread" not in body and "c" * 32 not in body


@pytest.mark.parametrize("runner_survived", [True, False])
@pytest.mark.parametrize("trigger", ["machine_reconnects", "owner_retries"])
async def test_server_restart_mid_switch_recovers(
    lab: _Lab, runner_survived: bool, trigger: str
) -> None:
    # The state a killed server leaves behind: reserved, launched and never settled.
    source, token = lab.chat(), "reserved-token"
    reserved = token_bound_runner_id(token)
    claude = native_coding_agent_for_agent_name(CLAUDE_NATIVE_AGENT_NAME)
    assert claude is not None
    lab.store.switch_native_agent(
        source,
        phase="reserve",
        runner_id=reserved,
        agent_id=_CLAUDE,
        harness="claude-native",
        account_id=None,
        launch_args=None,
        presentation=claude.presentation_labels,
        operation_id="1" * 32,
    )
    lab.machine.tokens[reserved] = token
    lab.machine.running = {reserved} if runner_survived else set()

    blocked = lab.chat()
    assert blocked.runner_id == reserved
    assert blocked.workspace_transition["blocked"]
    body = {"role": "user", "content": [{"type": "input_text", "text": "hello"}]}
    send = await lab.client.post(
        f"{lab.path}/events", headers=_OWNER, json={"type": "message", "data": body}
    )
    assert send.status_code == 409 and "Harness switch" in send.text

    if trigger == "machine_reconnects":
        await lab.recover()
        _assert_original(lab)
        assert lab.machine.running == set()
        await lab.recover()
        _assert_original(lab)
    else:
        retried = await lab.switch()
        assert retried.status_code == 200, retried.text
        assert lab.chat().agent_id == _CLAUDE and lab.chat().external_session_id == "rebuilt"
        assert lab.machine.running == {lab.chat().runner_id}


@pytest.fixture
def workspace_events(lab: _Lab, monkeypatch: pytest.MonkeyPatch) -> list[dict[str, Any]]:
    events: list[dict[str, Any]] = []
    publish = session_stream.publish

    def observe(session_id: str, event: dict[str, Any]) -> int:
        if session_id == lab.session_id and event["type"] == "session.workspace":
            events.append(event)
        return publish(session_id, event)

    monkeypatch.setattr(session_stream, "publish", observe)
    return events


@pytest.mark.parametrize("confirm", [True, False])
async def test_switch_settles_the_reservation_seen_during_reconnect(
    lab: _Lab, workspace_events: list[dict[str, Any]], confirm: bool
) -> None:
    reservations = []

    async def start(_runner_id: str) -> None:
        snapshot = (await lab.client.get(lab.path, headers=_OWNER)).json()
        assert snapshot["workspace_switching"] and not workspace_events
        reservations.append(snapshot["workspace_revision"])
        if confirm:
            assert (await lab.runner_records()).status_code == 200

    lab.machine.startup = start
    result = await lab.switch()
    assert result.status_code == (200 if confirm else 409)
    assert workspace_events == [
        {
            "type": "session.workspace",
            "conversation_id": lab.session_id,
            "operation_id": reservations[0],
            "phase": "completed" if confirm else "failed",
            "switching": False,
        }
    ]
    assert not lab.chat().workspace_transition


async def test_unconfirmed_stop_keeps_the_chat_closed_until_the_machine_returns(
    lab: _Lab,
    workspace_events: list[dict[str, Any]],
) -> None:
    async def lose_machine(_runner_id: str) -> None:
        lab.machine.silent = True
        raise ConnectionError("tunnel closed")

    lab.machine.startup = lose_machine
    failed = await lab.switch()
    assert failed.status_code == 503 and "paused" in failed.text
    assert lab.chat().workspace_transition["blocked"]

    # The machine still cannot answer, so the original harness must not start beside the new one.
    await lab.recover()
    assert lab.chat().workspace_transition["blocked"]
    conn, lab.machine.conn = lab.machine.conn, None
    assert (await lab.switch()).status_code == 409
    assert not workspace_events
    operation = lab.chat().workspace_transition["id"]
    lab.machine.conn, lab.machine.silent = conn, False
    await lab.recover()
    _assert_original(lab)
    assert [(event["operation_id"], event["switching"]) for event in workspace_events] == [
        (operation, False)
    ]
