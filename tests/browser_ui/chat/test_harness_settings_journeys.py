# Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
"""Harness settings journeys through the built SPA and a synthetic host."""

import re
from collections.abc import Iterator
from contextlib import contextmanager
from typing import NamedTuple
from urllib.parse import parse_qs, urlparse

import pytest
from playwright.sync_api import Locator, Page, Request, expect

from tests._helpers.picker_routes import OWN_AGENTS
from tests.browser_ui.chat._geometry_helpers import assert_same_vertical_center, box, open_landing
from tests.browser_ui.chat.session_contract import ChatSessionContract, list_payload, model_option
from tests.browser_ui.chat.test_iteration6 import _evidence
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
    configured = {
        "claude-native": True,
        "qwen-native": True,
        "codex-native": "binary-missing",
        "pi-native": "version-too-low",
        "cursor-native": "needs-auth",
    }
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


class ManagedHarness(NamedTuple):
    harness: str
    label: str
    command: str
    tracks_auth: bool


MANAGED = [
    ManagedHarness("cursor-native", "Cursor", "cursor-agent login", True),
    ManagedHarness("kiro-native", "Kiro", "kiro-cli login --use-device-flow", True),
    ManagedHarness("antigravity-native", "Antigravity", "agy login --no-browser", True),
    ManagedHarness("grok", "Grok Build", "grok login --device-auth", False),
    ManagedHarness("jcode", "Jcode", "jcode login", False),
    ManagedHarness("goose-native", "Goose", "goose configure", False),
]


@pytest.fixture(params=MANAGED, ids=lambda item: item.harness)
def managed_harness(
    request: pytest.FixtureRequest, chat_session_contract: ChatSessionContract
) -> ManagedHarness:
    item: ManagedHarness = request.param
    login = item.harness.removesuffix("-native")
    chat = chat_session_contract
    _stub_harnesses(chat)
    contract = chat.contract
    contract.json(
        "/v1/info",
        {"features": {"harness_install": True}, "installable_harnesses": [item.harness]},
    )
    # Older hosts can support other vendor installers and updates without this installer.
    host = {
        "owner": "e2e",
        "status": "online",
        "vendor_installers": True,
        "harness_update": True,
        "configured_harnesses": {item.harness: "binary-missing"},
    }
    contract.json(
        "/v1/hosts",
        {
            "hosts": [
                {**host, "host_id": "legacy", "name": "Older machine"},
                {
                    **host,
                    "host_id": chat.host_id,
                    "name": "Selected machine",
                    "harness_update": False,
                    "managed_harnesses": [item.harness],
                    "login_harnesses": [login],
                },
            ]
        },
    )
    steps = [
        {
            "kind": "install",
            "title": f"Install {item.label}",
            "detail": "Install on this machine.",
            "action": "install",
            "command": f"fixture-install {item.harness}",
            "status_key": "installed",
        },
        {
            "kind": "auth",
            "title": f"Connect {item.label}",
            "detail": f"Connect {item.label} on this machine.",
            "action": "command",
            "command": item.command,
            "login_harness": login,
            "status_key": "authed" if item.tracks_auth else None,
        },
    ]
    # Grok and Jcode are built-in ACP rows supplied by the server catalog.
    rows = []
    if item.harness in {"grok", "jcode"}:
        rows.append(
            {
                "id": item.harness,
                "label": item.label,
                "capabilities": {"integration_mode": "acp-subprocess"},
            }
        )
    contract.json("/v1/harnesses", {"data": rows, "setup_steps": {item.harness: steps}})
    return item


