"""Test command setup, approval, activity and revocation with a simulated executor."""

import asyncio
import os
from pathlib import Path

import httpx
import pytest
import uvicorn
from playwright.async_api import async_playwright, expect

from omnigent.runner.identity import RUNNER_TUNNEL_TOKEN_HEADER, token_bound_runner_id
from omnigent.runtime import get_agent_cache, get_agent_store, get_conversation_store
from omnigent.server import vault_commands
from omnigent.server.app import create_app
from omnigent.server.auth import LEVEL_OWNER, UnifiedAuthProvider
from omnigent.server.mcp_registry import McpRegistry, McpRegistryConfig
from omnigent.server.routes import vault_commands as command_routes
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


@pytest.mark.asyncio
@pytest.mark.parametrize(("width", "theme"), [(1280, "light"), (390, "dark")])
async def test_command_access(
    built_spa, runtime_init, db_uri, tmp_path, monkeypatch, width, theme
):
    key = tmp_path / "test.key"
    key.write_bytes(os.urandom(32))
    key.chmod(0o600)
    monkeypatch.setenv("OMNIGENT_CREDENTIAL_CIPHER", "local")
    monkeypatch.setenv(LOCAL_KEY_FILE, str(key))
    monkeypatch.setenv("OMNIGENT_LOCAL_SINGLE_USER", "1")
    monkeypatch.setattr(vault_commands, "available", lambda: True)
    monkeypatch.setattr(command_routes, "APPROVAL_WAIT_SECONDS", 0)
    secret = "synthetic-key-for-this-test"
    password = "synthetic password for this test"
    target = "https://library.example.test/health"
    operations = []

    async def execute(operation, token, username=None):
        assert operation.target == target and token == secret and username is None
        operations.append(operation.kind)
        return vault_commands.CommandResult(status=200, fields={"state": "ready"})

    monkeypatch.setattr(vault_commands, "execute", execute)
    store = CredentialStore(db_uri, build_secret_cipher())
    vault = SqlAlchemyPreferenceStore(db_uri, authority_id="local")
    conversations = get_conversation_store()
    binding = "test-runner-for-commands"
    chat = conversations.create_conversation(
        title="Project review", runner_id=token_bound_runner_id(binding)
    )
    permissions = SqlAlchemyPermissionStore(db_uri)
    permissions.grant("local", chat.id, LEVEL_OWNER)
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
                browser = await pw.chromium.launch()
                page = await browser.new_page(
                    viewport={"width": width, "height": 920},
                    color_scheme=theme,
                    reduced_motion="reduce",
                )
                page.set_default_timeout(6500)

                async def capture(label):
                    if dest := os.getenv("E2E_SCREENSHOT_DIR"):
                        await page.screenshot(
                            path=Path(dest) / f"command-{label}-{width}.png", animations="disabled"
                        )

                def button(label):
                    return page.get_by_role("button", name=label, exact=True)

                def field(label):
                    return page.get_by_label(label, exact=True).and_(page.locator("input"))

                try:
                    await page.goto(base + "/settings/vault")
                    await expect(button("Create vault")).to_be_visible()
                    await field("Vault password").fill(password)
                    await field("Confirm vault password").fill(password)
                    await button("Create vault").click()
                    await button("Add").click()
                    await button("API key").click()
                    await field("Name").fill("Library")
                    await field("API key").fill(secret)
                    await field("Service URL (optional)").fill(target)
                    await button("Save item").click()
                    await page.get_by_text("Library", exact=True).click()
                    await button("Use with commands").click()
                    await expect(button("Review access")).to_be_visible()
                    await field("Command name").fill("Check library")
                    await field("JSON fields (optional)").fill("state")
                    await capture("setup")
                    await button("Review access").click()
                    await expect(page.get_by_role("dialog")).to_contain_text(target)
                    await expect(page.get_by_role("dialog")).not_to_contain_text(secret)
                    await capture("confirm")
                    assert not store.list_for_user("local")
                    await field("Vault password").fill(password)
                    await button("Authorize command").click()
                    await expect(button("Manage Check library")).to_be_visible()
                    path = f"/v1/sessions/{chat.id}/vault-commands"
                    listing = await client.get(path)
                    assert listing.is_success, listing.status_code
                    (command,) = listing.json()["commands"]
                    assert secret not in listing.text
                    ask = await client.post(path, json={"command_id": command["id"]})
                    assert ask.json()["requires_approval"] and not operations
                    await button("Refresh command access").click()
                    await button("Review").click()
                    await expect(page.get_by_role("dialog")).to_contain_text("Project review")
                    await capture("request")
                    await button("Allow once").click()
                    await field("Vault password").fill(password)
                    await button("Allow once").click()
                    await expect(page.get_by_role("dialog")).to_have_count(0)
                    await expect(
                        page.get_by_role("link", name="Return to chat")
                    ).to_have_attribute("href", f"/c/{chat.id}")
                    approved = {
                        "command_id": command["id"],
                        "request_id": ask.json()["request_id"],
                    }
                    response = await client.post(path, json=approved)
                    assert (
                        response.json()["fields"] == {"state": "ready"}
                        and secret not in response.text
                    )
                    assert not (await client.post(path, json=approved)).is_success
                    assert operations == ["https_get"]
                    await button("Refresh command access").click()
                    await page.reload()
                    await field("Vault password").fill(password)
                    await button("Unlock").click()
                    await button("Manage Check library").click()
                    await page.get_by_text("Usage", exact=True).last.click()
                    await expect(page.get_by_role("dialog")).to_contain_text("Succeeded")
                    await capture("usage")
                    await page.get_by_role("combobox", name="Permission").click()
                    await page.get_by_role("option", name="One chat").click()
                    await page.get_by_role("combobox", name="Chat", exact=True).click()
                    await page.get_by_role("option", name="Project review").click()
                    await button("Review access").click()
                    await expect(page.get_by_role("dialog")).to_contain_text("Project review")
                    await capture("chat")
                    await field("Vault password").fill(password)
                    await button("Save access").click()
                    await expect(page.get_by_role("dialog")).to_have_count(0)
                    await button("Lock").click()
                    assert (await client.post(path, json={"command_id": command["id"]})).is_success
                    assert operations == ["https_get", "https_get"]
                    await field("Vault password").fill(password)
                    await button("Unlock").click()
                    await button("Manage Check library").click()
                    await button("Revoke access").click()
                    await field("Vault password").fill(password)
                    await button("Revoke access").click()
                    await expect(
                        page.get_by_text("Command access revoked.", exact=True)
                    ).to_be_visible()
                    assert (await client.get(path)).json()["commands"] == []
                finally:
                    await browser.close()
        finally:
            server.should_exit = True
            await serving
