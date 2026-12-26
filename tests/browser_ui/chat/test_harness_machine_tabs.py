# Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
"""Settings → Harnesses shows one synthetic machine at a time under its own tab."""

import json
import re

import pytest
from playwright.sync_api import Locator, Page, Request, WebSocketRoute, expect

from tests._helpers.picker_routes import OWN_AGENTS
from tests.browser_ui.chat._geometry_helpers import box
from tests.browser_ui.chat.session_contract import ChatSessionContract, list_payload, model_option
from tests.browser_ui.chat.test_account_profiles import (
    IDENTITIES,
    OTHER_HOST,
    RESEARCH,
    _account_action,
    _account_path,
    _account_row,
    _host,
    _identity,
    _settings_routes,
)
from tests.browser_ui.chat.test_harness_settings_journeys import _activate
from tests.browser_ui.chat.test_unified_workspace import _capture

pytestmark = pytest.mark.timeout(90)

CODEX = "codex-native"
CLAUDE = "claude-native"
OFFLINE = "offline-machine"
LONG_NAME = "Workstation-" + "longname" * 6


@pytest.fixture(
    params=[
        pytest.param((touch, theme), id=f"{'phone' if touch else 'desktop'}-{theme}", marks=marks)
        for touch, marks in (
            (False, ()),
            (True, pytest.mark.browser_context_args(has_touch=True, is_mobile=True)),
        )
        for theme in ("light", "dark")
    ]
)
def touch(page: Page, request: pytest.FixtureRequest) -> bool:
    phone, theme = request.param
    page.set_default_timeout(8_000)
    page.set_viewport_size({"width": 390 if phone else 1440, "height": 844 if phone else 1000})
    page.emulate_media(color_scheme=theme, reduced_motion="reduce")
    page.add_init_script(f"localStorage.setItem('web-theme', {json.dumps(theme)})")
    return phone


def _tab(page: Page, name: str) -> Locator:
    return page.get_by_role("tab", name=re.compile(rf"^{re.escape(name)}\b"))


def _selected(page: Page, name: str) -> None:
    expect(_tab(page, name)).to_have_attribute("aria-selected", "true")
    expect(page.locator('[role="tab"][aria-selected="true"]')).to_have_count(1)


def _check_sticky_header(page: Page, output_path: str) -> None:
    """Scroll to the end and check that the header is flush, with nothing showing above it."""
    size = page.viewport_size
    assert size
    page.set_viewport_size({**size, "height": 560})
    tops = page.get_by_test_id("machine-tabs").evaluate(
        """tabs => {
          const styles = node => getComputedStyle(node);
          let header = tabs;
          while (styles(header).position !== 'sticky') header = header.parentElement;
          let pane = header;
          while (!/auto|scroll/.test(styles(pane).overflowY)) pane = pane.parentElement;
          pane.scrollTop = pane.scrollHeight;
          return {
            scrolled: pane.scrollTop,
            pane: pane.getBoundingClientRect().top,
            header: header.getBoundingClientRect().top,
          };
        }"""
    )
    _capture(page, output_path, "scrolled")
    assert tops["scrolled"] > 100, tops
    assert tops["header"] == pytest.approx(tops["pane"], abs=1), tops
    page.set_viewport_size(size)


def _machines(chat: ChatSessionContract) -> dict[str, dict]:
    """Desk and Lab are online, Attic is offline. Work is linked on Desk and Lab."""
    contract = chat.contract
    desk = _host(chat.host_id, "Desk", CODEX, CLAUDE, supports_accounts=True)
    lab = _host(OTHER_HOST, "Lab", CODEX, supports_accounts=True)
    attic = {
        **_host(OFFLINE, "Attic", CODEX, "qwen-native", supports_accounts=False),
        "status": "offline",
    }
    contract.json("/v1/hosts", {"hosts": [lab, attic, desk]})
    contract.json(
        "/v1/info",
        {
            "single_user": True,
            "features": {"harness_install": True},
            "installable_harnesses": [CODEX, CLAUDE],
        },
    )
    contract.json(OWN_AGENTS, list_payload([]))
    contract.json(
        IDENTITIES,
        {
            "identities": [
                _identity(
                    CODEX,
                    "Work",
                    {chat.host_id: None, OTHER_HOST: RESEARCH["id"], OFFLINE: None},
                    preferred=True,
                )
            ]
        },
    )
    model = model_option("fixture-model", display_name="Fixture model")
    for host in (desk, lab):
        host_id = host["host_id"]
        _settings_routes(contract, host_id, CODEX, model)
        for harness in (CODEX, CLAUDE):
            contract.json(_account_path(host_id, harness), {"accounts": []})
        contract.json(
            f"{_account_path(host_id, CLAUDE)}/default/check", {"signed_in": True}, method="POST"
        )
        # Codex has no login check of its own, so its page refreshes the machine's readiness.
        contract.json(
            f"/v1/hosts/{host_id}/harnesses/refresh",
            {"configured_harnesses": host["configured_harnesses"], "gateway_inference": {}},
            method="POST",
        )
    return {"desk": desk, "lab": lab, "attic": attic}