def _open_setup(
    page: Page, item: ManagedHarness, touch: bool, *, switch_machine: bool = False
) -> Locator:
    _activate(page.get_by_test_id("harness-add"), touch)
    catalog = page.get_by_role("dialog", name="Add harness")
    search = catalog.get_by_role("searchbox")
    search.fill(item.label)
    if switch_machine:
        machine = catalog.get_by_test_id("harness-host-select")
        expect(machine).to_contain_text("Older machine")
        _activate(machine, touch)
        _activate(page.get_by_role("menuitem", name="Selected machine"), touch)
        expect(machine).to_contain_text("Selected machine")
        expect(search).to_have_value(item.label)
    title = f"Set up {item.label}"
    _activate(catalog.get_by_role("button", name=title, exact=True), touch)
    setup = page.get_by_role("dialog", name=title, exact=True)
    expect(setup).to_be_visible()
    return setup


def test_managed_harness_install(
    page: Page,
    chat_session_contract: ChatSessionContract,
    managed_harness: ManagedHarness,
    appearance: tuple[str, str, str],
    output_path: str,
) -> None:
    item = managed_harness
    chat = chat_session_contract
    touch = appearance[0] == "phone"
    gallery = f"{chat.base_url}/settings/harnesses"
    path = f"/v1/hosts/{chat.host_id}/harnesses/{item.harness}/install"
    installs: list[str] = []

    def install(request: Request) -> dict:
        installs.append(request.url)
        # A binary-only readiness signal must still lead to the provider instructions.
        return {
            "object": "harness_install",
            "harness": item.harness,
            "version": "2.0.0",
            "configured_harnesses": {item.harness: "needs-auth" if item.tracks_auth else True},
            "gateway_inference": {},
        }

    chat.contract.json(path, install, method="POST")
    page.goto(gallery)
    setup = _open_setup(page, item, touch, switch_machine=True)
    expect(setup).to_contain_text("Selected machine")
    expect(setup.locator("code")).to_have_text("~/.local/bin")
    sign_in = setup.get_by_role("button", name=f"Sign in to {item.label}", exact=True)
    expect(sign_in).to_have_count(0)
    confirm = setup.get_by_role("button", name="Install", exact=True)
    expect(confirm).to_be_enabled()
    _capture(page, output_path, "confirm")
    assert installs == []
    _activate(confirm, touch)
    expect(sign_in).to_be_enabled()
    expect(setup.locator("code")).to_have_count(0)
    if not item.tracks_auth:
        expect(setup.get_by_role("status")).to_contain_text("can’t verify provider sign-in")
    expect(confirm).to_have_count(0)
    _capture(page, output_path, "authentication")
    assert installs == [chat.base_url + path]
    # The strict browser contract also rejects unsolicited login sockets and credential writes.
    expect(setup.locator("[data-harness-login]")).to_have_count(0)
    expect(page).to_have_url(gallery)
    assert page.context.pages == [page]


