# Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
"""Harness settings journeys through the built SPA and a synthetic host."""

from playwright.sync_api import Locator, Page, Request, expect

from tests._helpers.picker_routes import OWN_AGENTS
from tests.browser_ui.chat.session_contract import ChatSessionContract, list_payload, model_option
from tests.browser_ui.chat.test_iteration6 import appearance as appearance
from tests.browser_ui.chat.test_unified_workspace import _capture


def _stub_harnesses(chat: ChatSessionContract) -> None:
    contract = chat.contract
    contract.json(
        "/v1/preferences/session-orchestration", {"enabled": True, "server_enabled": True}
    )
    contract.json(
        "/v1/info",
        {
            "features": {"harness_install": True},
            "installable_harnesses": ["codex-native", "qwen-native"],
        },
    )
    configured = {"claude-native": True, "qwen-native": True, "codex-native": "binary-missing"}
    contract.json(
        "/v1/hosts",
        {
            "hosts": [
                {
                    "host_id": chat.host_id,
                    "name": "Synthetic host",
                    "owner": "e2e",
                    "status": "online",
                    "harness_update": True,
                    "configured_harnesses": configured,
                }
            ]
        },
    )
    contract.json(
        "/v1/harnesses",
        {
            "data": [
                {
                    "id": "acp:fixture",
                    "label": "Fixture ACP",
                    "capabilities": {"integration_mode": "acp-subprocess"},
                }
            ],
        },
    )
    contract.json(
        "/v1/agents",
        list_payload(
            [
                {
                    "id": "ag_fixture_claude",
                    "name": "claude-native-ui",
                    "harness": "claude-native",
                    "builtin": True,
                },
                {
                    "id": "ag_fixture_qwen",
                    "name": "qwen-native-ui",
                    "harness": "qwen-native",
                    "builtin": True,
                },
            ]
        ),
    )
    contract.json(OWN_AGENTS, list_payload([]))
    host = f"/v1/hosts/{chat.host_id}"
    qwen_version = {"version": "1.0.0"}
    contract.json(f"{host}/harnesses/qwen-native/version", qwen_version)

    def update_qwen(request: Request) -> dict:
        assert request.url.endswith("/install?update=true")
        qwen_version["version"] = "1.1.0"
        return {
            "object": "harness_install",
            "harness": "qwen-native",
            "version": qwen_version["version"],
            "configured_harnesses": configured,
            "gateway_inference": {},
        }

    contract.json(f"{host}/harnesses/qwen-native/install", update_qwen, method="POST")
    contract.json(f"{host}/harnesses/claude-native/version", {"version": "2.0.0"})
    contract.json(
        f"{host}/harnesses/claude-native/model-options",
        {
            "models": [model_option("fixture-model", display_name="Fixture model")],
            "routable_models": ["fixture-model"],
            "error": None,
        },
    )
    contract.json(
        f"{host}/harnesses/claude-native/startup",
        {
            "command": "claude",
            "command_source": "default",
            "resolved_path": "/fixture/bin/claude",
            "arg_count": 0,
        },
    )
    contract.json(f"{host}/plugins", {"plugins": []})
    contract.json("/v1/skills", {"skills": []})


def _activate(locator: Locator, touch: bool) -> None:
    if touch:
        locator.tap()
    else:
        locator.click()


