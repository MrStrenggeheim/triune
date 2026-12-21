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
async def env(db_uri, tmp_path, monkeypatch, request):
    local = getattr(request, "param", None) == "local"
    user = "local" if local else "alice"
    owner_headers = {"Origin": ORIGIN, "Sec-Fetch-Site": "same-origin"} if local else OWNER
    monkeypatch.setenv("PREVIEW_ORIGIN", ORIGIN)
    monkeypatch.setenv("OMNIGENT_WS_ALLOWED_ORIGINS", ORIGIN)
    monkeypatch.setenv("OMNIGENT_LOCAL_SINGLE_USER", "1" if local else "0")
    monkeypatch.setattr(vault_commands, "available", lambda: True)
    monkeypatch.setattr(routes, "APPROVAL_WAIT_SECONDS", 0)
    run = AsyncMock(return_value=vault_commands.CommandResult(status=204))
    monkeypatch.setattr(vault_commands, "execute", run)
    credentials = CredentialStore(db_uri, _FakeCipher())
    vault = SqlAlchemyPreferenceStore(db_uri, authority_id="test")
    chats = SqlAlchemyConversationStore(db_uri)
    tasks = SqlAlchemyScheduledTaskStore(db_uri)
    grants = SqlAlchemyPermissionStore(db_uri)
    grants.ensure_user(user, is_admin=False)
    artifacts = LocalArtifactStore(str(tmp_path / "artifacts"))
    app = create_app(
        SqlAlchemyAgentStore(db_uri),
        SqlAlchemyFileStore(db_uri),
        chats,
        artifacts,
        AgentCache(artifact_store=artifacts, cache_dir=tmp_path / "cache"),
        permission_store=grants,
        scheduled_task_store=tasks,
        auth_provider=UnifiedAuthProvider(source="header", local_single_user=local),
        vault_store=vault,
        mcp_registry=McpRegistry(McpRegistryConfig(services=[]), credentials),
    )
    initial = vault.read_vault(user_id=user)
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
    revision = vault.write_vault(write, user_id=user)
    agent_id = uuid4().hex

    def session(**kwargs):
        chat = chats.create_conversation(
            agent_id=agent_id,
            title="synthetic",
            runner_id=token_bound_runner_id("synthetic-binding"),
            **kwargs,
        )
        grants.grant(user, chat.id, LEVEL_OWNER)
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
            response = await http.get(PATH, headers=owner_headers)
            assert response.status_code == 200, response.text
            assert VALUE not in response.text
            return response.json()

        async def create(**scope):
            result = await http.post(PATH, json=body | scope, headers=owner_headers)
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


@pytest.fixture
def definitions(monkeypatch):
    from pathlib import Path

    from pydantic import TypeAdapter

    from omnigent.server.vault_commands import catalog

    path = Path(__file__).resolve().parents[3] / "deploy/local/vault-commands/catalog.example.json"
    entries = TypeAdapter(list[catalog.Definition]).validate_json(path.read_bytes())
    monkeypatch.setattr(catalog, "_entries", lambda: entries)

    def operation(name, **fixed):
        definition = next(item for item in entries if item.id == name)
        return {
            "kind": "cli",
            "target": name,
            "fields": definition.fields,
            "definition": definition.version,
            "arguments": fixed,
            "parameters": {
                k: p.model_dump() for k, p in definition.parameters.items() if k not in fixed
            },
        }

    return operation