def test_managed_install_failure_offers_manual_recovery(
    page: Page,
    chat_session_contract: ChatSessionContract,
    managed_harness: ManagedHarness,
    output_path: str,
) -> None:
    item = managed_harness
    chat = chat_session_contract
    path = f"/v1/hosts/{chat.host_id}/harnesses/{item.harness}/install"
    chat.contract.json(
        path, {"detail": "Installed executable failed verification"}, method="POST", status=502
    )
    page.goto(f"{chat.base_url}/settings/harnesses?host={chat.host_id}")
    setup = _open_setup(page, item, touch=False)
    setup.get_by_role("button", name="Install", exact=True).click()
    expect(setup.get_by_role("alert")).to_contain_text("failed verification")
    expect(setup).to_contain_text("Selected machine")
    manual = setup.get_by_test_id("harness-setup-command")
    retry = setup.get_by_role("button", name="Try again")
    sign_in = setup.get_by_role("button", name=re.compile("Sign in"))
    expect(manual).to_contain_text(f"fixture-install {item.harness}")
    expect(retry).to_be_enabled()
    expect(sign_in).to_have_count(0)
    _capture(page, output_path, "verification-failed")

    # A successful HTTP retry alone does not establish that the CLI is usable.
    chat.contract.json(
        path, {"configured_harnesses": {item.harness: "binary-missing"}}, method="POST"
    )
    with page.expect_response(chat.base_url + path):
        retry.click()
    expect(retry).to_have_count(0)
    expect(manual).to_contain_text(f"fixture-install {item.harness}")
    expect(sign_in).to_have_count(0)
    _capture(page, output_path, "binary-missing")

    page.goto(f"{chat.base_url}/settings/harnesses?host=legacy")
    legacy = _open_setup(page, item, touch=False)
    expect(legacy).to_contain_text("Older machine")
    expect(legacy.get_by_test_id("harness-setup-command")).to_contain_text(
        f"fixture-install {item.harness}"
    )
    expect(legacy.get_by_role("button", name="Install", exact=True)).to_have_count(0)
    _capture(page, output_path, "legacy-manual")

    # Simulate the user installing outside Triune. The older host has no login terminal.
    chat.contract.json(
        "/v1/hosts/legacy/harnesses/refresh",
        {"configured_harnesses": {item.harness: "needs-auth" if item.tracks_auth else True}},
        method="POST",
    )
    legacy.get_by_role("button", name="Check again", exact=True).click()
    expect(legacy.locator("code")).to_have_text(item.command)
    expect(legacy.get_by_role("button", name=re.compile("Sign in"))).to_have_count(0)
    _capture(page, output_path, "legacy-authentication")


def _trigger_states(page: Page, trigger: Locator, output_path: str, name: str) -> dict:
    def paint() -> dict:
        return trigger.evaluate("""async el => {
            const style = getComputedStyle(el);
            await Promise.all(el.getAnimations().map(animation => animation.finished));
            const border = ["Top", "Bottom", "Left", "Right"].some(side =>
                parseFloat(style[`border${side}Width`]) > 0 &&
                style[`border${side}Color`] !== "rgba(0, 0, 0, 0)");
            return {fill: style.backgroundColor, border, shadow: style.boxShadow,
                    outline: style.outlineStyle === "none" ? null : style.outline};
        }""")

    expect(trigger).to_be_enabled()
    trigger.scroll_into_view_if_needed()
    page.mouse.move(0, 0)
    states = {"rest": paint()}
    _capture(page, output_path, f"{name}-rest")
    if page.evaluate("matchMedia('(hover: hover)').matches"):
        trigger.hover()
        states["hover"] = paint()
        _capture(page, output_path, f"{name}-hover")
        page.mouse.move(0, 0)
    trigger.focus()
    page.keyboard.press("Tab")
    page.keyboard.press("Shift+Tab")
    expect(trigger).to_be_focused()
    assert trigger.evaluate("el => el.matches(':focus-visible')")
    states["focus"] = paint()
    _capture(page, output_path, f"{name}-focus")
    return states


