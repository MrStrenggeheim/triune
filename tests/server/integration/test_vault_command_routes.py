# Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
"""Bound runner to Vault execution through the actual owner and agent API routes."""

import asyncio
import base64
import os
from types import SimpleNamespace
from unittest.mock import AsyncMock
from uuid import uuid4

import httpx
import pytest
import pytest_asyncio

from omnigent.runner.identity import RUNNER_TUNNEL_TOKEN_HEADER, token_bound_runner_id
from omnigent.runtime.agent_cache import AgentCache
from omnigent.server import vault_commands
from omnigent.server.app import create_app
from omnigent.server.auth import LEVEL_OWNER, UnifiedAuthProvider
from omnigent.server.mcp_registry import McpRegistry, McpRegistryConfig
from omnigent.server.routes import vault_commands as routes
from omnigent.stores.agent_store.sqlalchemy_store import SqlAlchemyAgentStore
from omnigent.stores.artifact_store.local import LocalArtifactStore
from omnigent.stores.conversation_store.sqlalchemy_store import SqlAlchemyConversationStore
from omnigent.stores.credential_store.sqlalchemy_store import CredentialStore
from omnigent.stores.file_store.sqlalchemy_store import SqlAlchemyFileStore
from omnigent.stores.permission_store.sqlalchemy_store import SqlAlchemyPermissionStore
from omnigent.stores.preference_store.sqlalchemy_store import SqlAlchemyPreferenceStore
from omnigent.vault import VaultCopy, VaultEnvelope, VaultWrite
from tests.server.test_credential_store import _FakeCipher
from tests.server.test_vault_commands import _TOKEN, _URL

pytestmark = pytest.mark.asyncio
ORIGIN = "https://vault.example.test"
PROOF = "a1" * 32
OWNER = {
    "X-Triune-Vault-Owner": PROOF,
    "Origin": ORIGIN,
    "Sec-Fetch-Site": "same-origin",
    "X-Forwarded-Email": "alice",
}
RUNNER = {RUNNER_TUNNEL_TOKEN_HEADER: "synthetic-binding", "X-Forwarded-Email": "alice"}
OPERATION = {"kind": "https_get", "target": _URL}


@pytest_asyncio.fixture
async def env(db_uri, tmp_path, monkeypatch, request):
    local = getattr(request, "param", None) == "local"
    user = "local" if local else "alice"
    if local:
        monkeypatch.delitem(OWNER, "X-Forwarded-Email")
        monkeypatch.delitem(RUNNER, "X-Forwarded-Email")
    key = tmp_path / "owner.key"
    key.write_text(PROOF + "\n")
    monkeypatch.setenv("TRIUNE_VAULT_OWNER_FILE", str(key))
    monkeypatch.setenv("PREVIEW_ORIGIN", ORIGIN)
    monkeypatch.setenv("OMNIGENT_WS_ALLOWED_ORIGINS", ORIGIN)
    monkeypatch.setenv("OMNIGENT_LOCAL_SINGLE_USER", "1" if local else "0")
    monkeypatch.setattr(vault_commands, "available", lambda: True)
    run = AsyncMock(return_value=vault_commands.CommandResult(status=204))
    monkeypatch.setattr(vault_commands, "execute", run)
    credentials = CredentialStore(db_uri, _FakeCipher())
    vault = SqlAlchemyPreferenceStore(db_uri, authority_id="test")
    chats = SqlAlchemyConversationStore(db_uri)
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

    def item(name, kind="apiKey", origin="https://docs.example.test"):
        return VaultCopy(
            id=str(uuid4()),
            name=name,
            kind=kind,
            username="fixture" if kind == "login" else "",
            secret=_TOKEN,
            origin=origin,
        )

    api = item("Docs key")
    login = item("Docs login", kind="login")
    other = item("Other key", origin="https://docs.example.test.other.test")
    write = write.model_copy(update={"copies": [api, login, other]})
    revision = vault.write_vault(write, user_id=user, credentials=credentials)

    def session():
        chat = chats.create_conversation(
            agent_id=uuid4().hex,
            title="synthetic",
            runner_id=token_bound_runner_id("synthetic-binding"),
        )
        grants.grant(user, chat.id, LEVEL_OWNER)
        return chat

    chat = session()
    endpoint = f"/v1/sessions/{chat.id}/vault-requests"
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url=ORIGIN) as http:

        async def pending():
            response = await http.get(endpoint, headers=OWNER)
            assert response.status_code == 200, response.text
            assert _TOKEN not in response.text
            assert response.headers["cache-control"] == "private, no-store"
            return response.json()["requests"]

        async def propose(operation=OPERATION):
            response = await http.post(
                endpoint, headers=RUNNER, json={"operation": operation, "item_hint": "Docs"}
            )
            assert response.status_code == 200, response.text
            assert set(response.json()) == {"request_id", "expires_at", "requires_approval"}
            assert response.json()["requires_approval"] is True
            return response.json()["request_id"]

        async def poll(key):
            return await http.post(endpoint, headers=RUNNER, json={"request_id": key})

        async def decide(key, body=None, headers=OWNER):
            if body is None:
                body = {"approved": True, "item_id": api.id}
            return await http.post(f"{endpoint}/{key}", headers=headers, json=body)

        def revoke():
            changed = write.model_copy(update={"copies": [], "expected_revision": revision})
            vault.write_vault(changed, user_id=user, credentials=credentials)

        yield SimpleNamespace(
            app=app,
            http=http,
            run=run,
            chats=chats,
            grants=grants,
            session=session,
            chat=chat,
            endpoint=endpoint,
            pending=pending,
            propose=propose,
            poll=poll,
            decide=decide,
            revoke=revoke,
            api=api,
            login=login,
            other=other,
        )


