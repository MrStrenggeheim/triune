# Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
"""Bound runner to Vault execution through the actual owner and agent API routes."""

import asyncio
import base64
import json
import os
from types import SimpleNamespace
from unittest.mock import AsyncMock
from uuid import uuid4

import httpx
import pytest
import pytest_asyncio

from omnigent.runner.identity import RUNNER_TUNNEL_TOKEN_HEADER, token_bound_runner_id
from omnigent.runner.tool_dispatch import build_native_relay_tool_schemas, execute_tool
from omnigent.runtime.agent_cache import AgentCache
from omnigent.runtime.prompt import native_connector_instructions
from omnigent.server import vault_commands
from omnigent.server.app import create_app
from omnigent.server.auth import LEVEL_OWNER, UnifiedAuthProvider
from omnigent.server.mcp_registry import McpRegistry, McpRegistryConfig
from omnigent.server.routes import vault_commands as routes
from omnigent.server.vault_command_scope import SCHEDULE_SCOPE_LABEL, schedule_scope
from omnigent.spec.types import AgentSpec, ToolGroupsConfig
from omnigent.stores.agent_store.sqlalchemy_store import SqlAlchemyAgentStore
from omnigent.stores.artifact_store.local import LocalArtifactStore
from omnigent.stores.conversation_store import SCHEDULED_TASK_ORIGIN_LABEL_KEY
from omnigent.stores.conversation_store.sqlalchemy_store import SqlAlchemyConversationStore
from omnigent.stores.credential_store.sqlalchemy_store import CredentialStore
from omnigent.stores.file_store.sqlalchemy_store import SqlAlchemyFileStore
from omnigent.stores.permission_store.sqlalchemy_store import SqlAlchemyPermissionStore
from omnigent.stores.preference_store.sqlalchemy_store import SqlAlchemyPreferenceStore
from omnigent.stores.scheduled_task_store.sqlalchemy_store import SqlAlchemyScheduledTaskStore
from omnigent.tools.manager import ToolManager
from omnigent.vault import VaultEnvelope, VaultWrite
from tests.server.test_credential_store import _FakeCipher

pytestmark = pytest.mark.asyncio
PATH = "/v1/vault/commands"
ORIGIN = "https://vault.example.test"
OWNER = {"Origin": ORIGIN, "Sec-Fetch-Site": "same-origin", "X-Forwarded-Email": "alice"}
RUNNER = {RUNNER_TUNNEL_TOKEN_HEADER: "synthetic-binding", "X-Forwarded-Email": "alice"}
VALUE = "synthetic-token-for-command-tests"


@pytest_asyncio.fixture
async def env(db_uri, tmp_path, monkeypatch):
    monkeypatch.setenv("PREVIEW_ORIGIN", ORIGIN)
    monkeypatch.setenv("OMNIGENT_WS_ALLOWED_ORIGINS", ORIGIN)
    monkeypatch.setenv("OMNIGENT_LOCAL_SINGLE_USER", "0")
    monkeypatch.setattr(vault_commands, "available", lambda: True)
    monkeypatch.setattr(routes, "APPROVAL_WAIT_SECONDS", 0)
    run = AsyncMock(return_value=vault_commands.CommandResult(status=204))
    monkeypatch.setattr(vault_commands, "execute", run)
    credentials = CredentialStore(db_uri, _FakeCipher())
    vault = SqlAlchemyPreferenceStore(db_uri, authority_id="test")
    chats = SqlAlchemyConversationStore(db_uri)
    tasks = SqlAlchemyScheduledTaskStore(db_uri)
    grants = SqlAlchemyPermissionStore(db_uri)
    grants.ensure_user("alice", is_admin=False)
    artifacts = LocalArtifactStore(str(tmp_path / "artifacts"))
    app = create_app(
        SqlAlchemyAgentStore(db_uri),
        SqlAlchemyFileStore(db_uri),
        chats,
        artifacts,
        AgentCache(artifact_store=artifacts, cache_dir=tmp_path / "cache"),
        permission_store=grants,
        scheduled_task_store=tasks,
        auth_provider=UnifiedAuthProvider(source="header"),
        vault_store=vault,
        mcp_registry=McpRegistry(McpRegistryConfig(services=[]), credentials),
    )
    initial = vault.read_vault(user_id="alice")
    write = VaultWrite(
        scope=initial.scope,
        binding=initial.binding,
        expected_revision=0,
        envelope=VaultEnvelope(
            version=1,
            salt=base64.b64encode(os.urandom(16)).decode(),
            iv=base64.b64encode(os.urandom(12)).decode(),
            ciphertext=base64.b64encode(os.urandom(64)).decode(),
        ),
    )
    revision = vault.write_vault(write, user_id="alice")
    agent_id = uuid4().hex

    def session(**kwargs):
        chat = chats.create_conversation(
            agent_id=agent_id,
            title="synthetic",
            runner_id=token_bound_runner_id("synthetic-binding"),
            **kwargs,
        )
        grants.grant("alice", chat.id, LEVEL_OWNER)
        return chat

    chat = session()
    proof = {"binding": initial.binding, "revision": revision}
    body = {
        **proof,
        "item_id": str(uuid4()),
        "title": "Check status",
        "mode": "ask",
        "target_id": None,
        "operation": {"kind": "https_get", "target": "https://service.example.test/status"},
        "secret": VALUE,
    }
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url=ORIGIN) as http:

        async def catalog():
            response = await http.get(PATH, headers=OWNER)
            assert response.status_code == 200, response.text
            assert VALUE not in response.text
            return response.json()

        async def create(**scope):
            result = await http.post(PATH, json=body | scope, headers=OWNER)
            assert result.status_code == 200, result.text
            return (await catalog())["commands"][0]

        yield SimpleNamespace(
            http=http,
            run=run,
            chats=chats,
            tasks=tasks,
            grants=grants,
            session=session,
            chat=chat,
            proof=proof,
            body=body,
            catalog=catalog,
            create=create,
            endpoint=f"/v1/sessions/{chat.id}/vault-commands",
            write=write,
        )