def test_harness_dropdowns_match_composer(
    page: Page,
    chat_session_contract: ChatSessionContract,
    appearance: tuple[str, str, str],
    output_path: str,
) -> None:
    chat = chat_session_contract
    _stub_harnesses(chat)
    assert page.viewport_size
    viewport = page.viewport_size
    open_landing(page, chat, {"width": viewport["width"], "height": viewport["height"]})
    composer = page.get_by_test_id("new-chat-landing-agent-select")
    expect(composer).to_have_accessible_name(re.compile("Claude"))
    reference = _trigger_states(page, composer, output_path, "composer")

    page.goto(f"{chat.base_url}/settings/harnesses")
    measured = {}

    def check_dropdown(name: str, trigger: Locator, popup: Locator) -> None:
        measured[name] = _trigger_states(page, trigger, output_path, name)
        page.keyboard.press("ArrowDown")
        expect(popup).to_be_visible()
        page.keyboard.press("Escape")
        expect(popup).to_be_hidden()
        expect(trigger).to_be_focused()

    machine = page.get_by_test_id("harness-host-select")
    menu = page.get_by_role("menu")
    options = page.get_by_role("listbox")
    expect(machine).to_have_count(0)
    check_dropdown("sessions", page.get_by_role("combobox", name="New sessions use"), options)
    _activate(page.get_by_test_id("harness-settings-claude-native"), appearance[0] == "phone")
    check_dropdown("model", page.get_by_role("combobox", name="Default model"), options)
    check_dropdown("detail-machine", machine, menu)

    _evidence(output_path, "trigger-states", {"composer": reference, **measured})
    assert reference["rest"]["fill"] == "rgba(0, 0, 0, 0)"
    if appearance[0] == "desktop":
        assert reference["hover"]["fill"] != reference["rest"]["fill"]
    pointer_states = ("rest", "hover") if "hover" in reference else ("rest",)
    for name, states in measured.items():
        for state in pointer_states:
            assert states[state] == reference[state], (name, state, states, reference)
            assert not states[state]["border"]
        focus = states["focus"]
        assert focus["outline"] or focus["shadow"] != states["rest"]["shadow"], (name, states)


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
    expect(page.get_by_test_id("harness-card-pi-native")).to_be_visible()
    expect(page.get_by_test_id("harness-card-cursor-native")).to_be_visible()
    expect(page.locator('[data-testid^="harness-card-"]')).to_have_count(4)
    heading = page.get_by_role("heading", level=1, name="Harnesses")
    heading.evaluate("element => element.scrollIntoView({block: 'start'})")
    _capture(page, output_path, "gallery")

    add = page.get_by_test_id("harness-add")
    expect(add).to_have_accessible_name("Add harness")
    label = box(heading)
    button = box(add)
    gap = button["x"] - (label["x"] + label["width"])
    _evidence(output_path, "heading", {"heading": label, "add": button, "gap": gap})
    assert_same_vertical_center(label, button)
    assert 0 < gap <= label["height"], (label, button)
    _check_add_pages(page, touch, output_path)
    expect(page.get_by_test_id("harness-card-codex-native")).to_have_count(0)

    activate(qwen.get_by_role("button", name="Update Qwen Code on Synthetic host", exact=True))
    expect(
        page.get_by_test_id("toast").filter(has_text="1.1.0 is ready on Synthetic host")
    ).to_be_visible()
    _capture(page, output_path, "updated")

    activate(
        claude.get_by_role(
            "link", name="General settings for Claude Code on Synthetic host", exact=True
        )
    )
    expect(page.get_by_role("heading", level=1, name="Claude Code")).to_be_visible()
    expect(page.get_by_role("tablist")).to_have_count(0)
    model = page.get_by_role("combobox", name="Default model")
    activate(model)
    activate(page.get_by_role("option", name="Fixture model", exact=True))
    expect(model).to_contain_text("Fixture model")
    page.reload()
    expect(model).to_contain_text("Fixture model")
    model.scroll_into_view_if_needed()
    _capture(page, output_path, "default-model")

    detail = f"{chat.base_url}/settings/harnesses/claude-native?host={chat.host_id}"
    for url in (detail, f"{detail}&tab=settings", f"{detail}&tab=general"):
        page.goto(url)
        expect(model).to_contain_text("Fixture model")
        expect(model).to_be_in_viewport()
        expect(page.get_by_role("tablist")).to_have_count(0)

    page.goto(f"{chat.base_url}/settings/general")
    sessions = page.get_by_test_id("settings-group-sessions")
    expect(sessions.get_by_role("switch", name="Automatically name new sessions")).to_be_visible()
    preferences = sessions.locator('button:not([aria-label^="About "]), input, select')
    expect(preferences).to_have_count(1)
    sessions.scroll_into_view_if_needed()
    _capture(page, output_path, "general-sessions")