@pytest.mark.parametrize("env", ["local", "header"], indirect=True)
async def test_review_and_result_are_one_shot(env):
    key = await env.propose()
    assert (await env.decide(key)).status_code == 409
    (review,) = await env.pending()
    assert review["id"] == key
    assert review["item_hint"] == "Docs"
    assert review["url"] == _URL
    assert review["items"] == [
        {"id": env.api.id, "name": env.api.name, "kind": "apiKey", "username": ""}
    ]
    assert (await env.poll(key)).json()["requires_approval"]
    env.run.assert_not_awaited()
    replies = await asyncio.gather(env.decide(key), env.decide(key))
    assert sorted(reply.status_code for reply in replies) == [200, 409]
    assert await env.pending() == []
    replies = await asyncio.gather(env.poll(key), env.poll(key))
    assert sorted(reply.status_code for reply in replies) == [200, 409]
    assert next(reply for reply in replies if reply.is_success).json() == {"status": 204}
    assert (await env.decide(key)).status_code == 409
    env.run.assert_awaited_once()


async def test_browser_proof_and_runner_binding(env, monkeypatch):
    key = await env.propose()
    await env.pending()
    for headers in [
        RUNNER,
        OWNER | RUNNER,
        OWNER | {"Origin": "https://other.example.test"},
        OWNER | {"Sec-Fetch-Site": "cross-site"},
        OWNER | {"X-Forwarded-Email": "bob"},
        OWNER | {"X-Triune-Vault-Owner": "bad"},
        {k: v for k, v in OWNER.items() if k != "X-Triune-Vault-Owner"},
    ]:
        assert (await env.http.get(env.endpoint, headers=headers)).status_code == 403
        assert (await env.decide(key, headers=headers)).status_code == 403
    for headers in [OWNER, RUNNER | {RUNNER_TUNNEL_TOKEN_HEADER: "different"}]:
        for payload in [{"operation": OPERATION}, {"request_id": key}]:
            response = await env.http.post(env.endpoint, headers=headers, json=payload)
            assert response.status_code == 403
    monkeypatch.setenv("TRIUNE_VAULT_OWNER_FILE", "/nonexistent/vault-key")
    assert (await env.decide(key)).status_code == 403
    env.run.assert_not_awaited()


async def test_owner_denial_closes_request(env):
    key = await env.propose()
    await env.pending()
    assert (await env.decide(key, {"approved": False})).is_success
    assert (await env.decide(key)).status_code == 409
    assert "error" in (await env.poll(key)).json()
    assert (await env.poll(key)).status_code == 409
    env.run.assert_not_awaited()