def test_harness_settings_journey(
    page: Page,
    chat_session_contract: ChatSessionContract,
    appearance: tuple[str, str, str],
    output_path: str,
) -> None:
    chat = chat_session_contract
    _stub_harnesses(chat)
    touch = appearance[0] == "phone"
    assert page.evaluate("matchMedia('(pointer: coarse)').matches") == touch

    def activate(locator: Locator) -> None:
        _activate(locator, touch)

    page.goto(f"{chat.base_url}/settings/harnesses")
    claude = page.get_by_test_id("harness-card-claude-native")
    qwen = page.get_by_test_id("harness-card-qwen-native")
    expect(claude).to_be_visible()
    expect(qwen).to_be_visible()
    expect(page.locator('[data-testid^="harness-card-"]')).to_have_count(2)
    page.get_by_role("heading", level=1, name="Harnesses").evaluate(
        "element => element.scrollIntoView({block: 'start'})"
    )
    _capture(page, output_path, "gallery")

    add = page.get_by_test_id("harness-add")
    activate(add)
    catalog = page.get_by_role("dialog", name="Add harness")
    expect(catalog.get_by_text("Fixture ACP", exact=True)).to_be_visible()
    expect(catalog.get_by_text("Codex", exact=True)).to_be_visible()
    expect(catalog.get_by_text("Claude Code", exact=True)).to_be_visible()
    _capture(page, output_path, "add-catalog")
    search = catalog.get_by_role("searchbox")
    search.fill("FiXtUrE")
    expect(catalog.get_by_text("Fixture ACP", exact=True)).to_be_visible()
    expect(catalog.get_by_text("Codex", exact=True)).to_have_count(0)
    _capture(page, output_path, "add-search")
    search.fill("Gemini CLI")
    activate(catalog.get_by_role("button", name="Set up Gemini CLI", exact=True))
    expect(catalog.get_by_role("textbox", name="Launch command")).to_have_value("gemini --acp")
    expect(catalog.get_by_role("button", name="Copy registration command")).to_be_visible()
    _capture(page, output_path, "acp-setup")
    activate(catalog.get_by_role("button", name="ACP agents", exact=True))
    search.clear()
    activate(catalog.get_by_role("button", name="Install Codex"))
    setup = page.get_by_role("dialog", name="Install Codex")
    expect(setup).to_contain_text("Synthetic host")
    _capture(page, output_path, "setup")
    activate(setup.get_by_role("button", name="Cancel", exact=True))
    expect(setup).to_be_hidden()
    if catalog.is_visible():
        activate(catalog.get_by_role("button", name="Close", exact=True))
    expect(page.get_by_role("dialog")).to_have_count(0)
    expect(page.get_by_test_id("harness-card-codex-native")).to_have_count(0)

    activate(qwen.get_by_role("button", name="Update", exact=True))
    expect(
        page.get_by_test_id("toast").filter(has_text="1.1.0 is ready on Synthetic host")
    ).to_be_visible()
    _capture(page, output_path, "updated")

    activate(claude.get_by_role("link", name="Claude Code settings", exact=True))
    expect(page.get_by_role("heading", level=1, name="Claude Code")).to_be_visible()
    expect(page.get_by_test_id("harness-tab-settings")).to_have_attribute("aria-selected", "true")
    model = page.get_by_role("combobox", name="Default model")
    activate(model)
    activate(page.get_by_role("option", name="Fixture model", exact=True))
    expect(model).to_contain_text("Fixture model")
    page.reload()
    expect(model).to_contain_text("Fixture model")
    model.scroll_into_view_if_needed()
    _capture(page, output_path, "default-model")

    page.goto(f"{chat.base_url}/settings/general")
    sessions = page.get_by_test_id("settings-group-sessions")
    expect(sessions.get_by_role("switch", name="Automatically name new sessions")).to_be_visible()
    preferences = sessions.locator('button:not([aria-label^="About "]), input, select')
    expect(preferences).to_have_count(1)
    sessions.scroll_into_view_if_needed()
    _capture(page, output_path, "general-sessions")


def test_harness_default_selector_and_card_stay_in_sync(
    page: Page,
    chat_session_contract: ChatSessionContract,
    appearance: tuple[str, str, str],
    output_path: str,
) -> None:
    chat = chat_session_contract
    _stub_harnesses(chat)
    touch = appearance[0] == "phone"
    page.goto(f"{chat.base_url}/settings/harnesses")

    defaults = page.get_by_role("combobox", name="New sessions use")
    _activate(defaults, touch)
    default_options = page.get_by_role("listbox")
    expect(default_options).to_be_visible()
    _capture(page, output_path, "default-options")
    _activate(default_options.get_by_role("option", name="Claude Code", exact=True), touch)
    expect(defaults).to_contain_text("Claude Code")
    expect(page.get_by_test_id("harness-default-claude-native")).to_have_attribute(
        "aria-pressed", "true"
    )
    qwen_star = page.get_by_test_id("harness-default-qwen-native")
    expect(qwen_star).to_have_accessible_name("Make Qwen Code the default")
    _activate(qwen_star, touch)
    expect(defaults).to_contain_text("Qwen")
    page.reload()
    expect(qwen_star).to_have_attribute("aria-pressed", "true")
    qwen_star.scroll_into_view_if_needed()
    _capture(page, output_path, "saved-default")