@pytest.mark.browser_context_args(has_touch=True, is_mobile=True)
@pytest.mark.parametrize("section", ["accounts", "skills", "plugins", "connectors", "harnesses"])
def test_phone_settings_deep_link_opens_detail(
    page: Page, chat_session_contract: ChatSessionContract, section: str, output_path: str
) -> None:
    chat = chat_session_contract
    _stub_harnesses(chat)
    page.set_viewport_size({"width": 390, "height": 844})
    page.emulate_media(reduced_motion="reduce")
    chat.contract.json("/v1/info", {"single_user": True, "accounts_enabled": False})
    host = {
        "host_id": chat.host_id,
        "owner": "local",
        "name": "Workbench",
        "status": "online",
        "configured_harnesses": {"claude-native": True},
        "harness_accounts": True,
    }
    chat.contract.json("/v1/hosts", {"hosts": [host]})
    chat.contract.json("/v1/mcp-presets", {"presets": []})
    for harness in ("claude-native", "codex-native"):
        chat.contract.json(
            f"/v1/hosts/{chat.host_id}/harnesses/{harness}/accounts", {"accounts": []}
        )
    chat.contract.json(
        f"/v1/hosts/{chat.host_id}/harnesses/claude-native/accounts/default/check",
        {"signed_in": True},
        method="POST",
    )
    target = "harnesses/claude-native" if section == "harnesses" else section
    page.goto(f"{chat.base_url}/settings/{target}?host={chat.host_id}&harness=claude-native")
    detail = page.get_by_role("region", name="Settings detail")
    heading = detail.get_by_role("heading", level=1).first
    expect(heading).to_be_visible()
    control = {
        "harnesses": detail.get_by_test_id("settings-default-model"),
        "accounts": detail.get_by_test_id("harness-card-claude-native").get_by_role(
            "button", name="Add account", exact=True
        ),
        "connectors": detail.get_by_test_id("catalog-host"),
        "skills": detail.get_by_test_id("catalog-filters"),
        "plugins": detail.get_by_test_id("catalog-filters"),
    }[section]
    expect(control).to_be_visible()
    directory = page.get_by_role("navigation", name="Settings sections")
    expect(directory).to_have_count(0)
    if section == "accounts":
        expect(page).to_have_url(
            f"{chat.base_url}/settings/harnesses?host={chat.host_id}&harness=claude-native"
        )
        expect(heading).to_have_text("Harnesses")
    else:
        expect(heading).to_be_in_viewport()
    expect(control).to_be_in_viewport()
    _capture(page, output_path, f"direct-{section}")
    if section == "harnesses":
        detail.get_by_role("link", name="Harnesses", exact=True).tap()
        expect(detail.get_by_test_id("harness-card-claude-native")).to_be_visible()
    detail.get_by_role("button", name="Back to Settings", exact=True).tap()
    expect(detail).to_have_count(0)
    expect(directory.get_by_role("link").first).to_be_in_viewport()


