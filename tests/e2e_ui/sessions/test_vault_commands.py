"""Test command setup, approval, activity and revocation with a simulated executor."""

import asyncio
import json
import os
from pathlib import Path

import httpx
import pytest
import uvicorn
from playwright.async_api import async_playwright, expect

from omnigent.entities import NewConversationItem
from omnigent.entities.conversation import FunctionCallData, FunctionCallOutputData, MessageData
from omnigent.runner.identity import RUNNER_TUNNEL_TOKEN_HEADER, token_bound_runner_id
from omnigent.runtime import get_agent_cache, get_agent_store, get_conversation_store
from omnigent.server import vault_commands
from omnigent.server.app import create_app
from omnigent.server.auth import UnifiedAuthProvider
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
from tests.server.helpers import create_test_session
from tests.server.test_vault_actions import example_actions as example_actions


@pytest.mark.asyncio
@pytest.mark.parametrize(("width", "theme"), [(1280, "light"), (390, "dark")])
async def test_command_access(
    built_spa, runtime_init, db_uri, tmp_path, monkeypatch, width, theme, example_actions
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
        if operation.kind == "cli":
            assert operation.arguments == {
                "repository": "team/project",
                "number": 42,
                "label": "review",
            }
            assert token == secret and username is None
            operations.append("cli")
            return vault_commands.CommandResult(status=200)
        assert operation.target == target and token == secret and username is None
        operations.append(operation.kind)
        return vault_commands.CommandResult(status=200, fields={"state": "ready"})

    monkeypatch.setattr(vault_commands, "execute", execute)
    store = CredentialStore(db_uri, build_secret_cipher())
    vault = SqlAlchemyPreferenceStore(db_uri, authority_id="local")
    conversations = get_conversation_store()
    binding = "test-runner-for-commands"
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
                    await expect(page.get_by_role("combobox", name="Permission")).to_contain_text(
                        "Automatic"
                    )
                    await page.get_by_role("combobox", name="Permission").click()
                    await page.get_by_role("option", name="Ask every time").click()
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
                    assert operations == ["http"]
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
                    locked = await client.post(path, json={"command_id": command["id"]})
                    assert locked.json()["requires_approval"]
                    assert operations == ["http"]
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
                    await page.get_by_text("Library", exact=True).click()
                    await button("Use with commands").click()
                    await field("Command name").fill("Label issue")
                    await page.get_by_role("combobox", name="Operation").click()
                    await page.get_by_role("option", name="Add a label to a GitHub issue").click()
                    await field("Repository").fill("team/project")
                    await field("Label").fill("review")
                    await page.get_by_role("switch", name="Agent chooses issue number").click()
                    await capture("cli")
                    await button("Review access").click()
                    await expect(page.get_by_role("dialog")).to_contain_text("team/project")
                    await field("Vault password").fill(password)
                    await button("Authorize command").click()
                    await expect(button("Manage Label issue")).to_be_visible()
                    (cli,) = (await client.get(path)).json()["commands"]
                    arguments = {"command_id": cli["id"], "arguments": {"number": 42}}
                    pending = await client.post(path, json=arguments)
                    assert pending.json()["requires_approval"]
                    conversations.append(
                        chat.id,
                        [
                            NewConversationItem(
                                type="message",
                                response_id="turn",
                                data=MessageData(
                                    role="user",
                                    content=[{"type": "input_text", "text": "Label issue 42"}],
                                ),
                            ),
                            NewConversationItem(
                                type="function_call",
                                response_id="turn",
                                data=FunctionCallData(
                                    agent="demo",
                                    name="sys_vault_run",
                                    arguments=json.dumps(arguments),
                                    call_id="action",
                                ),
                            ),
                            NewConversationItem(
                                type="function_call_output",
                                response_id="turn",
                                data=FunctionCallOutputData(call_id="action", output=pending.text),
                            ),
                        ],
                    )
                    await page.goto(base + f"/c/{chat.id}")
                    await expect(button("Review here")).to_be_visible(timeout=9000)
                    # The disposable runner has no workspace to restore.
                    hide = button("Hide notification")
                    if await hide.first.is_visible():
                        await hide.first.click()
                    await button("Review here").click()
                    await expect(button("Allow once")).to_have_count(0)
                    await field("Vault password").fill(password)
                    await button("Verify and review").click()
                    dialog = page.get_by_role("dialog")
                    await expect(dialog).to_contain_text("Library")
                    await expect(dialog).to_contain_text("Add “review” to team/project#42")
                    await expect(dialog).not_to_contain_text(secret)
                    await expect(dialog).not_to_contain_text(password)
                    await capture("inline")
                    await page.get_by_text("Program and arguments", exact=True).click()
                    await expect(dialog).to_contain_text("/repos/team/project/issues/42/labels")
                    await button("Allow once").click()
                    await expect(dialog).to_have_count(0)
                    result = await client.post(
                        path, json={**arguments, "request_id": pending.json()["request_id"]}
                    )
                    assert result.json()["status"] == 200 and operations == ["http", "cli"]
                finally:
                    await browser.close()
        finally:
            server.should_exit = True
            await serving
