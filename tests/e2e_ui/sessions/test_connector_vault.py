"""Verify server-held accounts with a real browser, temporary key and isolated HTTPS."""

import asyncio
import os
from pathlib import Path

import httpx
import pytest
import uvicorn
from playwright.async_api import async_playwright, expect

from omnigent.runner.proxy_mcp_manager import ProxyMcpManager
from omnigent.runtime import get_agent_cache, get_agent_store, get_conversation_store
from omnigent.server import personal_mcp
from omnigent.server.app import create_app
from omnigent.server.auth import UnifiedAuthProvider
from omnigent.server.mcp_registry import McpRegistry, McpRegistryConfig
from omnigent.spec.types import AgentSpec, MCPServerConfig
from omnigent.stores.artifact_store.local import LocalArtifactStore
from omnigent.stores.credential_store.local_cipher import LOCAL_KEY_FILE
from omnigent.stores.credential_store.secret_cipher import build_secret_cipher
from omnigent.stores.credential_store.sqlalchemy_store import CredentialStore
from omnigent.stores.file_store.sqlalchemy_store import SqlAlchemyFileStore
from omnigent.stores.preference_store.sqlalchemy_store import SqlAlchemyPreferenceStore
from tests._helpers.live_server import reserve_port
from tests.server.conftest import mock_llm as mock_llm
from tests.server.conftest import runtime_init as runtime_init
from tests.server.helpers import create_test_session
from tests.server.integration.test_personal_mcp import endpoint as endpoint


@pytest.mark.asyncio
@pytest.mark.parametrize(("width", "theme"), [(1280, "light"), (390, "dark")])
async def test_connector_vault(
    built_spa, runtime_init, db_uri, endpoint, tmp_path, monkeypatch, width, theme
):
    key = tmp_path / "synthetic.key"
    key.write_bytes(os.urandom(32))
    key.chmod(0o600)
    monkeypatch.setenv("OMNIGENT_CREDENTIAL_CIPHER", "local")
    monkeypatch.setenv(LOCAL_KEY_FILE, str(key))
    cipher = build_secret_cipher()
    assert cipher is not None
    store = CredentialStore(db_uri, cipher)
    presets = SqlAlchemyPreferenceStore(db_uri, authority_id="local")
    address = endpoint + "/account"
    destinations = []

    async def resolve(url):
        assert str(url) == address
        destinations.append(str(url))
        return "127.0.0.1"

    monkeypatch.setattr(personal_mcp, "public_address", resolve)
    app = create_app(
        agent_store=get_agent_store(),
        conversation_store=get_conversation_store(),
        agent_cache=get_agent_cache(),
        artifact_store=LocalArtifactStore(str(tmp_path / "artifacts")),
        file_store=SqlAlchemyFileStore(db_uri),
        auth_provider=UnifiedAuthProvider(source="header", local_single_user=True),
        mcp_preset_store=presets,
        vault_store=presets,
        preference_store=presets,
        mcp_registry=McpRegistry(McpRegistryConfig(services=[]), store, presets=presets),
    )
    with reserve_port() as sock:
        base = f"http://127.0.0.1:{sock.getsockname()[1]}"
        server = uvicorn.Server(uvicorn.Config(app, log_level="warning", lifespan="off"))
        serving = asyncio.create_task(server.serve(sockets=[sock]))
        try:
            async with async_playwright() as pw, httpx.AsyncClient(base_url=base) as client:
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
                            path=Path(dest) / f"connector-vault-{label}-{width}.png",
                            animations="disabled",
                        )

                def button(label):
                    return page.get_by_role("button", name=label, exact=True)

                try:
                    await page.goto(base + "/settings/vault")
                    await expect(
                        page.get_by_text("No account sign-ins", exact=False)
                    ).to_be_visible()
                    await capture("empty")
                    await page.get_by_role("link", name="Manage connectors").click()
                    await button("Add").click()
                    await button("Add custom connector").click()
                    await page.get_by_label("Name", exact=True).fill("Research library")
                    await page.get_by_label("MCP server URL", exact=True).fill(address)
                    await button("Save connector").click()
                    await button("Add account").click()
                    await page.get_by_label("Account name", exact=True).fill("University")
                    await button("Save name").click()
                    await button("Connect").click()
                    await page.get_by_label("Token for Research library · University").fill(
                        "synthetic-secret"
                    )
                    await expect(button("Connect and list tools")).to_be_disabled()
                    assert not destinations
                    await capture("confirm")
                    await page.get_by_role(
                        "checkbox", name=f"Send this token to {address}", exact=False
                    ).check()
                    await button("Connect and list tools").click()
                    read = page.get_by_role("switch", name="lookup")
                    await expect(read).not_to_be_checked()
                    await expect(page.get_by_role("switch", name="archive")).not_to_be_checked()
                    await read.click()
                    await button("Save access").click()
                    await expect(page.get_by_text("Access · 1 of 2 tools")).to_be_visible()
                    assert destinations == [address]
                    services = (await client.get("/v1/mcp-registry/services")).json()["data"]
                    account = next(s["id"] for s in services if s.get("account_url") == address)
                    session = await create_test_session(client, name="codex-native-ui")
                    sid = session["id"]
                    selected = {"name": account, "transport": "registry"}
                    attached = await client.post(
                        f"/v1/sessions/{sid}/agent/mcp-servers", json=selected
                    )
                    assert attached.is_success, attached.text
                    spec = AgentSpec(
                        spec_version=1,
                        name="codex-native-ui",
                        mcp_servers=[MCPServerConfig(**selected)],
                    )
                    proxy = ProxyMcpManager(sid, client)
                    assert (await proxy.schemas_for(spec)).tool_names == {account + "__lookup"}
                    assert "Test article" in await proxy.call_tool(spec, account + "__lookup", {})
                    await page.goto(base + "/settings/vault")
                    await page.get_by_text("Recent activity", exact=True).click()
                    await expect(page.get_by_text("lookup · Succeeded")).to_be_visible()
                    await capture("activity")
                    await page.get_by_text("Access · 1 of 2 tools").click()
                    await button("Revoke all tools").click()
                    await expect(page.get_by_text("Access · 0 of 2 tools")).to_be_visible()
                    before = len(destinations)
                    assert not (await proxy.schemas_for(spec)).tool_names
                    assert len(destinations) == before
                    await button("Disconnect").click()
                    await button("Remove account").click()
                    await expect(
                        page.get_by_text("No account sign-ins", exact=False)
                    ).to_be_visible()
                    assert not store.named_mcp_accounts("local")
                except Exception:
                    await capture("failure")
                    raise
                finally:
                    await browser.close()
        finally:
            server.should_exit = True
            await serving