def test_customize_inventory_preserves_machine_harness_and_access(
    page: Page,
    chat_session_contract: ChatSessionContract,
    appearance: tuple[str, str, str],
    output_path: str,
) -> None:
    chat = chat_session_contract
    contract = chat.contract
    touch = appearance[0] == "phone"
    _stub_harnesses(chat)
    personal = {
        "host_id": chat.host_id,
        "owner": "local",
        "name": "Workbench",
        "status": "online",
        "configured_harnesses": {"claude-native": True, "codex-native": True},
    }
    restricted = {**personal, "host_id": "limited", "name": "Limited"}
    studio = {**personal, "host_id": "studio", "name": "Studio"}
    contract.json("/v1/hosts", {"hosts": [personal, studio, restricted]})
    contract.json("/v1/mcp-presets", {"presets": []})
    api = f"/v1/hosts/{chat.host_id}"
    skill = {"name": "outlines", "description": "Outline a document"}
    plugin = {
        "name": "editing",
        "marketplace": "fixture",
        "harness": "claude",
        "skills": ["proofread"],
        "enabled": False,
        "mcp_servers": ["disabled-tools"],
    }
    server = {
        "name": "documents",
        "harness": "claude",
        "scope": "user",
        "transport": "stdio",
        "source_id": "fixture-documents",
    }

    def skills(request: Request) -> dict:
        scope = parse_qs(urlparse(request.url).query)
        if scope.get("path") != ["~"]:
            return {"skills": []}
        if scope.get("host_id") == ["studio"] and scope.get("harness") == ["claude-native"]:
            return {"skills": [{**skill, "description": "Outline a recording"}]}
        if scope.get("host_id") != [chat.host_id]:
            return {"skills": []}
        if scope["harness"] == ["claude-native"]:
            return {"skills": [skill]}
        return {"skills": [{"name": "indexing", "description": "Build an index"}]}

    contract.json("/v1/skills", skills)
    contract.json(
        f"{api}/harnesses/claude-native/skills/outlines",
        {**skill, "content": "Synthetic outline instructions", "truncated": False},
    )
    contract.json(f"{api}/plugins", {"plugins": [plugin]})
    contract.json(
        "/v1/hosts/studio/harnesses/claude-native/skills/outlines",
        {**skill, "content": "Studio outline instructions", "truncated": False},
    )
    contract.json(
        "/v1/hosts/studio/plugins",
        {
            "plugins": [
                {**plugin, "name": "recording", "skills": ["transcribe"], "mcp_servers": []}
            ]
        },
    )
    contract.json("/v1/hosts/studio/mcp-servers", {"mcp_servers": []})
    contract.json(
        f"{api}/mcp-servers",
        {
            "mcp_servers": [
                server,
                {**server, "harness": "codex", "name": "index", "source_id": "fixture-index"},
            ]
        },
    )
    for endpoint in ("plugins", "mcp-servers"):
        contract.json(f"/v1/hosts/limited/{endpoint}", {"detail": "Access denied"}, status=403)
    probes: list[dict] = []

    def tools(request: Request) -> dict:
        body = request.post_data_json
        assert isinstance(body, dict)
        probes.append(body)
        return {"tools": [], "connection": "needs_auth", "truncated": False}

    contract.json(f"{api}/mcp-servers/tools", tools, method="POST")
    page.goto(f"{chat.base_url}/settings")
    customize = page.get_by_role("region", name="Customize", exact=True)
    for name in ("Skills", "Plugins", "Connectors"):
        expect(customize.get_by_role("link", name=name, exact=True)).to_be_visible()

    for section, local_name, remote_name in (
        ("Skills", "outlines", "outlines"),
        ("Plugins", "editing", "recording"),
    ):
        _activate(customize.get_by_role("link", name=section, exact=True), touch)
        catalog = page.get_by_test_id(f"catalog-{section.lower()}")
        filters = catalog.get_by_test_id("catalog-filters")
        expect(filters).to_have_attribute("aria-expanded", "false")
        local = catalog.locator(f'[data-host-id="{chat.host_id}"]')
        remote = catalog.locator('[data-host-id="studio"]')
        local_row = local.get_by_test_id(f"catalog-row-{local_name}")
        remote_row = remote.get_by_test_id(f"catalog-row-{remote_name}")
        expect(local_row).to_be_visible()
        expect(remote_row).to_be_visible()
        if section == "Skills":
            expect(local.get_by_test_id("catalog-row-indexing")).to_be_visible()
            expect(local_row).to_contain_text("Outline a document")
            expect(remote_row).to_contain_text("Outline a recording")
        _capture(page, output_path, f"{section.lower()}-all")
        assert page.evaluate("document.documentElement.scrollWidth <= window.innerWidth")
        _activate(remote_row, touch)
        if section == "Skills":
            expect(page.get_by_text("Studio outline instructions", exact=True)).to_be_visible()
        else:
            expect(page.get_by_test_id("catalog-row-transcribe")).to_be_visible()
            expect(page.get_by_test_id("catalog-row-proofread")).to_have_count(0)
        _activate(catalog.get_by_role("button", name=section, exact=True), touch)
        expect(local_row).to_be_visible()
        _activate(filters, touch)
        _activate(catalog.get_by_test_id("catalog-host"), touch)
        _activate(page.get_by_role("menuitemradio", name="Workbench", exact=True), touch)
        expect(remote_row).to_have_count(0)
        expect(local_row).to_be_visible()
        page.goto(f"{chat.base_url}/settings")

    detail = f"{chat.base_url}/settings/harnesses/claude-native?host={chat.host_id}"
    for tab, destination, name in (
        ("skills", "skills", "outlines"),
        ("plugins", "plugins", "editing"),
        ("mcps", "connectors", "documents"),
    ):
        page.goto(f"{detail}&tab={tab}")
        expect(page).to_have_url(re.compile(rf"/settings/{destination}\?"))
        query = parse_qs(urlparse(page.url).query)
        assert query["host"] == [chat.host_id]
        assert query["harness"] in (["claude-native"], ["claude"])
        catalog = page.get_by_test_id(f"catalog-{tab}")
        if tab != "mcps":
            expect(catalog.locator('[data-host-id="studio"]')).to_have_count(0)
            _activate(catalog.get_by_test_id("catalog-filters"), touch)
        expect(catalog.get_by_test_id("catalog-host")).to_contain_text("Workbench")
        expect(catalog.get_by_test_id("catalog-host")).to_be_in_viewport()
        expect(catalog.get_by_test_id("catalog-harness")).to_contain_text("Claude")
        expect(catalog.get_by_test_id("catalog-source-codex")).to_have_count(0)
        row = catalog.get_by_test_id("catalog-source-claude").get_by_test_id(f"catalog-row-{name}")
        expect(row).to_be_visible()
        _capture(page, output_path, f"landing-{tab}")
        assert page.evaluate("document.documentElement.scrollWidth <= window.innerWidth")
        assert probes == []
        _activate(row, touch)
        if tab == "skills":
            expect(page.get_by_text("Synthetic outline instructions", exact=True)).to_be_visible()
        elif tab == "plugins":
            expect(page.get_by_test_id("catalog-row-proofread")).to_be_visible()
            _activate(page.get_by_role("tab", name=re.compile("^MCPs")), touch)
            disabled = page.get_by_test_id("catalog-row-disabled-tools")
            expect(disabled).to_be_visible()
            expect(disabled).not_to_have_role("button")
        else:
            expect(row.get_by_role("status")).to_contain_text("Needs auth")
            assert probes == [
                {"harness": "claude", "server": name, "source_id": "fixture-documents"}
            ]
        _capture(page, output_path, f"inventory-{tab}")

    _activate(page.get_by_test_id("catalog-host"), touch)
    _activate(page.get_by_role("menuitemradio", name="Limited", exact=True), touch)
    expect(page.get_by_test_id("catalog-harness")).to_contain_text("All harnesses")
    expect(page.get_by_test_id("catalog-row-documents")).to_have_count(0)
    expect(page.get_by_test_id("catalog-row-index")).to_have_count(0)
    expect(page.get_by_test_id("catalog-mcps")).to_contain_text("Couldn't load")
    assert len(probes) == 1
    _capture(page, output_path, "limited-inventory")