@pytest.fixture
def send_owner(env, monkeypatch):
    from omnigent.server.routes._sessions.helpers import _build_new_item
    from omnigent.server.routes.sessions import routes_events

    async def dispatch(session_id, conv, body, store, runner, **opts):
        item = _build_new_item(
            body, uuid4().hex, created_by=opts.get("created_by"), adopt_stable_id=True
        )
        [saved] = store.append(session_id, [item])
        store.set_session_live_status(session_id, "running")
        return SimpleNamespace(item_id=saved.id, pending_id=None)

    monkeypatch.setattr(routes_events, "_get_runner_client", AsyncMock(return_value=object()))
    monkeypatch.setattr(routes_events, "_ensure_runner_relay_ready", AsyncMock())
    monkeypatch.setattr(routes_events, "_dispatch_session_event_to_runner", dispatch)

    async def send(text, headers=OWNER):
        stable = uuid4().hex
        response = await env.http.post(
            f"/v1/sessions/{env.chat.id}/events",
            headers=headers | {"Idempotency-Key": stable},
            json={
                "type": "message",
                "data": {
                    "role": "user",
                    "stable_id": stable,
                    "content": [{"type": "input_text", "text": text}],
                },
            },
        )
        assert response.is_success, response.text

    return send


@pytest.mark.parametrize("env", ["local"], indirect=True)
async def test_local_schedule_uses_local_permission_and_null_task_owner(env):
    task = env.tasks.create(
        uuid4().hex, "Local daily", "Review", "FREQ=DAILY", None, env.chat.agent_id, "UTC"
    )
    assert (await env.catalog())["schedules"] == [{"id": task.id, "title": task.name}]
    command = await env.create(mode="schedule", target_id=task.id)
    session = env.session(
        labels={
            SCHEDULED_TASK_ORIGIN_LABEL_KEY: task.id,
            SCHEDULE_SCOPE_LABEL: schedule_scope(task),
        }
    )
    env.tasks.create_run(
        uuid4().hex, task.id, "running", task.created_at, conversation_id=session.id
    )
    result = await env.http.post(
        f"/v1/sessions/{session.id}/vault-commands",
        headers={RUNNER_TUNNEL_TOKEN_HEADER: "synthetic-binding"},
        json={"command_id": command["id"]},
    )
    assert result.json() == {"status": 204}


@pytest.mark.parametrize("env", ["local"], indirect=True)
async def test_local_preview_receipt_resolves_named_read(env, definitions, send_owner):
    operation = definitions("github-issue")
    command = await env.create(title="Issue lookup", mode="auto", operation=operation)
    await send_owner(
        "Read issue 42 in owner/repo", {"Origin": ORIGIN, "Sec-Fetch-Site": "same-origin"}
    )
    env.run.return_value = vault_commands.CommandResult(
        status=200, fields=dict.fromkeys(operation["fields"], 1)
    )
    headers = {RUNNER_TUNNEL_TOKEN_HEADER: "synthetic-binding"}
    body = {"command_id": command["id"], "arguments": {"number": 42, "repository": "owner/repo"}}
    result = await env.http.post(env.endpoint, headers=headers, json=body)
    assert result.json().get("status") == 200, result.text
    assert env.run.await_count == 1


async def test_missing_browser_proof_fails_closed_even_with_persisted_user_text(env, send_owner):
    cmd = await env.create(
        mode="auto", title="Read repo", operation={"kind": "github_repo", "target": "owner/repo"}
    )
    await send_owner("Run Read repo", RUNNER)
    result = await env.http.post(env.endpoint, headers=RUNNER, json={"command_id": cmd["id"]})
    assert result.json()["requires_approval"] and not env.run.await_count


@pytest.mark.parametrize(
    ("name", "wording"),
    [
        ("github-issue", "Read issue 42 in owner/repo"),
        ("github-pull", "Please read pull request 42 in owner/repo."),
        ("github-issue", 'Run Look up with { "repository": "owner/repo", "number": 42 }'),
    ],
)
async def test_exact_owner_read_only_for_matching_arguments(
    env, definitions, send_owner, name, wording
):
    command = await env.create(title="Look up", mode="auto", operation=definitions(name))
    args = {"repository": "owner/repo", "number": 42}
    body = {"command_id": command["id"], "arguments": args}
    await send_owner(wording)
    mismatch = await env.http.post(
        env.endpoint, headers=RUNNER, json=body | {"arguments": args | {"number": 43}}
    )
    assert mismatch.json()["requires_approval"]
    assert env.run.await_count == 0
    env.run.return_value = vault_commands.CommandResult(
        status=200, fields=dict.fromkeys(command["operation"]["fields"], 1)
    )
    result = await env.http.post(env.endpoint, headers=RUNNER, json=body)
    assert result.json().get("status") == 200, result.text
    assert env.run.await_args.args[0].arguments == args
    assert (await env.http.post(env.endpoint, headers=RUNNER, json=body)).status_code == 409
    assert env.run.await_count == 1