def test_tabs_separate_machines_and_keep_the_selection_in_the_url(
    page: Page, chat_session_contract: ChatSessionContract, touch: bool, output_path: str
) -> None:
    chat = chat_session_contract
    base = f"{chat.base_url}/settings/harnesses"
    _machines(chat)
    page.goto(base)
    # Attic sorts first but is offline, so the page opens on Desk.
    _selected(page, "Desk")
    expect(page).to_have_url(f"{base}?host={chat.host_id}")
    expect(page.get_by_role("tab")).to_have_text([re.compile(n) for n in ("Attic", "Desk", "Lab")])
    cards = page.locator('[data-testid^="harness-card-"]')
    expect(cards).to_have_count(2)
    panel = page.get_by_role("tabpanel")
    expect(panel.get_by_role("heading", name="Set up on Desk", exact=True)).to_be_visible()
    expect(panel).not_to_contain_text("Lab")
    expect(panel).not_to_contain_text("Attic")
    # Global defaults stay above the machine header.
    default = page.get_by_role("combobox", name="New sessions use")
    tabs = page.get_by_test_id("machine-tabs")
    assert box(default)["y"] + box(default)["height"] <= box(tabs)["y"]
    assert box(_tab(page, "Desk"))["height"] >= 44
    _capture(page, output_path, "online-machine")
    _check_sticky_header(page, output_path)
    expect(_tab(page, "Desk")).to_be_in_viewport(ratio=1)

    _activate(_tab(page, "Lab"), touch)
    _selected(page, "Lab")
    expect(page).to_have_url(f"{base}?host={OTHER_HOST}")
    expect(cards).to_have_count(1)
    expect(panel).not_to_contain_text("Desk")
    page.reload()
    _selected(page, "Lab")

    # The machine header stays in view after scrolling and on the harness page.
    _activate(page.get_by_test_id(f"harness-settings-{CODEX}"), touch)
    expect(page).to_have_url(f"{base}/{CODEX}?host={OTHER_HOST}")
    _selected(page, "Lab")
    expect(panel.get_by_role("heading", name="On Lab", exact=True)).to_be_visible()
    model = page.get_by_role("combobox", name="Default model")
    assert box(model)["y"] < box(tabs)["y"]
    _capture(page, output_path, "harness-detail")
    page.get_by_text("Arguments", exact=True).scroll_into_view_if_needed()
    expect(_tab(page, "Lab")).to_be_in_viewport(ratio=1)
    _activate(_tab(page, "Desk"), touch)
    expect(page).to_have_url(f"{base}/{CODEX}?host={chat.host_id}")
    _activate(page.get_by_role("link", name="Manage accounts", exact=True), touch)
    expect(page).to_have_url(f"{base}?host={chat.host_id}&harness={CODEX}")
    _selected(page, "Desk")
    expect(_tab(page, "Desk")).to_be_in_viewport(ratio=1)
    assert page.evaluate("document.documentElement.scrollWidth <= window.innerWidth")

    # Older account links keep their machine.
    page.goto(f"{chat.base_url}/settings/accounts?host={OTHER_HOST}&harness={CODEX}")
    expect(page).to_have_url(f"{base}?host={OTHER_HOST}&harness={CODEX}")
    _selected(page, "Lab")


def test_offline_removed_single_and_missing_machines(
    page: Page, chat_session_contract: ChatSessionContract, touch: bool, output_path: str
) -> None:
    chat = chat_session_contract
    machines = _machines(chat)
    base = f"{chat.base_url}/settings/harnesses"
    page.goto(base)
    _activate(_tab(page, "Attic"), touch)
    _selected(page, "Attic")
    panel = page.get_by_role("tabpanel")
    expect(panel.get_by_test_id("harness-offline")).to_contain_text("Attic is offline.")
    expect(panel.get_by_test_id("harness-card-qwen-native")).to_contain_text("Last known:")
    row = _account_row(page, "Work")
    expect(row).to_contain_text("Offline")
    expect(
        panel.get_by_role("button", name=re.compile("Add|Sign in|Set up|Update"))
    ).to_have_count(0)
    expect(panel.get_by_role("link")).to_have_text(["Open in Hosts"])
    _capture(page, output_path, "offline-machine")
    _activate(row.get_by_role("button", name="Actions for Work", exact=True), touch)
    expect(page.get_by_role("menuitem")).to_have_text(["Rename", "Unlink"])
    page.keyboard.press("Escape")

    chat.contract.json("/v1/hosts", {"hosts": [machines["lab"]]})
    page.goto(f"{base}?host={OFFLINE}")
    expect(page.get_by_test_id("harness-no-host")).to_contain_text("unavailable")
    expect(page.locator('[role="tab"][aria-selected="true"]')).to_have_count(0)
    _activate(_tab(page, "Lab"), touch)
    _selected(page, "Lab")
    expect(page.get_by_role("tab")).to_have_count(1)
    _capture(page, output_path, "single-machine")

    chat.contract.json("/v1/hosts", {"hosts": []})
    page.goto(base)
    expect(page.get_by_test_id("harness-no-host")).to_contain_text("No machines yet.")
    expect(page.get_by_role("tab")).to_have_count(0)
    removed = page.get_by_role("region", name="Accounts from removed machines")
    expect(removed).to_contain_text("Work")
    expect(removed.get_by_role("button", name=re.compile("Sign in"))).to_have_count(0)
    _capture(page, output_path, "no-machines")