async def test_bound_native_and_standard_runner_discovery_and_use(env, caplog):
    spec = AgentSpec(spec_version=1, name="codex-native-ui")
    names = {"sys_vault_run", "sys_vault_commands"}
    assert names.issubset(ToolManager(spec).get_tool_names())
    for harness in ("codex-native", "claude-native"):
        relay = build_native_relay_tool_schemas(spec, effective_harness=harness)
        assert names.issubset({entry["name"] for entry in relay})
    disabled = AgentSpec(spec_version=1, tool_groups=ToolGroupsConfig(vault_commands=False))
    assert not names.intersection(ToolManager(disabled).get_tool_names())
    assert native_connector_instructions(disabled) is None
    assert "sys_vault_commands" in native_connector_instructions(spec)
    command = await env.create(mode="session", target_id=env.chat.id)
    env.http.headers.update(RUNNER)

    async def dispatch(name, payload):
        output = await execute_tool(
            tool_name=name,
            arguments=json.dumps(payload),
            conversation_id=env.chat.id,
            agent_spec=spec,
            server_client=env.http,
        )
        assert VALUE not in output and "service.example" not in output
        return json.loads(output)

    assert (await dispatch("sys_vault_commands", {}))["commands"][0]["id"] == command["id"]
    args = {"command_id": command["id"]}
    assert "error" in await dispatch("sys_vault_run", args | {"url": "https://other.example.test"})
    assert await dispatch("sys_vault_run", args) == {"status": 204}
    assert env.run.await_args.args[1] == VALUE
    env.run.side_effect = RuntimeError(VALUE)
    assert "error" in await dispatch("sys_vault_run", args)
    env.http.headers.clear()
    history = (await env.catalog())["commands"][0]["usage"]
    assert [event["succeeded"] for event in history] == [False, True]
    assert all(event["session_id"] == env.chat.id for event in history)
    assert VALUE not in caplog.text


async def test_inline_approval_then_revocation(env, monkeypatch):
    monkeypatch.setattr(routes, "APPROVAL_WAIT_SECONDS", 4)
    command = await env.create()
    body = {"command_id": command["id"]}
    pending = asyncio.create_task(env.http.post(env.endpoint, json=body, headers=RUNNER))
    async with asyncio.timeout(3):
        while not (requests := (await env.catalog())["requests"]):
            await asyncio.sleep(0.05)
    assert env.run.await_count == 0
    result = await env.http.post(
        f"{PATH}/requests/{requests[0]['id']}", headers=OWNER, json=env.proof | {"approved": True}
    )
    assert result.status_code == 200
    assert (await pending).json() == {"status": 204}
    assert env.run.await_count == 1
    revoke = await env.http.request(
        "DELETE",
        f"{PATH}/{command['id']}",
        headers=OWNER,
        json=env.proof | {"version": command["version"]},
    )
    assert revoke.status_code == 200
    assert (await env.http.post(env.endpoint, json=body, headers=RUNNER)).status_code == 403
    assert env.run.await_count == 1