async def test_deny_or_agent_text_never_authorizes_auto(env, send_owner):
    command = await env.create(
        title="Branches",
        mode="auto",
        operation={"kind": "github_branches", "target": "owner/repo"},
    )
    body = {"command_id": command["id"]}
    for text, headers in [
        ("Do not run Branches", OWNER),
        ("Run Branches only after I confirm", OWNER),
        ("Run Branches", RUNNER),
        ("List GitHub branches for other/repo", OWNER),
    ]:
        await send_owner(text, headers)
        result = await env.http.post(env.endpoint, json=body, headers=RUNNER)
        assert result.json()["requires_approval"]
    await send_owner("Run Branches")
    await env.create(
        title="Branches",
        mode="auto",
        operation={"kind": "github_branches", "target": "other/repo"},
    )
    assert (await env.http.post(env.endpoint, json=body, headers=RUNNER)).json()[
        "requires_approval"
    ]
    assert env.run.await_count == 0


async def test_exact_approval_binds_actor_inputs_and_credential(env):
    operation = {
        "kind": "http",
        "method": "POST",
        "target": "https://service.example.test/payment",
        "body": {"currency": "EUR"},
        "parameters": {"amount": {"type": "integer"}},
    }
    cmd = await env.create(mode="auto", operation=operation)
    request = {"command_id": cmd["id"], "arguments": {"amount": 42}}
    assert (
        await env.http.post(env.endpoint, headers=RUNNER, json=request | {"approved": True})
    ).status_code == 422
    request_id = (await env.http.post(env.endpoint, headers=RUNNER, json=request)).json()[
        "request_id"
    ]
    [review] = (await env.catalog())["requests"]
    assert review["id"] == request_id and review["category"] == "payment"
    assert review["operation"]["body"] == {"currency": "EUR", "amount": 42}
    assert review["arguments"] == {"amount": 42} and review["agent_id"] == env.chat.agent_id
    path = f"{PATH}/requests/{request_id}"
    approve = env.proof | {"approved": True}
    assert (
        await env.http.post(path, headers=OWNER, json=approve | {"session_id": "other"})
    ).status_code == 409
    assert (
        await env.http.post(path, headers=OWNER, json=approve | {"session_id": env.chat.id})
    ).is_success
    request["request_id"] = request_id
    assert (
        await env.http.post(
            env.endpoint, headers=RUNNER, json=request | {"arguments": {"amount": 7}}
        )
    ).status_code == 403
    assert (await env.http.post(env.endpoint, headers=RUNNER, json=request)).json() == {
        "status": 204
    }
    assert env.run.await_args.args[0].body == {"currency": "EUR", "amount": 42}
    assert (await env.http.post(env.endpoint, headers=RUNNER, json=request)).status_code == 403
    assert env.run.await_count == 1