def test_many_long_machine_names_scroll_without_hiding_the_selection(
    page: Page, chat_session_contract: ChatSessionContract, touch: bool, output_path: str
) -> None:
    chat = chat_session_contract
    _machines(chat)
    names = [LONG_NAME, *(f"Desk {index}" for index in range(1, 17))]
    hosts = [
        _host(f"machine-{index}", name, CODEX, supports_accounts=True)
        for index, name in enumerate(names)
    ]
    chat.contract.json("/v1/hosts", {"hosts": hosts})
    for host in hosts:
        chat.contract.json(_account_path(host["host_id"], CODEX), {"accounts": []})
    page.goto(f"{chat.base_url}/settings/harnesses?host=machine-16")
    _selected(page, "Desk 16")
    expect(_tab(page, "Desk 16")).to_be_in_viewport(ratio=1)
    _capture(page, output_path, "many-machines")
    long_tab = page.get_by_test_id("machine-tab-machine-0")
    _activate(long_tab, touch)
    expect(long_tab).to_have_attribute("aria-selected", "true")
    expect(long_tab).to_be_in_viewport(ratio=1)
    assert page.evaluate("document.documentElement.scrollWidth <= window.innerWidth")
    _capture(page, output_path, "long-name")
    # Add account goes straight to this machine without a machine choice.
    _activate(page.get_by_role("button", name="Add account", exact=True), touch)
    dialog = page.get_by_role("dialog", name="Add account", exact=True)
    expect(dialog).to_contain_text(LONG_NAME)
    expect(dialog.get_by_role("textbox", name="Name", exact=True)).to_be_in_viewport()


def test_sign_in_stays_on_the_selected_machine(
    page: Page, chat_session_contract: ChatSessionContract, touch: bool, output_path: str
) -> None:
    chat = chat_session_contract
    contract = chat.contract
    _machines(chat)
    profile = {**RESEARCH, "signed_in": False}
    lab_accounts = _account_path(OTHER_HOST, CODEX)
    contract.json(lab_accounts, lambda _: {"accounts": [profile]})
    checks: list[str] = []
    logins: list[str] = []

    def check(request: Request) -> dict:
        checks.append(request.url)
        profile["signed_in"] = True
        return {"signed_in": True}

    def login(socket: WebSocketRoute) -> None:
        logins.append(socket.url)
        socket.on_message(lambda _: None)

    contract.json(f"{lab_accounts}/{RESEARCH['id']}/check", check, method="POST")
    # Only Lab's login is served. The strict contract rejects a socket to Desk.
    contract.websocket(f"**/v1/hosts/{OTHER_HOST}/harnesses/codex/login*", login)

    base = f"{chat.base_url}/settings/harnesses"
    page.goto(f"{base}?host={chat.host_id}")
    expect(_account_row(page, "Work")).to_contain_text("Signed in")
    _activate(_tab(page, "Lab"), touch)
    row = _account_row(page, "Work")
    expect(row).to_contain_text("Not signed in")
    _activate(row.get_by_role("button", name="Sign in to Work", exact=True), touch)
    dialog = page.get_by_role("dialog", name="Sign in to Work", exact=True)
    expect(dialog).to_contain_text("Sign in on Lab only.")
    expect(dialog.get_by_test_id("terminal-view")).to_have_attribute("data-state", "connected")
    assert len(logins) == 1
    assert f"account_id={RESEARCH['id']}" in logins[0]
    _capture(page, output_path, "sign-in")

    # A machine change underneath an open dialog closes it and never retargets it.
    page.evaluate(
        """url => {
            history.replaceState(history.state, '', url);
            dispatchEvent(new PopStateEvent('popstate', { state: history.state }));
        }""",
        f"/settings/harnesses?host={chat.host_id}",
    )
    expect(dialog).to_have_count(0)
    _selected(page, "Desk")
    assert len(logins) == 1

    _activate(_tab(page, "Lab"), touch)
    _account_action(page, "Work", "Check sign-in", touch)
    expect(row).to_contain_text("Signed in")
    assert len(checks) == 1
    _activate(_tab(page, "Desk"), touch)
    expect(_account_row(page, "Work").get_by_text("Signed in", exact=True)).to_be_visible()