def _check_add_pages(page: Page, touch: bool, output_path: str) -> None:
    _activate(page.get_by_test_id("harness-add"), touch)
    catalog = page.get_by_role("dialog", name="Add harness")
    expect(catalog.get_by_text("Fixture ACP", exact=True)).to_be_visible()
    expect(catalog.get_by_text("Codex", exact=True)).to_be_visible()
    expect(catalog.get_by_text("Claude Code", exact=True)).to_be_visible()
    for harness in ("Codex", "Cursor", "Pi", "Fixture ACP", "Gemini CLI"):
        action = catalog.get_by_role("button", name=f"Set up {harness}", exact=True)
        expect(action).to_have_text("Set up")
    _capture(page, output_path, "add-catalog")
    search = catalog.get_by_role("searchbox")
    search.fill("FiXtUrE")
    expect(catalog.get_by_text("Fixture ACP", exact=True)).to_be_visible()
    expect(catalog.get_by_text("Codex", exact=True)).to_have_count(0)
    _capture(page, output_path, "add-search")
    # Keep enough matches to scroll even on desktop, with the filter still active.
    search.fill("E")
    dialog = page.locator('[role="dialog"]')
    original = catalog.evaluate_handle("el => el")
    gallery_url = page.url
    results = dialog.get_by_test_id("harness-add-list")
    scroll_positions = {}

    def assert_same_dialog() -> None:
        expect(page).to_have_url(gallery_url)
        # Include aria-hidden dialogs so an overlay cannot mask a stacked dialog.
        expect(dialog).to_have_count(1)
        assert dialog.evaluate("(el, original) => el === original", original)

    @contextmanager
    def setup_page(name: str, capture: str) -> Iterator[Locator]:
        action = catalog.get_by_role("button", name=name, exact=True)
        action.evaluate("el => el.scrollIntoView({block: 'start'})")
        saved_scroll = results.evaluate("el => el.scrollTop")
        assert saved_scroll > 0
        _activate(action, touch)
        header = dialog.locator('[data-slot="dialog-header"]')
        title = header.get_by_role("heading", name=name, exact=True)
        back = header.get_by_role("button", name="Back to harnesses")
        expect(title).to_be_in_viewport()
        expect(back).to_be_in_viewport()
        assert_same_dialog()
        assert_same_vertical_center(box(back), box(title))
        assert abs(box(header)["y"] - box(dialog)["y"]) <= 1
        expect(dialog.get_by_role("searchbox")).to_have_count(0)
        expect(results).to_be_hidden()
        yield dialog
        _capture(page, output_path, capture)
        _activate(back, touch)
        expect(search).to_have_value("E")
        expect(action).to_be_focused()
        assert_same_dialog()
        _capture(page, output_path, f"{capture}-back")
        expect(results).to_have_js_property("scrollTop", saved_scroll)
        expect(action).to_be_in_viewport()
        scroll_positions[name] = {
            "before": saved_scroll,
            "after": results.evaluate("el => el.scrollTop"),
        }

    with setup_page("Set up Codex", "setup") as setup:
        expect(setup).to_contain_text("Synthetic host")
        expect(setup.get_by_role("button", name="Install", exact=True)).to_be_enabled()
    with setup_page("Set up Gemini CLI", "acp-setup") as setup:
        expect(setup.get_by_role("textbox", name="Launch command")).to_have_value("gemini --acp")
        expect(setup.get_by_role("button", name="Copy registration command")).to_be_visible()
    with setup_page("Set up Fixture ACP", "registered-acp") as setup:
        expect(setup).to_contain_text("Synthetic host")
    with setup_page("Add custom ACP", "custom-acp") as setup:
        expect(setup.get_by_role("textbox", name="Launch command")).to_have_value("")

    _evidence(output_path, "catalog-scroll", scroll_positions)
    _activate(catalog.get_by_role("button", name="Close", exact=True), touch)
    expect(page.get_by_role("dialog")).to_have_count(0)


def test_harness_default_selector_persists_across_reload(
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
    expect(page.locator('[data-testid^="harness-default-"]')).to_have_count(0)
    _activate(defaults, touch)
    _activate(default_options.get_by_role("option", name="Qwen Code", exact=True), touch)
    expect(defaults).to_contain_text("Qwen")
    page.reload()
    expect(defaults).to_contain_text("Qwen Code")
    _capture(page, output_path, "saved-default")