async def test_owner_only_approval_and_single_use_claim(env):
    command = await env.create()
    body = {"command_id": command["id"]}
    assert (await env.http.get(PATH, headers=RUNNER)).status_code == 403
    assert (await env.http.get(env.endpoint, headers=OWNER)).status_code == 403
    assert (await env.http.post(PATH, headers=RUNNER | OWNER, json=env.body)).status_code == 403
    assert (
        await env.http.get(env.endpoint, headers=RUNNER | {"X-Forwarded-Email": "bob"})
    ).status_code == 403
    assert (
        await env.http.post(env.endpoint, headers=RUNNER, json=body | {"session_id": "other"})
    ).status_code == 422
    pending = (await env.http.post(env.endpoint, json=body, headers=RUNNER)).json()
    assert pending["requires_approval"] and not env.run.await_count
    decision = f"{PATH}/requests/{pending['request_id']}"
    confirm = env.proof | {"approved": True}
    assert (await env.http.post(decision, json=confirm, headers=RUNNER)).status_code == 403
    assert (await env.http.post(decision, json=confirm, headers=OWNER)).status_code == 200
    assert (await env.http.post(decision, json=confirm, headers=OWNER)).status_code == 409
    retry = body | {"request_id": pending["request_id"]}
    results = await asyncio.gather(
        *(env.http.post(env.endpoint, json=retry, headers=RUNNER) for _ in range(2))
    )
    assert sorted(result.status_code for result in results) == [200, 403]
    assert env.run.await_count == 1 and not (await env.catalog())["requests"]


async def test_revocation_on_scope_and_item_change(env):
    command = await env.create(mode="session", target_id=env.chat.id)
    other = env.session()
    new_path = f"/v1/sessions/{other.id}/vault-commands"
    body = {"command_id": command["id"]}
    assert (await env.http.post(new_path, headers=RUNNER, json=body)).status_code == 403
    path = f"{PATH}/{command['id']}"
    update = env.proof | {"mode": "session", "target_id": other.id, "version": command["version"]}
    assert (await env.http.put(path, headers=OWNER, json=update)).status_code == 200
    assert (await env.http.put(path, headers=OWNER, json=update)).status_code == 409
    assert (await env.http.post(env.endpoint, headers=RUNNER, json=body)).status_code == 403
    assert (await env.http.post(new_path, headers=RUNNER, json=body)).status_code == 200
    assert (await env.catalog())["commands"][0]["usage"][0]["session_id"] == other.id
    invalidation = env.write.model_dump() | {
        "expected_revision": 1,
        "invalidate_items": [command["item_id"]],
    }
    assert (await env.http.put("/v1/vault", json=invalidation, headers=OWNER)).status_code == 200
    assert (await env.http.post(new_path, headers=RUNNER, json=body)).status_code == 403
    assert (await env.catalog())["commands"] == []
    assert (await env.http.post(PATH, json=env.body, headers=OWNER)).status_code == 409


async def test_schedule_matching_active_run_only(env):
    task = env.tasks.create(
        uuid4().hex, "Daily", "Review", "FREQ=DAILY", "alice", env.chat.agent_id, "UTC"
    )
    cmd = await env.create(mode="schedule", target_id=task.id)
    labels = {SCHEDULED_TASK_ORIGIN_LABEL_KEY: task.id, SCHEDULE_SCOPE_LABEL: schedule_scope(task)}
    chat = env.session(labels=labels)
    path = f"/v1/sessions/{chat.id}/vault-commands"
    body = {"command_id": cmd["id"]}
    assert (await env.http.post(path, headers=RUNNER, json=body)).status_code == 403
    env.tasks.create_run(uuid4().hex, task.id, "running", task.created_at, conversation_id=chat.id)
    env.tasks.update(task.id, name="Renamed")
    assert (await env.http.post(path, headers=RUNNER, json=body)).status_code == 200
    env.tasks.update(task.id, prompt="Changed")
    assert (await env.http.post(path, headers=RUNNER, json=body)).status_code == 403
    assert env.run.await_count == 1
