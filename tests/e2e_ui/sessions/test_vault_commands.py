# Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
"""Approve a saved Login once in a private chat while Settings stays locked."""

import asyncio
import base64
import json
import os
from pathlib import Path

import httpx
import pytest
import uvicorn
from playwright.async_api import async_playwright, expect

from omnigent.runner.identity import RUNNER_TUNNEL_TOKEN_HEADER, token_bound_runner_id
from omnigent.runner.tool_dispatch import execute_tool
from omnigent.runtime import get_agent_cache, get_agent_store, get_conversation_store
from omnigent.server import vault_commands
from omnigent.server.app import create_app
from omnigent.server.auth import UnifiedAuthProvider
from omnigent.server.mcp_registry import McpRegistry, McpRegistryConfig
from omnigent.spec.types import AgentSpec
from omnigent.stores.artifact_store.local import LocalArtifactStore
from omnigent.stores.credential_store.local_cipher import LOCAL_KEY_FILE
from omnigent.stores.credential_store.secret_cipher import build_secret_cipher
from omnigent.stores.credential_store.sqlalchemy_store import CredentialStore
from omnigent.stores.file_store.sqlalchemy_store import SqlAlchemyFileStore
from omnigent.stores.permission_store.sqlalchemy_store import SqlAlchemyPermissionStore
from omnigent.stores.preference_store.sqlalchemy_store import SqlAlchemyPreferenceStore
from tests._helpers.live_server import reserve_port
from tests.server.conftest import mock_llm as mock_llm
from tests.server.conftest import runtime_init as runtime_init
from tests.server.helpers import create_test_session