async def test_exact_write_opt_in_requires_fixed_trusted_definition_and_positive_request(
    env, definitions, send_owner
):
    fixed = {"repository": "owner/repo", "number": 42, "label": "Reviewed"}
    scope = {"mode": "session", "target_id": env.chat.id, "allow_exact_write": True}
    for candidate in (
        definitions("github-add-issue-label"),
        {"kind": "http", "method": "DELETE", "target": "https://example.test/a"},
    ):
        rejected = await env.http.post(
            PATH, headers=OWNER, json=env.body | scope | {"operation": candidate}
        )
        assert rejected.status_code == 422
    cmd = await env.create(
        **scope, title="Mark reviewed", operation=definitions("github-add-issue-label", **fixed)
    )
    body = {"command_id": cmd["id"]}
    await send_owner("Don't run Mark reviewed")
    assert (await env.http.post(env.endpoint, headers=RUNNER, json=body)).json()[
        "requires_approval"
    ]
    await send_owner("Run Mark reviewed")
    assert (await env.http.post(env.endpoint, headers=RUNNER, json=body)).json() == {"status": 204}
    assert (await env.http.post(env.endpoint, headers=RUNNER, json=body)).status_code == 409
    assert env.run.await_count == 1


@pytest.mark.parametrize("followup", ["Continue", "Cancel this", "Read issue 9 in another/repo"])
async def test_one_time_change_honors_superseding_input(env, send_owner, followup):
    cmd = await env.create(
        mode="auto",
        operation={
            "kind": "http",
            "method": "POST",
            "target": "https://service.example.test/issues",
            "body": {"number": 4},
        },
    )
    await send_owner("Review this issue")
    request = {"command_id": cmd["id"]}
    pending = (await env.http.post(env.endpoint, headers=RUNNER, json=request)).json()
    request["request_id"] = pending["request_id"]
    response = await env.http.post(
        f"{PATH}/requests/{request['request_id']}",
        headers=OWNER,
        json=env.proof | {"approved": True},
    )
    assert response.status_code == 200
    await send_owner(followup)
    env.run.side_effect = RuntimeError(VALUE)
    result = await env.http.post(env.endpoint, headers=RUNNER, json=request)
    if followup == "Continue":
        assert result.status_code == 200 and "Outcome unknown" in result.json()["error"]
        assert VALUE not in result.text
        assert env.run.await_count == 1
        assert (await env.catalog())["commands"][0]["usage"][0][
            "reason"
        ] == "You approved this use."
    else:
        assert result.status_code == 403 and not env.run.await_count
    assert (await env.http.post(env.endpoint, headers=RUNNER, json=request)).status_code == 403


async def test_auto_get_unknown_and_explicit_command_review_scope(env, send_owner):
    cmd = await env.create(mode="auto", title="Read status")
    await send_owner("Run Read status")
    pending = (
        await env.http.post(env.endpoint, headers=RUNNER, json={"command_id": cmd["id"]})
    ).json()
    assert pending["requires_approval"] and pending["category"] == "unknown"
    await send_owner("Stop")
    assert (
        await env.http.post(
            f"{PATH}/requests/{pending['request_id']}",
            headers=OWNER,
            json=env.proof | {"approved": True},
        )
    ).status_code == 409
    assert not env.run.await_count


async def test_schedule_fixed_write_once_per_active_run(env, definitions):
    task = env.tasks.create(
        uuid4().hex, "Tag", "Mark reviewed", "FREQ=DAILY", "alice", env.chat.agent_id, "UTC"
    )
    cmd = await env.create(
        mode="schedule",
        target_id=task.id,
        allow_exact_write=True,
        operation=definitions(
            "github-add-issue-label", repository="owner/repo", number=42, label="Reviewed"
        ),
    )
    chat = env.session(
        labels={
            SCHEDULED_TASK_ORIGIN_LABEL_KEY: task.id,
            SCHEDULE_SCOPE_LABEL: schedule_scope(task),
        }
    )
    env.tasks.create_run(uuid4().hex, task.id, "running", task.created_at, conversation_id=chat.id)
    path = f"/v1/sessions/{chat.id}/vault-commands"
    responses = await asyncio.gather(
        *(env.http.post(path, headers=RUNNER, json={"command_id": cmd["id"]}) for _ in range(2))
    )
    assert sorted(result.status_code for result in responses) == [200, 409]
    assert env.run.await_count == 1