async def test_exact_item_operation_and_session(env):
    key = await env.propose()
    await env.pending()
    other = f"/v1/sessions/{env.session().id}/vault-requests"
    approval = {"approved": True, "item_id": env.api.id}
    assert (await env.decide(key, approval | {"approved": 1})).status_code == 422
    assert (await env.http.post(f"{other}/{key}", headers=OWNER, json=approval)).status_code == 409
    for item in [env.other, env.login]:
        assert (await env.decide(key, approval | {"item_id": item.id})).status_code == 409
    for extra in [{"operation": OPERATION}, {"secret": _TOKEN}, {"session_id": env.chat.id}]:
        reply = await env.decide(key, approval | extra)
        assert reply.status_code == 422 and _TOKEN not in reply.text
    for payload in [
        {"request_id": key, "operation": OPERATION},
        {"operation": OPERATION | {"target": "https://127.0.0.1/"}},
        {"operation": OPERATION | {"fields": ["password"]}},
        {"operation": {"kind": "cli", "target": "test", "definition": "a" * 64}},
        {"command_id": key},
    ]:
        assert (await env.http.post(env.endpoint, headers=RUNNER, json=payload)).status_code == 422
    env.run.assert_not_awaited()


@pytest.mark.parametrize("change", ["expired", "shared", "rebound", "revoked"])
async def test_invalidated_requests_cannot_execute(env, monkeypatch, change):
    key = await env.propose()
    await env.pending()
    if change == "expired":
        monkeypatch.setattr(routes, "time", SimpleNamespace(time=lambda: 10**12))
    elif change == "shared":
        env.grants.ensure_user("bob", is_admin=False)
        env.grants.grant("bob", env.chat.id, LEVEL_OWNER)
    elif change == "rebound":
        env.chats.replace_runner_id(env.chat.id, token_bound_runner_id("new-runner"))
    else:
        env.revoke()
    assert (await env.decide(key)).status_code in {403, 409}
    env.run.assert_not_awaited()


async def test_preserving_a_key_requires_fresh_review_after_save(env):
    key = await env.propose()
    await env.pending()
    snapshot = await env.http.get("/v1/vault", headers=OWNER)
    assert snapshot.headers["X-Triune-Vault-Sync"] == "ready"
    update = snapshot.json()
    update["expected_revision"] = update.pop("revision")
    update["copies"] = [{"id": env.api.id, "preserve": True}]
    saved = await env.http.put("/v1/vault", headers=OWNER, json=update)
    assert saved.status_code == 200
    assert (await env.decide(key)).status_code == 409
    env.run.assert_not_awaited()
    fresh = await env.propose()
    (review,) = await env.pending()
    assert review["id"] == fresh and review["items"][0]["id"] == env.api.id
    assert (await env.decide(fresh)).is_success
    assert (await env.poll(fresh)).json() == {"status": 204}
    env.run.assert_awaited_once()


async def test_revocation_during_approval(env, monkeypatch):
    key = await env.propose()
    await env.pending()
    get_item = routes.vault_items.get_item

    def revoke_after_read(*args):
        item = get_item(*args)
        env.revoke()
        return item

    monkeypatch.setattr(routes.vault_items, "get_item", revoke_after_read)
    assert (await env.decide(key)).status_code == 409
    assert "error" in (await env.poll(key)).json()
    env.run.assert_not_awaited()


async def test_old_endpoints_removed(env):
    for url, headers in [
        ("/v1/vault/commands", OWNER),
        (f"/v1/sessions/{env.chat.id}/vault-commands", RUNNER),
    ]:
        assert (await env.http.get(url, headers=headers)).status_code in {404, 405}
        assert (await env.http.post(url, headers=headers, json={})).status_code in {404, 405}


async def test_sensitive_results_and_failures_are_redacted(env, caplog):
    env.run.return_value = vault_commands.CommandResult(status=200, fields={"name": _TOKEN})
    for failure in [None, RuntimeError(_TOKEN)]:
        env.run.side_effect = failure
        key = await env.propose(OPERATION | {"fields": ["name"]})
        await env.pending()
        decision = await env.decide(key)
        result = await env.poll(key)
        assert "error" in result.json()
        assert _TOKEN not in decision.text + result.text + caplog.text
        assert (await env.decide(key)).status_code == 409