@pytest.mark.asyncio
@pytest.mark.parametrize(("width", "theme"), [(1280, "light"), (390, "dark")])
async def test_locked_vault_chat_approval(
    built_spa, runtime_init, db_uri, tmp_path, monkeypatch, width, theme
):
    key = tmp_path / "test.key"
    key.write_bytes(os.urandom(32))
    key.chmod(0o600)
    monkeypatch.setenv("OMNIGENT_CREDENTIAL_CIPHER", "local")
    monkeypatch.setenv(LOCAL_KEY_FILE, str(key))
    monkeypatch.setenv("OMNIGENT_LOCAL_SINGLE_USER", "1")
    monkeypatch.setattr(vault_commands, "available", lambda: True)
    owner_key = tmp_path / "owner.key"
    owner_token = os.urandom(32).hex()
    owner_key.write_text(owner_token)
    owner_key.chmod(0o600)
    monkeypatch.setenv("TRIUNE_VAULT_OWNER_FILE", str(owner_key))
    login = "reader@example.test"
    secret = "synthetic-login-password"
    password = "synthetic password for this test"
    encoded = base64.b64encode(f"{login}:{secret}".encode()).decode()
    target = "https://library.example.test/health"
    operations = []

    async def execute(operation, token, *, username=None):
        operations.append(operation)
        assert operation.kind == "http" and operation.method == "GET"
        assert operation.target == target and operation.auth == "basic"
        assert operation.fields == ["authenticated"]
        assert token == secret and username == login
        return vault_commands.CommandResult(status=200, fields={"authenticated": True})

    monkeypatch.setattr(vault_commands, "execute", execute)
    store = CredentialStore(db_uri, build_secret_cipher())
    vault = SqlAlchemyPreferenceStore(db_uri, authority_id="local")
    conversations = get_conversation_store()
    binding = "test-runner-for-vault"
    permissions = SqlAlchemyPermissionStore(db_uri)
    app = create_app(
        auth_provider=UnifiedAuthProvider(source="header", local_single_user=True),
        permission_store=permissions,
        agent_store=get_agent_store(),
        agent_cache=get_agent_cache(),
        conversation_store=conversations,
        artifact_store=LocalArtifactStore(str(tmp_path / "artifacts")),
        file_store=SqlAlchemyFileStore(db_uri),
        vault_store=vault,
        mcp_registry=McpRegistry(McpRegistryConfig(services=[]), store),
    )
    with reserve_port() as sock:
        base = f"http://127.0.0.1:{sock.getsockname()[1]}"
        monkeypatch.setenv("PREVIEW_ORIGIN", base)
        server = uvicorn.Server(uvicorn.Config(app, log_level="warning", lifespan="off"))
        serving = asyncio.create_task(server.serve(sockets=[sock]))
        try:
            async with (
                async_playwright() as pw,
                httpx.AsyncClient(
                    base_url=base, headers={RUNNER_TUNNEL_TOKEN_HEADER: binding}
                ) as client,
            ):
                async with httpx.AsyncClient(base_url=base) as owner:
                    session = await create_test_session(
                        owner, name="codex-native-ui", title="Project review"
                    )
                chat = conversations.replace_runner_id(
                    session["id"], token_bound_runner_id(binding)
                )
                browser = await pw.chromium.launch()
                page = await browser.new_page(
                    viewport={"width": width, "height": 920},
                    color_scheme=theme,
                    has_touch=width == 390,
                    reduced_motion="reduce",
                )
                page.set_default_timeout(6500)

                path = f"/v1/sessions/{chat.id}/vault-requests"

                async def owner_ingress(route):
                    headers = await route.request.all_headers()
                    if route.request.frame.url.startswith(base + "/"):
                        headers["X-Triune-Vault-Owner"] = owner_token
                    await route.continue_(headers=headers)

                for endpoint in (base + "/v1/vault", base + path):
                    await page.route(endpoint, owner_ingress)
                    await page.route(endpoint + "/**", owner_ingress)

                proposals: asyncio.Queue[httpx.Response] = asyncio.Queue()

                async def check_runner_response(response):
                    await response.aread()
                    for value in (login, secret, encoded, password, owner_token):
                        assert value not in response.text
                    if "operation" in json.loads(response.request.content):
                        await proposals.put(response)

                client.event_hooks["response"].append(check_runner_response)

                async def capture(label):
                    if dest := os.getenv("E2E_SCREENSHOT_DIR"):
                        await page.screenshot(
                            path=Path(dest) / f"vault-chat-{label}-{width}.png",
                            animations="disabled",
                        )

                def button(label):
                    return page.get_by_role("button", name=label, exact=True)

                def field(label):
                    return page.get_by_label(label, exact=True).and_(page.locator("input"))

                async def review(turn, approved):
                    pending = await asyncio.wait_for(proposals.get(), timeout=10)
                    assert pending.status_code == 200 and pending.json()["requires_approval"]
                    request_id = pending.json()["request_id"]
                    card = page.get_by_role("group", name="Vault request", exact=True)
                    await expect(card).to_be_visible(timeout=10000)
                    if approved:
                        # The pending decision must also survive a fresh chat document.
                        await page.reload()
                        await expect(card).to_be_visible(timeout=10000)
                    # The disposable runner has no workspace to restore.
                    hide = button("Hide notification").first
                    if await hide.is_visible():
                        await hide.click()
                    for text in ("Library", login, "GET", target, "authenticated"):
                        await expect(card).to_contain_text(text)
                    await expect(field("Vault password")).to_have_count(0)
                    await expect(card).not_to_contain_text(secret)
                    await expect(card).not_to_contain_text(password)
                    assert not operations
                    await capture(turn)
                    decision_url = base + path + "/" + request_id
                    async with page.expect_response(decision_url) as decision:
                        await button("Allow once" if approved else "Deny").click()
                    response = await decision.value
                    assert response.ok
                    body = response.request.post_data_json
                    if approved:
                        assert body["item_id"] and set(body) == {"approved", "item_id"}
                        assert body["approved"] is True
                    else:
                        assert body == {"approved": False}
                    await expect(card).to_have_count(0)
                    # Retry the same decision while the original request is claimed or consumed.
                    status = await page.evaluate(
                        """async ([url, body]) => (await fetch(url, {
                          method: "POST",
                          headers: {"Content-Type": "application/json"},
                          body: JSON.stringify(body)
                        })).status""",
                        [decision_url, body],
                    )
                    assert status == 409
                    return request_id

                try:
                    await page.goto(base + "/settings/vault")
                    await expect(button("Create vault")).to_be_visible()
                    await field("Vault password").fill(password)
                    await field("Confirm vault password").fill(password)
                    await button("Create vault").click()
                    await button("Add").click()
                    await button("Login").click()
                    await field("Name").fill("Library")
                    await field("Username or email").fill(login)
                    await field("Website (optional)").fill(target)
                    await field("Password").fill(secret)
                    await button("Save item").click()
                    dialog = page.get_by_role("dialog")
                    await expect(dialog).to_have_count(0)
                    await page.get_by_text("Library", exact=True).click()
                    await expect(dialog).to_contain_text(login)
                    await expect(button("Use with commands")).to_have_count(0)
                    await capture("saved")

                    # Discard all in-memory unlock state before the agent asks.
                    await page.reload()
                    await expect(button("Unlock")).to_be_visible()
                    await expect(field("Vault password")).to_be_empty()
                    await expect(page.get_by_text("Library", exact=True)).to_have_count(0)
                    # The runner has no transcript yet. The chat must find its pending request.
                    await page.goto(base + f"/c/{chat.id}")
                    operation = {
                        "kind": "http",
                        "method": "GET",
                        "target": target,
                        "auth": "basic",
                        "fields": ["authenticated"],
                    }
                    arguments = json.dumps({"operation": operation})
                    for turn, approved in (("deny", False), ("approve", True)):
                        async with asyncio.TaskGroup() as tasks:
                            call = tasks.create_task(
                                execute_tool(
                                    tool_name="sys_vault_request",
                                    arguments=arguments,
                                    conversation_id=chat.id,
                                    agent_spec=AgentSpec(spec_version=1, name="codex-native-ui"),
                                    server_client=client,
                                )
                            )
                            request_id = await review(turn, approved)
                            output = await asyncio.wait_for(call, timeout=10)
                        result = json.loads(output)
                        if approved:
                            assert result == {"status": 200, "fields": {"authenticated": True}}
                        else:
                            assert "denied" in result["error"].lower()
                        replay = await client.post(path, json={"request_id": request_id})
                        assert replay.status_code == 409
                        assert len(operations) == (1 if approved else 0)

                    await page.goto(base + "/settings/vault")
                    await expect(button("Unlock")).to_be_visible()
                finally:
                    await browser.close()
        finally:
            server.should_exit = True
            await serving
