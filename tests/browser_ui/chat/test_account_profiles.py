# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
# Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
"""Manage subscription identities and switch host-local profiles on synthetic machines."""

import json
import re
import time
from contextlib import contextmanager
from email.utils import formatdate
from functools import partial
from itertools import pairwise
from urllib.parse import parse_qs, urlparse

import pytest
from playwright.sync_api import Browser, Locator, Page, Request, Route, WebSocketRoute, expect

from tests._helpers.picker_routes import OWN_AGENTS
from tests.browser_ui.chat._geometry_helpers import TOLERANCE, box
from tests.browser_ui.chat.session_contract import (
    ChatSessionContract,
    chat_session_handle,
    list_payload,
    model_option,
)
from tests.browser_ui.chat.test_harness_settings_journeys import _activate
from tests.browser_ui.chat.test_native_start_picker import _open_picker, _picker_routes
from tests.browser_ui.chat.test_unified_workspace import (
    WorkspaceJourney,
    _admission_payload,
    _capture,
)
from tests.browser_ui.chat.test_unified_workspace import workspace_journey as workspace_journey
from tests.browser_ui.conftest import BrowserContract, browser_contract_handle

RESEARCH = {"id": "a" * 32, "name": "Research"}
REVIEW = {"id": "b" * 32, "name": "Review"}
LEGACY_HOST = "legacy-host"
OTHER_HOST = "other-personal-machine"
REMOTE = {"id": "c" * 32, "name": "Lab"}
IDENTITIES = "/v1/harness-identities"
MACHINE = "Studio"


def _identity(
    harness: str, name: str, profiles: dict[str, str | None], *, preferred: bool = False
) -> dict:
    return {
        "id": "1" * 32 if harness == "codex-native" else "2" * 32,
        "harness": harness,
        "name": name,
        "preferred": preferred,
        "profiles": [
            {"host_id": host, "account_id": account} for host, account in profiles.items()
        ],
    }


@pytest.fixture(
    params=[
        pytest.param((False, "light"), id="desktop-light"),
        *[
            pytest.param(
                (True, theme),
                id=f"phone-{theme}",
                marks=pytest.mark.browser_context_args(has_touch=True, is_mobile=True),
            )
            for theme in ("light", "dark")
        ],
    ]
)
def preview_appearance(page: Page, request: pytest.FixtureRequest) -> bool:
    touch, theme = request.param
    page.set_default_timeout(8_000)
    page.set_viewport_size({"width": 390 if touch else 1440, "height": 844 if touch else 1000})
    page.emulate_media(color_scheme=theme, reduced_motion="reduce")
    page.add_init_script(f"localStorage.setItem('web-theme', {json.dumps(theme)})")
    return touch


def _request_body(request: Request) -> dict:
    body = request.post_data_json
    assert isinstance(body, dict)
    return body


def _account_path(host_id: str, harness: str) -> str:
    return f"/v1/hosts/{host_id}/harnesses/{harness}/accounts"


def _host(host_id: str, name: str, *harnesses: str, supports_accounts: bool) -> dict:
    return {
        "host_id": host_id,
        "name": name,
        "owner": "local",
        "status": "online",
        "harness_accounts": supports_accounts,
        "configured_harnesses": dict.fromkeys(harnesses, True),
        "login_harnesses": [harness.removesuffix("-native") for harness in harnesses],
    }


def _settings_routes(contract: BrowserContract, host_id: str, harness: str, *models: dict) -> None:
    host_api = f"/v1/hosts/{host_id}"
    harness_api = f"{host_api}/harnesses/{harness}"
    slug = harness.removesuffix("-native")
    contract.json(f"{harness_api}/version", {"version": "2.0.0"})
    contract.json(f"{harness_api}/model-options", {"models": list(models), "routable_models": []})
    contract.json(
        f"{harness_api}/startup",
        {
            "command": slug,
            "command_source": "default",
            "resolved_path": f"/fixture/bin/{slug}",
            "arg_count": 0,
        },
    )
    contract.json(f"{host_api}/mcp-servers", {"mcp_servers": []})
    contract.json(f"{host_api}/plugins", {"plugins": []})


def _login_step(contract: BrowserContract, slug: str) -> None:
    harness = f"{slug}-native"
    step = {
        "kind": "auth",
        "title": f"Connect {slug.title()}",
        "action": "command",
        "command": f"{slug} login",
        "login_harness": slug,
        "status_key": "authed",
    }
    contract.json("/v1/harnesses", {"data": [], "setup_steps": {harness: [step]}})


def _account_star(page: Page, name: str) -> Locator:
    return page.get_by_role("button", name=f"Preferred for new chats: {name}", exact=True)


def _account_row(page: Page, name: str) -> Locator:
    return page.locator("li[data-account-row]").filter(has=page.get_by_text(name, exact=True))


def _account_action(page: Page, name: str, action: str, touch: bool) -> None:
    _activate(page.get_by_role("button", name=f"Actions for {name}", exact=True), touch)
    _activate(page.get_by_role("menuitem", name=action, exact=True), touch)


@pytest.mark.parametrize("account_id", [None, RESEARCH["id"]], ids=["default", "named"])
def test_harness_card_sign_out_is_confirmed_per_machine(
    page: Page,
    chat_session_contract: ChatSessionContract,
    preview_appearance: bool,
    account_id: str | None,
) -> None:
    chat = chat_session_contract
    contract = chat.contract
    touch = preview_appearance
    harness = "codex-native"
    desk = _host(chat.host_id, "Desk", harness, supports_accounts=True)
    desk["configured_harnesses"]["qwen-native"] = "binary-missing"
    lab = _host(OTHER_HOST, "Lab", harness, "qwen-native", supports_accounts=True)
    contract.json("/v1/hosts", {"hosts": [desk, lab]})
    contract.json("/v1/info", {"single_user": True, "features": {"harness_install": True}})
    contract.json(OWN_AGENTS, list_payload([]))
    identity = _identity(
        harness, "Work", {chat.host_id: account_id, OTHER_HOST: None}, preferred=True
    )
    contract.json(IDENTITIES, {"identities": [identity]})
    accounts = _account_path(chat.host_id, harness)
    profile = {**RESEARCH, "signed_in": True}
    contract.json(accounts, {"accounts": [profile] if account_id else []})
    contract.json(_account_path(OTHER_HOST, harness), {"accounts": []})
    requests: list[dict] = []

    def logout(request: Request) -> dict:
        requests.append(_request_body(request))
        if account_id is None:
            desk["configured_harnesses"][harness] = "needs-auth"
        else:
            profile["signed_in"] = False
        return {"signed_in": False}

    contract.json(f"{accounts}/{account_id or 'default'}/logout", logout, method="POST")
    query = f"?host={chat.host_id}&harness={harness}"
    page.goto(f"{chat.base_url}/settings/accounts{query}")
    expect(page).to_have_url(f"{chat.base_url}/settings/harnesses{query}")
    card = page.get_by_test_id(f"harness-card-{harness}")
    expect(card).to_have_count(1)
    expect(card.locator("li[data-host-id]")).to_have_count(2)
    # Qwen exists only on the other machine.
    qwen = page.get_by_test_id("harness-card-qwen-native")
    expect(qwen).to_have_count(1)
    expect(qwen.get_by_role("button", name="Set up Qwen Code on Desk", exact=True)).to_be_enabled()
    expect(page.locator('[data-testid^="harness-card-"]')).to_have_count(2)
    expect(card.get_by_role("button", name="Add account", exact=True)).to_be_visible()
    row = card.locator("li[data-account-row]").filter(has=page.get_by_text("Work", exact=True))
    expect(row).to_have_count(1)
    expect(row.get_by_label("Desk · Signed in", exact=True)).to_be_visible()
    other = row.get_by_label("Lab · Signed in", exact=True)
    expect(other).to_be_visible()
    confirm = page.get_by_role("alertdialog", name="Sign out of Work?", exact=True)
    _account_action(page, "Work", "Sign out on Desk", touch)
    expect(confirm).to_contain_text("Desk")
    if account_id is None:
        expect(confirm).to_contain_text("outside Triune")
    else:
        expect(confirm).not_to_contain_text("outside Triune")
    _activate(confirm.get_by_role("button", name="Cancel", exact=True), touch)
    expect(confirm).to_be_hidden()
    expect(row.get_by_label("Desk · Signed in", exact=True)).to_be_visible()
    assert requests == []
    _account_action(page, "Work", "Sign out on Desk", touch)
    _activate(confirm.get_by_role("button", name="Sign out", exact=True), touch)
    expect(confirm).to_be_hidden()
    expect(
        row.get_by_role("button", name="Desk · Not signed in · Sign in", exact=True)
    ).to_be_visible()
    expect(other).to_be_visible()
    expect(_account_star(page, "Work")).to_have_attribute("aria-pressed", "true")
    assert requests == [{"confirm": True}]


@pytest.mark.parametrize("harness", ["codex-native", "claude-native"])
def test_settings_manage_profiles_on_the_selected_personal_host(
    page: Page,
    chat_session_contract: ChatSessionContract,
    preview_appearance: bool,
    output_path: str,
    harness: str,
    record_property,
) -> None:
    chat = chat_session_contract
    chat.harness = harness
    contract = chat.contract
    touch = preview_appearance
    contract.json("/v1/info", {"single_user": True, "features": {"harness_install": True}})
    contract.json(OWN_AGENTS, list_payload([]))
    contract.json("/v1/skills", {"skills": []})
    sibling = "claude-native" if harness == "codex-native" else "codex-native"
    other = _host(OTHER_HOST, "Lab machine", harness, sibling, supports_accounts=True)
    personal = _host(chat.host_id, "Personal machine", harness, sibling, supports_accounts=True)
    contract.json(
        "/v1/hosts",
        {
            "hosts": [
                personal,
                other,
                _host(LEGACY_HOST, "Older machine", harness, supports_accounts=False),
            ]
        },
    )
    slug = harness.removesuffix("-native")
    model = model_option("fixture-model", display_name="Fixture model")
    for host_id in (chat.host_id, LEGACY_HOST):
        _settings_routes(contract, host_id, harness, model)

    identity = _identity(harness, RESEARCH["name"], {chat.host_id: RESEARCH["id"]})
    identity_path = f"{IDENTITIES}/{identity['id']}"
    writing = _identity(sibling, "Writing", {chat.host_id: None})
    metadata: dict[str, list[dict]] = {"identities": [writing]}
    for host_id in (chat.host_id, OTHER_HOST):
        contract.json(_account_path(host_id, sibling), {"accounts": []})
        contract.json(
            f"{_account_path(host_id, 'claude-native')}/default/check",
            {"signed_in": True},
            method="POST",
        )
    contract.json(
        f"/v1/hosts/{chat.host_id}/harnesses/refresh",
        {"configured_harnesses": personal["configured_harnesses"]},
        method="POST",
    )
    _settings_routes(contract, chat.host_id, sibling, model)
    changes: list[dict] = []

    def register(request: Request) -> dict:
        changes.append(_request_body(request))
        metadata["identities"].append(identity)
        return metadata

    def link(request: Request) -> dict:
        profile = _request_body(request)
        changes.append(profile)
        identity["profiles"].append(profile)
        return metadata

    def update(request: Request) -> dict:
        patch = _request_body(request)
        changes.append(patch)
        identity.update(patch)
        return metadata

    def unlink(request: Request) -> dict:
        host_id = urlparse(request.url).path.rsplit("/", 1)[1]
        identity["profiles"] = [
            profile for profile in identity["profiles"] if profile["host_id"] != host_id
        ]
        if not identity["profiles"]:
            metadata["identities"].remove(identity)
        return metadata

    contract.json(IDENTITIES, metadata)
    contract.json(IDENTITIES, register, method="POST")
    contract.json(identity_path, update, method="PATCH")
    contract.json(f"{identity_path}/profiles", link, method="POST")
    for host_id in (chat.host_id, OTHER_HOST):
        contract.json(f"{identity_path}/profiles/{host_id}", unlink, method="DELETE")
    lab_path = _account_path(OTHER_HOST, harness)
    lab_profile = REMOTE.copy()
    contract.json(lab_path, lambda _: {"accounts": [lab_profile]})

    def check_lab(_: Request) -> dict:
        lab_profile["signed_in"] = True
        return {"signed_in": True}

    contract.json(f"{lab_path}/{REMOTE['id']}/check", check_lab, method="POST")
    profiles: dict[str, dict] = {REVIEW["id"]: REVIEW}
    created: list[dict] = []
    removed: list[str] = []
    account_path = _account_path(chat.host_id, harness)
    contract.json(account_path, lambda _: {"accounts": list(profiles.values())})

    def create(request: Request) -> dict:
        body = _request_body(request)
        created.append(body)
        profile = {**body, "id": RESEARCH["id"], "signed_in": None}
        profiles[RESEARCH["id"]] = profile
        return profile

    def remove(route: Route) -> None:
        if route.request.method != "DELETE":
            route.fallback()
            return
        account_id = urlparse(route.request.url).path.rsplit("/", 1)[1]
        removed.append(account_id)
        del profiles[account_id]
        route.fulfill(status=204)

    checks: list[str | None] = []

    def check(request: Request) -> dict:
        checks.append(request.post_data)
        profiles[RESEARCH["id"]] = {**RESEARCH, "signed_in": True}
        return {"signed_in": True}

    contract.json(f"{account_path}/{RESEARCH['id']}/check", check, method="POST")
    contract.json(account_path, create, method="POST", status=201)
    contract.route(f"{chat.base_url}{account_path}/{RESEARCH['id']}", remove)
    login_path = f"/v1/hosts/{chat.host_id}/harnesses/{slug}/login"
    login_queries: list[dict[str, list[str]]] = []
    device_url = "https://auth.openai.com/codex/device"

    def simulate_login(socket: WebSocketRoute) -> None:
        login_queries.append(parse_qs(urlparse(socket.url).query))
        if slug == "codex" and len(login_queries) == 1:
            socket.send(f"{device_url}\r\n2. Enter this one-time code\r\nFAKE-CODE\r\n".encode())
        socket.on_message(lambda _: None)

    login_origin = chat.base_url.replace("http://", "ws://", 1)
    contract.websocket(re.compile(rf"^{re.escape(login_origin + login_path)}\?"), simulate_login)
    lab_logins: list[dict[str, list[str]]] = []

    def simulate_lab_login(socket: WebSocketRoute) -> None:
        lab_logins.append(parse_qs(urlparse(socket.url).query))
        socket.on_message(lambda _: None)

    contract.websocket(f"**/v1/hosts/{OTHER_HOST}/harnesses/{slug}/login*", simulate_lab_login)

    page.goto(f"{chat.base_url}/settings/harnesses?host={chat.host_id}")
    detail = page.get_by_test_id(f"harness-settings-{harness}")
    overview = page.get_by_test_id(f"harness-card-{harness}")
    sibling_card = page.get_by_test_id(f"harness-card-{sibling}")
    expect(overview).to_have_count(1)
    expect(sibling_card).to_have_count(1)
    expect(page.get_by_role("link", name="Accounts", exact=True)).to_have_count(0)
    expect(overview.get_by_role("combobox")).to_have_count(0)
    expect(overview.get_by_test_id("accounts-machine")).to_have_count(0)
    expect(overview.get_by_test_id("accounts-harness")).to_have_count(0)
    writing_row = _account_row(page, "Writing")
    expect(sibling_card.get_by_text("Writing", exact=True)).to_have_count(1)
    expect(overview.get_by_text("Writing", exact=True)).to_have_count(0)
    expect(writing_row.get_by_role("button", name="Writing", exact=True)).to_have_count(0)
    expect(overview.get_by_text(re.compile("Machine login|Local only|Details"))).to_have_count(0)
    expect(overview.locator('[aria-label*="Details"]')).to_have_count(0)
    signed_in = "Personal machine · Signed in"
    unlinked = "Lab machine · Not linked · Link"
    status = writing_row.get_by_label(signed_in, exact=True)
    expect(status).to_be_visible()
    expect(status).not_to_have_css("cursor", "pointer")
    expect(writing_row.get_by_role("button", name=signed_in, exact=True)).to_have_count(0)
    expect(writing_row.get_by_role("button", name=unlinked, exact=True)).to_be_visible()
    standalone_lab = _account_row(page, REMOTE["name"])
    expect(overview.get_by_text(REMOTE["name"], exact=True)).to_be_visible()
    machine_name = f"{slug.title()} Personal"
    personal_row = _account_row(page, machine_name).filter(
        has=page.get_by_label(signed_in, exact=True)
    )
    default_star = personal_row.get_by_role("button", name=re.compile("^Preferred for new chats:"))
    expect(page.get_by_text("Default", exact=True)).to_have_count(0)
    expect(default_star).to_have_attribute("aria-pressed", "false")
    expect(page.get_by_text(REVIEW["name"], exact=True)).to_be_visible()
    add = overview.get_by_role("button", name="Add account", exact=True)
    expect(add).to_have_count(1)
    add.scroll_into_view_if_needed()
    expect(add).to_be_in_viewport()
    assert page.evaluate("document.documentElement.scrollWidth <= window.innerWidth")
    _capture(page, output_path, "accounts-all")
    _activate(add, touch)
    add_dialog = page.get_by_role("dialog", name="Add account", exact=True)
    expect(add_dialog.get_by_role("button", name="Lab machine", exact=True)).to_be_visible()
    _capture(page, output_path, "machines")
    _activate(add_dialog.get_by_role("button", name="Personal machine", exact=True), touch)
    name = add_dialog.get_by_role("textbox", name="Name", exact=True)
    submit = add_dialog.get_by_role("button", name="Add account", exact=True)
    expect(submit).to_be_enabled()
    expect(name).to_have_attribute("placeholder", f"{slug.title()} Work")
    name.fill("Temporary nickname")
    name.fill(RESEARCH["name"])
    _activate(submit, touch)
    expect(add_dialog).to_have_count(0)
    sign_in_name = f"Sign in to {RESEARCH['name']}"
    sign_in = page.get_by_role("dialog", name=sign_in_name, exact=True)
    terminal = sign_in.get_by_test_id("terminal-view")
    expect(terminal).to_have_attribute("data-state", "connected")
    expect(terminal).to_be_hidden()
    cancel = sign_in.get_by_role("button", name="Cancel", exact=True)
    expect(cancel).to_be_in_viewport()
    guidance = sign_in.get_by_role("link")
    if slug == "codex":
        expect(guidance).to_have_attribute("href", device_url)
        expect(sign_in.locator("code")).to_have_text("FAKE-CODE")
        expect(guidance).to_be_in_viewport()
        _capture(page, output_path, "guided-sign-in")
    _activate(sign_in.get_by_role("button", name="Show terminal", exact=True), touch)
    expect(terminal).to_be_visible()
    if slug == "codex":
        assert box(guidance)["y"] < box(terminal)["y"]
    _activate(sign_in.get_by_role("button", name="Hide terminal", exact=True), touch)
    expect(terminal).to_be_hidden()
    expect(terminal).to_have_attribute("data-state", "connected")
    assert len(login_queries) == 1
    _activate(cancel, touch)
    expect(sign_in).to_have_count(0)
    assert created == [{"name": RESEARCH["name"]}]
    assert changes == [
        {
            "name": RESEARCH["name"],
            "harness": harness,
            "host_id": chat.host_id,
            "account_id": RESEARCH["id"],
        }
    ]
    research = _account_row(page, RESEARCH["name"])
    actions = research.get_by_role("button", name="Actions for Research", exact=True)
    expect(
        research.get_by_role("button", name=re.compile("Check sign-in|Sign in again"))
    ).to_have_count(0)
    assert checks == []
    _account_action(page, "Research", "Check sign-in", touch)
    sign_in_chip = research.get_by_label(signed_in, exact=True)
    expect(sign_in_chip).to_be_visible()
    assert checks == [None]
    star = _account_star(page, RESEARCH["name"])
    _activate(star, touch)
    expect(star).to_have_attribute("aria-pressed", "true")
    expect(default_star).to_have_attribute("aria-pressed", "false")
    assert changes[-1] == {"preferred": True}
    _capture(page, output_path, "settings-accounts")

    _account_action(page, "Research", "Sign in again", touch)
    expect(terminal).to_have_attribute("data-state", "connected")
    assert [query["account_id"] for query in login_queries] == [[RESEARCH["id"]]] * 2
    expect(guidance).to_have_count(0)
    _activate(sign_in.get_by_role("button", name="Close", exact=True), touch)
    expect(sign_in).to_have_count(0)

    _activate(research.get_by_role("button", name=unlinked, exact=True), touch)
    dialog = page.get_by_role("dialog")
    _activate(dialog.get_by_test_id("accounts-profile"), touch)
    _activate(page.get_by_role("menuitemradio", name=REMOTE["name"], exact=True), touch)
    _activate(dialog.get_by_role("button", name="Link profile", exact=True), touch)
    expect(dialog).to_be_hidden()
    assert changes[-1] == {"host_id": OTHER_HOST, "account_id": REMOTE["id"]}
    expect(standalone_lab).to_have_count(0)
    expect(research).to_have_count(1)
    expect(research.get_by_text(RESEARCH["name"], exact=True)).to_have_count(1)
    expect(sign_in_chip).to_be_visible()
    expect(star).to_have_attribute("aria-pressed", "true")
    lab_chip = research.get_by_role(
        "button", name="Lab machine · Sign-in unknown · Sign in", exact=True
    )
    expect(lab_chip).to_be_visible()
    assert not lab_logins
    _capture(page, output_path, "linked")
    if touch:
        # A locator tap can scroll and retry around a tooltip covering the overflow button.
        panes = page.locator(".settings-panes")
        before_scroll = panes.evaluate("el => el.scrollTop")
        trigger = box(actions)
        page.touchscreen.tap(
            trigger["x"] + trigger["width"] / 2, trigger["y"] + trigger["height"] / 2
        )
    else:
        actions.click()
    for item in (
        "Check sign-in on Personal machine",
        "Check sign-in on Lab machine",
        "Sign in again on Personal machine",
        "Unlink from Lab machine",
    ):
        expect(page.get_by_role("menuitem", name=item, exact=True)).to_be_visible()
    _capture(page, output_path, "linked-actions")
    if touch:
        after_scroll = panes.evaluate("el => el.scrollTop")
        # The modal menu hides the background trigger from role queries while open.
        after_y = box(research.locator('button[aria-label="Actions for Research"]'))["y"]
        record_property(
            "account_menu",
            json.dumps({"scrollTop": [before_scroll, after_scroll], "y": [trigger["y"], after_y]}),
        )
        assert after_scroll == pytest.approx(before_scroll, abs=TOLERANCE)
        assert after_y == pytest.approx(trigger["y"], abs=TOLERANCE)
    page.keyboard.press("Escape")
    expect(page.get_by_role("menu")).to_be_hidden()
    _activate(lab_chip, touch)
    expect(terminal).to_have_attribute("data-state", "connected")
    assert [query["account_id"] for query in lab_logins] == [[REMOTE["id"]]]
    _activate(cancel, touch)
    expect(sign_in).to_be_hidden()
    _account_action(page, "Research", "Check sign-in on Lab machine", touch)
    expect(research.get_by_label("Lab machine · Signed in", exact=True)).to_be_visible()
    expect(sign_in_chip).to_be_visible()
    if touch:
        _account_action(page, "Research", "Sign in again on Lab machine", touch)
    else:
        actions.press("Enter")
        target = page.get_by_role("menuitem", name="Sign in again on Lab machine", exact=True)
        expect(target).to_be_visible()
        page.keyboard.press("Home")
        for _ in range(page.get_by_role("menuitem").count()):
            if target.evaluate("item => item === document.activeElement"):
                break
            page.keyboard.press("ArrowDown")
        expect(target).to_be_focused()
        _capture(page, output_path, "keyboard-actions")
        page.keyboard.press("Enter")
    expect(terminal).to_have_attribute("data-state", "connected")
    assert [query["account_id"] for query in lab_logins] == [[REMOTE["id"]]] * 2
    assert len(login_queries) == 2
    assert checks == [None]
    _activate(sign_in.get_by_role("button", name="Close", exact=True), touch)
    expect(sign_in).to_be_hidden()
    other.update(status="offline", harness_accounts=False)
    page.reload()
    expect(research).to_contain_text("Lab machine")
    expect(research).to_contain_text("Offline")
    expect(star).to_be_visible()
    expect(lab_chip).to_have_count(0)
    expect(sign_in_chip).to_be_visible()
    _capture(page, output_path, "offline")

    personal.update(status="offline", harness_accounts=False)
    page.reload()
    expect(research).to_contain_text("Offline")
    expect(research.get_by_role("button", name=re.compile("Sign in|Link"))).to_have_count(0)
    expect(add).to_be_disabled()
    _activate(actions, touch)
    expect(
        page.get_by_role("menuitem", name=re.compile("sign in|sign-in|sign out", re.I))
    ).to_have_count(0)
    _activate(page.get_by_role("menuitem", name="Rename", exact=True), touch)
    dialog.get_by_role("textbox", name="Name", exact=True).fill("Shared")
    _activate(dialog.get_by_role("button", name="Save", exact=True), touch)
    expect(_account_star(page, "Shared")).to_have_attribute("aria-pressed", "true")
    assert changes[-1] == {"name": "Shared"}
    _capture(page, output_path, "all-offline")
    personal.update(status="online", harness_accounts=True)
    page.reload()
    shared_star = _account_star(page, "Shared")
    _activate(shared_star, touch)
    expect(shared_star).to_have_attribute("aria-pressed", "false")
    assert changes[-1] == {"preferred": False}
    _account_action(page, "Shared", "Unlink from Personal machine", touch)
    _activate(page.get_by_role("button", name="Unlink profile", exact=True), touch)
    remove_action = page.get_by_role("button", name="Actions for Research", exact=True)
    expect(remove_action).to_be_visible()
    assert identity["profiles"] == [{"host_id": OTHER_HOST, "account_id": REMOTE["id"]}]
    assert removed == []
    _account_action(page, "Research", "Remove", touch)
    confirmation = page.get_by_role("alertdialog", name=f"Remove {RESEARCH['name']}?", exact=True)
    _activate(confirmation.get_by_role("button", name="Cancel", exact=True), touch)
    expect(remove_action).to_be_visible()
    assert removed == []
    _account_action(page, "Research", "Remove", touch)
    _activate(confirmation.get_by_role("button", name="Remove account", exact=True), touch)
    expect(remove_action).to_have_count(0)
    expect(_account_star(page, machine_name)).to_have_attribute("aria-pressed", "false")
    expect(page.get_by_text(REVIEW["name"], exact=True)).to_be_visible()
    assert removed == [RESEARCH["id"]]

    page.goto(f"{chat.base_url}/settings/harnesses?host={LEGACY_HOST}")
    _activate(detail, touch)
    expect(page.get_by_test_id("harness-host-select")).to_contain_text("Older machine")
    expect(page.get_by_role("combobox", name="Default model", exact=True)).to_be_visible()
    expect(page.get_by_role("link", name="Manage accounts")).to_have_count(0)

    # The last linked machine has disappeared from the host list entirely.
    contract.json("/v1/hosts", {"hosts": []})
    page.goto(f"{chat.base_url}/settings/accounts?harness={harness}")
    expect(page).to_have_url(f"{chat.base_url}/settings/harnesses?harness={harness}")
    expect(_account_row(page, "Shared")).to_contain_text("Unavailable")
    expect(
        _account_row(page, "Shared").get_by_role(
            "button", name=re.compile("Sign in|Check sign-in")
        )
    ).to_have_count(0)
    _capture(page, output_path, "missing-machine")
    _account_action(page, "Shared", "Unlink", touch)
    _activate(page.get_by_role("button", name="Unlink profile", exact=True), touch)
    expect(page.get_by_role("alertdialog")).to_be_hidden()
    expect(shared_star).to_have_count(0)
    assert metadata == {"identities": [writing]}
    assert removed == [RESEARCH["id"]]

    contract.json("/v1/hosts", {"hosts": [personal]})
    identity = _identity(harness, MACHINE, {chat.host_id: None})
    page.goto(f"{chat.base_url}/settings/accounts?host={chat.host_id}&harness={harness}")
    _activate(page.get_by_role("button", name=f"Actions for {machine_name}", exact=True), touch)
    expect(page.get_by_role("menuitem", name="Remove", exact=True)).to_have_count(0)
    _activate(page.get_by_role("menuitem", name="Rename", exact=True), touch)
    dialog.get_by_role("textbox", name="Name", exact=True).fill(MACHINE)
    _activate(dialog.get_by_role("button", name="Save", exact=True), touch)
    expect(_account_star(page, MACHINE)).to_be_visible()
    assert changes[-1] == {
        "host_id": chat.host_id,
        "harness": harness,
        "name": MACHINE,
        "account_id": None,
    }
    assert len(created) == 1
    assert len(login_queries) == 2


@pytest.mark.browser_context_args(has_touch=True, is_mobile=True)
def test_phone_can_choose_last_machine_for_new_account(
    page: Page, chat_session_contract: ChatSessionContract, output_path: str
) -> None:
    chat = chat_session_contract
    page.set_viewport_size({"width": 375, "height": 667})
    page.emulate_media(reduced_motion="reduce")
    hosts = [
        _host(f"desk-{index}", f"Desk {index}", "codex-native", supports_accounts=True)
        for index in range(1, 17)
    ]
    chat.contract.json("/v1/hosts", {"hosts": hosts})
    for host in hosts:
        for harness in ("codex-native", "claude-native"):
            chat.contract.json(_account_path(host["host_id"], harness), {"accounts": []})
    page.goto(f"{chat.base_url}/settings/accounts")
    expect(page).to_have_url(f"{chat.base_url}/settings/harnesses")
    machine_rows = _account_row(page, "Codex Personal")
    expect(machine_rows).to_have_count(len(hosts))
    expect(
        machine_rows.filter(has=page.get_by_label("Desk 16 · Signed in", exact=True))
    ).to_have_count(1)
    page.get_by_role("button", name="Add account", exact=True).tap()
    dialog = page.get_by_role("dialog", name="Add account", exact=True)
    expect(dialog.get_by_role("button", name="Desk 1", exact=True)).to_be_in_viewport()
    last = dialog.get_by_role("button", name="Desk 16", exact=True)
    last.scroll_into_view_if_needed()
    expect(last).to_be_in_viewport(ratio=1)
    _capture(page, output_path, "last-machine")
    last.tap()
    expect(dialog.get_by_role("textbox", name="Name", exact=True)).to_be_in_viewport()


def _activate_account_row(row: Locator, touch: bool) -> None:
    if touch:
        row.tap()
    else:
        row.press("Enter")


def _assert_account_summary(trigger: Locator, models: Locator, name: str) -> None:
    expect(models).to_be_visible()
    if trigger.get_attribute("data-config-column") == "account":
        checked = trigger.locator('[aria-checked="true"]')
        if name == "Unavailable":
            expect(checked).to_have_count(0)
        else:
            expect(checked).to_have_text(name)
        return
    expect(trigger).to_have_text(f"Account: {name}")
    expect(trigger).to_have_attribute("aria-expanded", "false")
    assert box(trigger)["y"] + box(trigger)["height"] <= box(models)["y"]


def _open_account_choices(trigger: Locator, models: Locator, choice: Locator, touch: bool) -> None:
    if touch:
        trigger.tap()
        expect(models).to_be_hidden()
    expect(choice).to_be_visible()


def _check_back(trigger: Locator, choice: Locator) -> None:
    choice.locator("xpath=ancestor::*[@role='menu'][1]").get_by_role(
        "menuitem", name="Back", exact=True
    ).tap()
    expect(choice).to_be_hidden()
    expect(trigger).to_be_focused()


def _check_pointer_rows(page: Page, surface: str, output_path: str, record_property) -> None:
    pill = page.get_by_test_id(
        "new-chat-landing-agent-select" if surface == "new" else "composer-config-gear"
    )
    page.keyboard.press("Escape")
    expect(pill).to_have_attribute("aria-expanded", "false")
    pill.click()
    menu = page.locator("[data-config-columns]")
    expect(menu).to_be_visible()
    account = menu.locator('[data-config-column="account"]')
    # Both harnesses have an account with this name.
    expect(account.get_by_text("Research", exact=True).first).to_be_visible()
    rows = menu.locator('[role="menuitem"], [role="menuitemcheckbox"]')
    selected = menu.get_by_role("menuitemcheckbox", checked=True)
    expect(selected).to_have_count(3)
    initial = selected.all_text_contents()
    indicator = selected.locator('[data-slot="dropdown-menu-checkbox-item-indicator"] svg')

    def check(stage: str) -> None:
        styles = rows.evaluate_all("""async rows => {
            const animations = rows.flatMap(row => row.getAnimations());
            await Promise.allSettled(animations.map(a => a.finished));
            return rows.map(row => {
                const s = getComputedStyle(row);
                return {label: row.textContent, hover: row.matches(':hover'),
                    fill: s.backgroundColor, outline: s.outlineStyle,
                    outlineColor: s.outlineColor, shadow: s.boxShadow};
            });
        }""")
        hovered = [row for row in styles if row["hover"]]
        record_property(f"{surface}_{stage}", json.dumps({"first": styles[0], "hover": hovered}))
        expect(selected).to_have_text(initial)
        expect(indicator).to_have_count(3)
        for icon in indicator.all():
            expect(icon).to_be_in_viewport()
        for row in styles:
            assert row["outline"] == "none" or row["outlineColor"] == "rgba(0, 0, 0, 0)", row
            assert row["shadow"] == "none", row
            if not row["hover"]:
                assert row["fill"] == "rgba(0, 0, 0, 0)", row
        if stage != "open":
            assert len(hovered) == 1, hovered
        for row in hovered:
            color = re.fullmatch(r"rgb\((\d+), (\d+), (\d+)\)", row["fill"])
            assert color, row
            channels = [int(value) for value in color.groups()]
            assert max(channels) - min(channels) <= 12, row

    check("open")
    _capture(page, output_path, f"{surface}-pointer-open")
    for section, label in (
        ("account", MACHINE),
        ("model", "Alternate model"),
        ("reasoning", "High"),
    ):
        target = menu.locator(f'[data-config-column="{section}"]').get_by_text(label, exact=True)
        target.hover()
        expect(target).to_be_in_viewport()
        assert target.evaluate("row => row.matches(':hover')")
        check(section)
        _capture(page, output_path, f"{surface}-hover-{section}")


def _assert_picker_layout(
    page: Page, models: Locator, touch: bool, surface: str, output_path: str, record_property
) -> None:
    menu = page.locator("[data-config-columns]")
    expect(menu).to_have_count(1)
    search = models.get_by_label("Search models")
    footer = menu.locator("[data-config-footer]")
    rows = models.locator("[data-model-list]")
    last = rows.get_by_text("Model 31", exact=True)
    expect(search).to_be_in_viewport()
    expect(footer).to_be_in_viewport()
    if not touch:
        bounds = [
            box(menu.locator(f'[data-config-column="{name}"]'))
            for name in ("account", "model", "reasoning")
        ]
        for left, right in pairwise(bounds):
            assert left["x"] + left["width"] <= right["x"] + TOLERANCE
            assert left["y"] == pytest.approx(right["y"], abs=TOLERANCE)
        assert bounds[0]["y"] + bounds[0]["height"] <= box(footer)["y"]
        record_property(f"{surface}_columns", json.dumps(bounds))
    _capture(page, output_path, f"{surface}-top")
    # The shared overlay thumb grows to 10px on hover and sits 2px from the edge.
    check = rows.locator(
        '[aria-checked="true"] [data-slot="dropdown-menu-checkbox-item-indicator"] svg'
    )
    check_bounds = box(check)
    clearance = box(rows)["x"] + box(rows)["width"] - check_bounds["x"] - check_bounds["width"]
    overflow = menu.evaluate("""menu => [menu, ...menu.querySelectorAll(
        '[data-config-page], [data-config-content], .config-panel, .config-columns, ' +
        '[data-config-column], [data-model-list], [data-config-footer]'
    )].map(el => el.scrollWidth - el.clientWidth)""")
    fixed = {
        "search": search,
        "footer": footer,
        "model_header": models.get_by_text("Model", exact=True),
        "reasoning_header": menu.get_by_text("Reasoning", exact=True),
    }
    before = {name: box(element) for name, element in fixed.items()}
    assert before["search"]["y"] + before["search"]["height"] <= box(rows)["y"]
    expect(last).not_to_be_in_viewport()
    last.scroll_into_view_if_needed()
    expect(last).to_be_in_viewport()
    scroll = rows.evaluate("list => list.scrollTop")
    assert scroll > 0
    for name, element in fixed.items():
        assert box(element) == pytest.approx(before[name], abs=TOLERANCE)
        expect(element).to_be_in_viewport()
    record_property(
        surface,
        json.dumps(
            {
                **before,
                "menu": box(menu),
                "scroll": scroll,
                "overflow": overflow,
                "clearance": clearance,
            }
        ),
    )
    _capture(page, output_path, f"{surface}-bottom")
    assert max(overflow) == 0, overflow
    assert clearance >= 12, clearance
    search.fill("Model 31")
    expect(rows.get_by_role("menuitemcheckbox")).to_have_count(1)
    search.press("ArrowDown")
    expect(last).to_be_focused()
    search.fill("")
    expect(rows.get_by_text("Fixture model", exact=True)).to_be_visible()
    if not touch:
        _check_pointer_rows(page, surface, output_path, record_property)


def _launch_account_picker(
    page: Page, touch: bool, agent_id: str, account_id: str | None = None
) -> tuple[Locator, Locator]:
    """Open the launch popup, first moving to *account_id* when another harness is selected."""
    picker = page.get_by_test_id("new-chat-landing-agent-select")
    trigger = page.get_by_test_id("new-chat-landing-accounts-trigger")
    models = page.get_by_test_id("new-chat-landing-agent-models")
    card = page.locator("[data-composer-card]").filter(has=picker)
    expect(card).to_be_visible()
    account_buttons = card.get_by_role("button", name=re.compile(r"\baccount\b", re.I))
    expect(
        account_buttons.and_(page.locator(':not([data-testid="new-chat-landing-agent-select"])'))
    ).to_have_count(0)
    _activate(picker, touch)
    if not touch:
        trigger = page.locator('[data-config-column="account"]')
    expect(trigger).to_be_visible()
    if account_id is not None:
        if touch:
            trigger.tap()
        row = page.locator(f'[data-agent-id="{agent_id}"][data-account-id="{account_id}"]')
        _activate(row, touch)
    return trigger, models


def _open_usage(page: Page, touch: bool) -> Locator:
    _activate(page.get_by_role("button", name="Usage", exact=True), touch)
    usage = page.get_by_role("dialog", name="Conversation usage", exact=True)
    expect(usage).to_be_visible()
    return usage


def _dismiss_account_picker(page: Page) -> None:
    picker = page.get_by_test_id("new-chat-landing-agent-select")
    for _ in range(2):
        if picker.get_attribute("aria-expanded") != "true":
            break
        page.keyboard.press("Escape")
    expect(picker).to_have_attribute("aria-expanded", "false")
    expect(page.get_by_test_id("new-chat-landing-accounts-trigger")).to_have_count(0)


@pytest.mark.parametrize("override_name", ["Review", MACHINE])
def test_launch_bindings_and_usage_switch_are_independent_per_session(
    browser: Browser,
    page: Page,
    workspace_journey: WorkspaceJourney,
    preview_appearance: bool,
    output_path: str,
    record_property,
    override_name: str,
) -> None:
    first, second = workspace_journey.chats
    contract = first.contract
    touch = preview_appearance
    harness = "codex-native"
    other_harness = "claude-native"
    other_host = OTHER_HOST
    agent_id = "ag_codex_native_browser"
    other_agent_id = "ag_claude_native_browser"
    model = model_option("fixture-model", display_name="Fixture model", is_default=True)
    alternate_model = model_option("alternate-model", display_name="Alternate model")
    model.update(
        codex_service_tier_default="default",
        defaultReasoningEffort="medium",
        supportedReasoningEfforts=[
            {"reasoningEffort": level, "description": level.title()}
            for level in ("low", "medium", "high")
        ],
    )
    catalog = [model, alternate_model, *(model_option(f"Model {i:02}") for i in range(32))]
    for chat in (first, second):
        chat.agent_id = agent_id
        chat.update_session(
            labels={"omnigent.wrapper": "codex-native-ui"}, reasoning_effort="medium"
        )
        contract.json(f"/v1/sessions/{chat.session_id}/codex_goal", {"goal": None})
        chat.set_catalog(harness=harness, models=catalog, selected_model=model["id"])

    contract.json("/v1/info", {"single_user": True, "durable_host_initial_input": True})
    contract.json(
        "/v1/agents",
        list_payload(
            [
                {"id": agent_id, "name": "codex-native-ui", "harness": harness},
                {"id": other_agent_id, "name": "claude-native-ui", "harness": other_harness},
            ]
        ),
    )
    contract.json(OWN_AGENTS, list_payload([]))
    contract.json("/v1/skills", {"skills": []})
    contract.json(
        "/v1/hosts",
        {
            "hosts": [
                _host(
                    first.host_id,
                    "Personal machine",
                    harness,
                    other_harness,
                    supports_accounts=True,
                ),
                _host(other_host, "Other personal machine", harness, supports_accounts=True),
            ]
        },
    )
    research = _identity(
        harness,
        RESEARCH["name"],
        {first.host_id: RESEARCH["id"], other_host: REMOTE["id"]},
        preferred=True,
    )
    claude = _identity(other_harness, "Writing", {first.host_id: None}, preferred=True)
    machine = {**_identity(harness, MACHINE, {first.host_id: None}), "id": "3" * 32}
    directory = {"identities": [research, claude, machine]}
    contract.json(IDENTITIES, directory)
    inventories = {
        (first.host_id, harness): [{**RESEARCH, "name": "Local"}, REVIEW],
        (first.host_id, other_harness): [RESEARCH, REVIEW],
        (other_host, harness): [REVIEW, REMOTE],
    }
    for host_id, target_harness in inventories:
        _settings_routes(contract, host_id, target_harness, *catalog)
        contract.json(
            _account_path(host_id, target_harness),
            {"accounts": inventories[host_id, target_harness]},
        )
    contract.json(_account_path(other_host, other_harness), {"accounts": []})
    for host_id in (first.host_id, other_host):
        filesystem = f"/v1/hosts/{host_id}/filesystem"
        entries = [{"name": "workspace", "path": "/workspace", "type": "directory"}]
        contract.json(filesystem, {"available": True, **list_payload(entries)})
        contract.json(f"{filesystem}/workspace", {"available": True, **list_payload([])})
        contract.json(f"/v1/hosts/{host_id}/worktrees", list_payload([]))
    workspaces = {first.host_id: ["/workspace"], other_host: ["/workspace"]}
    page.add_init_script(
        "localStorage.setItem('omnigent:recent-workspaces', "
        f"JSON.stringify({json.dumps(workspaces)}))"
    )

    bindings: dict[str, str | None] = {}
    launches: list[tuple[str, dict]] = []
    switches: list[tuple[str, dict]] = []

    def create(route: Route) -> None:
        if route.request.method != "POST":
            route.fallback()
            return
        chat = workspace_journey.chats[len(launches)]
        body = _admission_payload(route)
        content_type = route.request.headers["content-type"].split(";", 1)[0]
        launches.append((content_type, body))
        bindings[chat.session_id] = body.get("harness_account_id")
        route.fulfill(
            status=201, json={"id": chat.session_id, "initial_input_id": "fixture-input"}
        )

    contract.route(re.compile(rf"^{re.escape(first.base_url)}/v1/sessions$"), create)
    contract.json(
        "/v1/sessions",
        lambda _: list_payload(
            [
                chat.session_snapshot()
                for chat in workspace_journey.chats
                if chat.session_id in bindings
            ]
        ),
    )

    def binding(chat: ChatSessionContract) -> dict:
        return {"harness_account_id": bindings[chat.session_id]}

    def switch(chat: ChatSessionContract, route: Route) -> None:
        if route.request.method != "PUT":
            route.fallback()
            return
        body = _request_body(route.request)
        switches.append((chat.session_id, body))
        bindings[chat.session_id] = body["harness_account_id"]
        # Match the server's confirmation clock so newer quota observations can be shown.
        route.fulfill(json=binding(chat), headers={"Date": formatdate(usegmt=True)})

    percentages: dict[str | None, int] = {RESEARCH["id"]: 23, REVIEW["id"]: 47, None: 61}

    def notices(chat: ChatSessionContract) -> dict:
        now = time.time()
        return {
            "data": [],
            "quotas": [
                {
                    "id": "codex-five-hour",
                    "provider": "codex",
                    "window": "five_hour",
                    "used_percent": percentages[bindings[chat.session_id]],
                    "observed_at": now,
                    "reset_at": now + 3600,
                    "source_kind": "native",
                }
            ],
        }

    for chat in (first, second):
        api = f"/v1/sessions/{chat.session_id}"
        contract.json(f"{api}/harness-account", lambda _, chat=chat: binding(chat))
        contract.route(f"{chat.base_url}{api}/harness-account", partial(switch, chat))
        contract.json(f"{api}/runtime-notices", lambda _, chat=chat: notices(chat))

    def select_host(host_id: str, *, capture: bool = False) -> None:
        chip = page.get_by_test_id("new-chat-landing-workspace-chip")
        expect(chip).to_have_accessible_name(re.compile(r":/workspace$"))
        previous_workspace = chip.get_attribute("aria-label")
        assert previous_workspace is not None
        _activate(chip, touch)
        dialog = page.get_by_role("dialog", name="Select workspace", exact=True)
        hosts = dialog.get_by_role("region", name="Host", exact=True)
        first_row = hosts.get_by_test_id(f"workspace-selection-host-{first.host_id}")
        second_row = hosts.get_by_test_id(f"workspace-selection-host-{other_host}")
        expect(first_row).to_be_enabled()
        expect(second_row).to_be_enabled()
        expect(dialog.get_by_text("More host options", exact=True)).to_have_count(0)
        expect(dialog.get_by_role("menu")).to_have_count(0)
        add_host = hosts.get_by_role("button", name="Add host…", exact=True)
        expect(add_host).to_be_enabled()
        expect(hosts.get_by_role("button").last).to_have_accessible_name("Add host…")
        if capture:
            _activate(add_host, touch)
            setup = page.get_by_role("dialog", name="Connect a host", exact=True)
            expect(setup).to_be_visible()
            _activate(setup.get_by_role("button", name="Close", exact=True), touch)
            expect(dialog).to_be_visible()
        target = hosts.get_by_test_id(f"workspace-selection-host-{host_id}")
        _activate(target, touch)
        expect(target).to_have_attribute("aria-pressed", "true")
        expect(dialog).to_be_visible()
        expect(chip).to_have_attribute("aria-label", previous_workspace)
        path = dialog.get_by_role("textbox", name="Current folder path", exact=True)
        folder = dialog.get_by_role("button", name="workspace", exact=True)
        if path.input_value() != "/workspace":
            _activate(folder, touch)
        expect(path).to_have_value("/workspace")
        if capture:
            _capture(page, output_path, "host-list")
        _activate(dialog.get_by_role("button", name="Use workspace", exact=True), touch)
        expect(dialog).to_be_hidden()
        host_name = "Personal machine" if host_id == first.host_id else "Other personal machine"
        expect(chip).to_have_accessible_name(f"Select workspace: {host_name}:/workspace")

    def launch_choice(profile_id: str | None) -> Locator:
        return page.get_by_test_id(f"new-chat-landing-account-{profile_id or 'default'}")

    def select_launch_account(
        trigger: Locator,
        models: Locator,
        name: str,
        profile_id: str | None,
        *,
        mouse: bool = False,
    ) -> None:
        choice = launch_choice(profile_id)
        _open_account_choices(trigger, models, choice, touch)
        if mouse:
            choice.hover()
            choice.click()
        else:
            _activate_account_row(choice, touch)
        _assert_account_summary(trigger, models, name)
        if touch:
            expect(trigger).to_be_focused()
        else:
            expect(choice).to_have_attribute("aria-checked", "true")
            choice.press("ArrowRight")
            expect(models.locator(":focus")).to_be_visible()

    # A previous release stored a preferred local profile in this browser.
    legacy_scope = ["preferred", first.base_url, "", "local", first.host_id, harness]
    page.add_init_script(
        "localStorage.setItem('omnigent:harness-account:' + "
        f"JSON.stringify({json.dumps(legacy_scope)}), {json.dumps(REVIEW['id'])});"
        f"localStorage.setItem('omnigent:last-agent-id', {json.dumps(agent_id)})"
    )
    page.goto(first.base_url)
    select_host(first.host_id)
    trigger, models = _launch_account_picker(page, touch, agent_id)
    _assert_account_summary(trigger, models, RESEARCH["name"])
    research_choice = launch_choice(RESEARCH["id"])
    _open_account_choices(trigger, models, research_choice, touch)
    expect(research_choice).to_have_attribute("aria-checked", "true")
    _capture(page, output_path, "new-accounts")
    if touch:
        _check_back(trigger, research_choice)
        _assert_account_summary(trigger, models, RESEARCH["name"])
    expect(page.get_by_role("group", name="Speed")).to_have_count(0)
    select_launch_account(
        trigger, models, MACHINE, None, mouse=not touch and override_name == "Review"
    )
    if override_name == "Review":
        _assert_picker_layout(page, models, touch, "new", output_path, record_property)
    _dismiss_account_picker(page)
    trigger, models = _launch_account_picker(page, touch, other_agent_id, "default")
    _assert_account_summary(trigger, models, "Writing")
    _dismiss_account_picker(page)

    trigger, models = _launch_account_picker(page, touch, agent_id, RESEARCH["id"])
    _assert_account_summary(trigger, models, RESEARCH["name"])
    select_launch_account(trigger, models, MACHINE, None)
    _dismiss_account_picker(page)
    select_host(other_host, capture=override_name == "Review")
    trigger, models = _launch_account_picker(page, touch, agent_id)
    _assert_account_summary(trigger, models, RESEARCH["name"])
    _open_account_choices(trigger, models, launch_choice(REMOTE["id"]), touch)
    expect(launch_choice(REMOTE["id"])).to_have_attribute("aria-checked", "true")
    expect(launch_choice(REVIEW["id"])).to_have_attribute("aria-checked", "false")
    if touch:
        _check_back(trigger, launch_choice(REMOTE["id"]))
    _dismiss_account_picker(page)

    if override_name == MACHINE:
        inventories[other_host, harness][:] = [RESEARCH]
        failure = "The selected account is unavailable."
    else:
        research["profiles"].pop()
        failure = "isn’t linked"
    page.reload()
    draft = page.get_by_test_id("new-chat-landing-input")
    draft.fill("Use the machine login when the preferred profile is unavailable")
    trigger, models = _launch_account_picker(page, touch, agent_id)
    _assert_account_summary(trigger, models, "Unavailable")
    expect(page.get_by_role("status").filter(has_text=failure)).to_be_visible()
    expect(page.get_by_test_id("new-chat-landing-submit")).to_be_disabled()
    select_launch_account(trigger, models, "Codex Personal", None)
    _dismiss_account_picker(page)
    expect(page.get_by_test_id("new-chat-landing-submit")).to_be_enabled()
    draft.fill("")
    select_host(first.host_id)

    def new_draft() -> None:
        navigation = page.get_by_role("button", name="Open navigation", exact=True)
        if navigation.is_visible():
            _activate(navigation, touch)
        sidebar = page.get_by_role("complementary", name="Conversations", exact=True)
        _activate(sidebar.get_by_test_id("new-chat-button"), touch)

    override_id = REVIEW["id"] if override_name == REVIEW["name"] else None
    cases = [
        (first, RESEARCH["name"], RESEARCH["id"], "application/json"),
        (second, override_name, override_id, "multipart/form-data"),
    ]
    for chat, profile_name, profile_id, content_type in cases:
        if chat is second:
            new_draft()
        expect(page.get_by_test_id("new-chat-landing-input")).to_be_visible()
        picker = page.get_by_test_id("new-chat-landing-agent-select")
        expect(picker).to_be_enabled()
        trigger, models = _launch_account_picker(page, touch, agent_id)
        _assert_account_summary(trigger, models, RESEARCH["name"])
        if chat is second:
            select_launch_account(trigger, models, profile_name, profile_id)
        if chat is second and profile_id is None:
            _activate(page.get_by_test_id("codex-service-tier-fast"), touch)
            expect(page.get_by_test_id("codex-service-tier-fast")).to_have_attribute(
                "aria-pressed", "true"
            )
        _capture(page, output_path, f"picker-{profile_name.lower()}")
        _dismiss_account_picker(page)

        prompt = f"Open a fixture chat as {profile_name}"
        page.get_by_test_id("new-chat-landing-input").fill(prompt)
        if content_type == "multipart/form-data":
            page.get_by_test_id("new-chat-landing-file-input").set_input_files(
                {"name": "fixture.txt", "mimeType": "text/plain", "buffer": b"Synthetic data"}
            )
            remove_file = page.get_by_role("button", name="Remove fixture.txt", exact=True)
            expect(remove_file).to_be_visible()
        with page.expect_response(
            lambda response: (
                response.request.method == "POST"
                and response.url == f"{first.base_url}/v1/sessions"
            )
        ) as created:
            _activate(page.get_by_test_id("new-chat-landing-submit"), touch)
        assert created.value.ok
        expect(page).to_have_url(chat.url)
        wire_format, body = launches[-1]
        assert wire_format == content_type
        assert body["host_id"] == chat.host_id
        if profile_id is None:
            assert body["codex_service_tier"] == "priority"
            # Null keeps a saved default from replacing the chosen machine login.
            assert body["harness_account_id"] is None
        else:
            assert "codex_service_tier" not in body
            assert body["harness_account_id"] == profile_id
        assert body["initial_input"]["data"]["content"] == [{"type": "input_text", "text": prompt}]

    # Unstar from a separate browser profile with no shared storage or query cache.
    def unstar(request: Request) -> dict:
        research.update(_request_body(request))
        return directory

    with browser.new_context() as context:
        client = context.new_page()
        with (
            contextmanager(browser_contract_handle)(context, first.base_url) as remote,
            contextmanager(chat_session_handle)(client, remote),
        ):
            remote.json(
                "/v1/hosts",
                {
                    "hosts": [
                        _host(first.host_id, "Personal machine", harness, supports_accounts=True),
                    ]
                },
            )
            remote.json(
                _account_path(first.host_id, harness),
                {
                    "accounts": inventories[first.host_id, harness],
                },
            )
            remote.json(IDENTITIES, directory)
            remote.json(_account_path(first.host_id, other_harness), {"accounts": []})
            remote.json(f"{IDENTITIES}/{research['id']}", unstar, method="PATCH")
            client.goto(
                f"{first.base_url}/settings/accounts?host={first.host_id}&harness={harness}"
            )
            remote_star = _account_star(client, RESEARCH["name"])
            expect(remote_star).to_have_attribute("aria-pressed", "true")
            remote_star.click()
            expect(remote_star).to_have_attribute("aria-pressed", "false")
            assert research["preferred"] is False

    page.goto(first.url)
    expect(page.get_by_text("Answer from Chat A", exact=True)).to_be_visible()
    usage = _open_usage(page, touch)
    account = usage.get_by_role("combobox", name="Account", exact=True)
    expect(account).to_have_text(RESEARCH["name"])
    expect(usage.get_by_text("23% used", exact=True)).to_be_visible()
    _capture(page, output_path, "usage-research")
    _activate(account, touch)
    _activate(page.get_by_role("option", name=REVIEW["name"], exact=True), touch)
    expect(account).to_have_text(REVIEW["name"])
    expect(usage.get_by_text("47% used", exact=True)).to_be_visible()
    expect(usage.get_by_text("23% used", exact=True)).to_have_count(0)

    _activate(page.get_by_role("button", name="Usage", exact=True), touch)
    expect(usage).to_be_hidden()
    gear = page.get_by_test_id("composer-config-gear")
    _activate_account_row(gear, touch)
    if touch:
        page.get_by_test_id("composer-agent-edit").tap()
    trigger = (
        page.get_by_test_id("chat-accounts-trigger")
        if touch
        else page.locator('[data-config-column="account"]')
    )
    models = page.get_by_test_id("composer-agent-models")
    _assert_account_summary(trigger, models, REVIEW["name"])
    default = page.get_by_test_id("chat-account-default")
    _open_account_choices(trigger, models, default, touch)
    expect(page.get_by_test_id(f"chat-account-{REVIEW['id']}")).to_have_attribute(
        "aria-checked", "true"
    )
    _capture(page, output_path, "chat-accounts")
    if touch:
        _check_back(trigger, default)
        _assert_account_summary(trigger, models, REVIEW["name"])
        _open_account_choices(trigger, models, default, touch)
    _activate_account_row(default, touch)
    _assert_account_summary(trigger, models, MACHINE)
    if touch:
        expect(trigger).to_be_focused()
    if override_name == "Review":
        _assert_picker_layout(page, models, touch, "chat", output_path, record_property)
    page.keyboard.press("Escape")
    expect(page.get_by_test_id("composer-agent-menu")).to_be_hidden()

    usage = _open_usage(page, touch)
    expect(account).to_have_text(MACHINE)
    expect(usage.get_by_text("61% used", exact=True)).to_be_visible()
    expect(usage.get_by_text("47% used", exact=True)).to_have_count(0)
    expect(page).to_have_url(first.url)
    _capture(page, output_path, "usage-default")

    page.goto(second.url)
    expect(page.get_by_text("Answer from Chat B", exact=True)).to_be_visible()
    usage = _open_usage(page, touch)
    expect(usage.get_by_role("combobox", name="Account", exact=True)).to_have_text(override_name)
    expect(usage.get_by_text(f"{percentages[override_id]}% used", exact=True)).to_be_visible()
    page.goto(first.url)
    usage = _open_usage(page, touch)
    expect(usage.get_by_role("combobox", name="Account", exact=True)).to_have_text(MACHINE)
    expect(page.get_by_text("Answer from Chat A", exact=True)).to_be_visible()
    expect(page.get_by_role("heading", name="Conversation not found", exact=True)).to_have_count(0)
    _capture(page, output_path, "usage-resumed-chat")
    _activate(page.get_by_role("button", name="Usage", exact=True), touch)
    new_draft()
    trigger, models = _launch_account_picker(page, touch, agent_id)
    _assert_account_summary(trigger, models, MACHINE)
    select_launch_account(trigger, models, REVIEW["name"], REVIEW["id"])
    _dismiss_account_picker(page)
    assert len(launches) == 2
    assert switches == [
        (first.session_id, {"harness_account_id": REVIEW["id"]}),
        (first.session_id, {"harness_account_id": None}),
    ]


@pytest.mark.parametrize("slug", ["claude", "codex"])
@pytest.mark.parametrize("entered_name", ["", MACHINE], ids=["suggested", "manual"])
def test_machine_login_name_waits_for_readiness(
    page: Page,
    chat_session_contract: ChatSessionContract,
    preview_appearance: bool,
    output_path: str,
    entered_name: str,
    slug: str,
) -> None:
    chat = chat_session_contract
    contract = chat.contract
    touch = preview_appearance
    harness = f"{slug}-native"
    suggestion = f"{slug.title()} Personal"
    host = _host(chat.host_id, "Personal machine", harness, supports_accounts=True)
    host["configured_harnesses"][harness] = "needs-auth"
    contract.json("/v1/hosts", {"hosts": [host]})
    contract.json("/v1/info", {"single_user": True, "features": {"harness_install": True}})
    contract.json(OWN_AGENTS, list_payload([]))
    contract.json("/v1/skills", {"skills": []})
    _login_step(contract, slug)
    _settings_routes(contract, chat.host_id, harness)
    sockets: list[WebSocketRoute] = []
    events: list[object] = []

    def attach(socket: WebSocketRoute) -> None:
        sockets.append(socket)
        socket.on_message(lambda _: None)

    contract.websocket(f"**/v1/hosts/{chat.host_id}/harnesses/{slug}/login*", attach)

    def refresh(_: Request) -> dict:
        # General may recheck the ready host after the dialog saves the name.
        if slug == "codex" and not events:
            events.append("ready")
        return {"configured_harnesses": host["configured_harnesses"]}

    def check_claude(_: Request) -> dict:
        ready = host["configured_harnesses"][harness] is True
        if ready and not events:
            events.append("ready")
        return {"signed_in": ready}

    def register(request: Request) -> dict:
        body = _request_body(request)
        events.append(body)
        return {"identities": [_identity(harness, body["name"], {chat.host_id: None})]}

    if slug == "claude":
        contract.json(
            f"{_account_path(chat.host_id, harness)}/default/check", check_claude, method="POST"
        )
    contract.json(f"/v1/hosts/{chat.host_id}/harnesses/refresh", refresh, method="POST")
    contract.json(f"/v1/hosts/{chat.host_id}/credentials/detected", {"credentials": []})
    contract.json(IDENTITIES, register, method="POST")
    dialog = page.get_by_role("dialog")
    if touch or entered_name:
        contract.json(_account_path(chat.host_id, harness), {"accounts": []})
        page.goto(f"{chat.base_url}/settings/harnesses?host={chat.host_id}&harness={harness}")
        card = page.get_by_test_id(f"harness-card-{harness}")
        provider = "Claude Code" if slug == "claude" else "Codex"
        expect(card.get_by_role("button", name=re.compile("^Set up "))).to_have_count(0)
        expect(
            card.get_by_role("button", name=f"Update {provider} on Personal machine", exact=True)
        ).to_be_visible()
        login = _account_row(page, suggestion).get_by_role(
            "button", name="Personal machine · Not signed in · Sign in", exact=True
        )
        expect(login).to_be_in_viewport()
        _capture(page, output_path, "landing-accounts")
        _activate(login, touch)
        expect(dialog).to_have_accessible_name(f"Sign in to {suggestion}")
    else:
        page.goto(f"{chat.base_url}/settings/harnesses/{harness}?host={chat.host_id}")
        _activate(page.get_by_role("button", name="Sign in", exact=True), touch)
        _activate(dialog.get_by_role("button", name=re.compile("^Sign in to ")), touch)
    name = dialog.get_by_role("textbox", name="Account name (optional)", exact=True)
    expect(name).to_have_attribute("placeholder", suggestion)
    assert not sockets
    expect(name).to_have_value("")
    if entered_name:
        name.fill(entered_name)
    _capture(page, output_path, "machine-login-name")
    _activate(dialog.get_by_role("button", name="Continue", exact=True), touch)
    expect(dialog.get_by_test_id("terminal-view")).to_have_attribute("data-state", "connected")
    assert "account_id" not in parse_qs(urlparse(sockets[0].url).query)
    assert not events
    host["configured_harnesses"][harness] = True
    sockets[0].close(code=1000)
    expect(dialog).to_be_hidden()
    assert events == [
        "ready",
        {
            "host_id": chat.host_id,
            "account_id": None,
            "harness": harness,
            "name": entered_name or suggestion,
        },
    ]


def test_conditional_host_actions_use_the_same_list(
    page: Page,
    chat_session_contract: ChatSessionContract,
    preview_appearance: bool,
    output_path: str,
) -> None:
    chat = chat_session_contract
    touch = preview_appearance
    if not touch:
        page.add_init_script(
            """window.omnigentDesktop = {
                kind: 'electron',
                getHostIdentity: async () => ({cliInstalled: true, hostId: 'fixture-desktop'}),
                controlHost: async action => {
                    window.fixtureHostAction = action;
                    return {ok: false, error: 'Fixture desktop is offline'};
                }
            }"""
        )
    chat.contract.json(
        "/v1/info",
        {"single_user": True, "accounts_enabled": False, "managed_sandboxes_enabled": True},
    )
    _open_picker(page, chat, "codex-native")
    chat.contract.json(
        "/v1/hosts",
        {
            "hosts": [
                _host(chat.host_id, "Fixture host", "codex-native", supports_accounts=False),
                {
                    **_host("fixture-desktop", "Fixture desktop", supports_accounts=False),
                    "status": "offline",
                },
            ]
        },
    )
    page.reload()
    chip = page.get_by_test_id("new-chat-landing-workspace-chip")
    _activate(chip, touch)
    dialog = page.get_by_role("dialog", name="Select workspace", exact=True)
    hosts = dialog.get_by_role("region", name="Host", exact=True)
    sandbox = hosts.get_by_role("button", name=re.compile(r"\bNew Sandbox\b"))
    reconnect = hosts.get_by_test_id("workspace-selection-host-fixture-desktop")
    expect(sandbox).to_be_enabled()
    expect(hosts.get_by_role("button").last).to_have_accessible_name("Add host…")
    for label in ("More host options", "Cloud", "My machines"):
        expect(dialog.get_by_text(label, exact=True)).to_have_count(0)
    expect(dialog.get_by_role("menu")).to_have_count(0)
    if touch:
        expect(reconnect).to_be_disabled()
        expect(hosts.get_by_text("Use this machine", exact=True)).to_have_count(0)
    else:
        expect(reconnect).to_be_enabled()
        expect(reconnect).to_contain_text("Use this machine")
    _capture(page, output_path, "host-actions")
    _activate(sandbox, touch)
    expect(dialog).to_be_hidden()
    expect(chip).to_have_accessible_name(re.compile(r"New Sandbox"))
    if not touch:
        _activate(chip, touch)
        reconnect.click()
        page.wait_for_function("window.fixtureHostAction === 'start'")


def _claude_accounts(page: Page, chat: ChatSessionContract) -> tuple[dict, dict, dict, list[dict]]:
    contract = chat.contract
    harness = chat.harness = "claude-native"
    host = _host(chat.host_id, "Studio", harness, supports_accounts=True)
    uni = {"id": "d" * 32, "name": "Uni", "signed_in": True}
    machine = _identity(harness, "Personal", {chat.host_id: None})
    school = {**_identity(harness, "Uni", {chat.host_id: uni["id"]}), "id": "4" * 32}
    directory = {"identities": [machine, school]}

    def prefer(request: Request) -> dict:
        machine.update(_request_body(request))
        return directory

    contract.json(IDENTITIES, directory)
    contract.json(f"{IDENTITIES}/{machine['id']}", prefer, method="PATCH")
    accounts = _account_path(chat.host_id, harness)
    models = [model_option("sonnet", is_default=True), model_option("opus", display_name="Opus")]
    creates = _picker_routes(page, chat, harness, models=models)
    contract.json(accounts, {"accounts": [uni]})
    contract.json(_account_path(chat.host_id, "codex-native"), {"accounts": []})
    contract.json("/v1/info", {"single_user": True, "features": {"harness_install": True}})
    contract.json("/v1/hosts", {"hosts": [host]})
    contract.json(f"/v1/hosts/{chat.host_id}/credentials/detected", {"credentials": []})
    _settings_routes(contract, chat.host_id, harness, *models)
    _login_step(contract, "claude")
    return host, machine, uni, creates


def test_claude_machine_login_recovery(
    page: Page, chat_session_contract: ChatSessionContract, preview_appearance: bool
) -> None:
    chat = chat_session_contract
    contract = chat.contract
    touch = preview_appearance
    host, machine, uni, creates = _claude_accounts(page, chat)
    harness = chat.harness
    accounts = _account_path(chat.host_id, harness)

    # Hold the reply while the host list still advertises a ready machine.
    pending: list[Route] = []
    check_url = f"{chat.base_url}{accounts}/default/check"
    contract.route(check_url, lambda route: pending.append(route))
    with page.expect_request(check_url):
        page.goto(f"{chat.base_url}/settings/harnesses/{harness}?host={chat.host_id}")
    check = page.get_by_role("button", name="Check sign-in", exact=True)
    expect(check).to_be_disabled()
    expect(page.get_by_text(re.compile("Signed in"))).to_have_count(0)
    assert len(pending) == 1 and pending[0].request.method == "POST"
    host["configured_harnesses"][harness] = "needs-auth"
    with page.expect_response(f"{chat.base_url}/v1/hosts"):
        pending.pop().fulfill(json={"signed_in": False})
    login = page.get_by_role("button", name="Sign in", exact=True)
    expect(login).to_be_enabled()
    _activate(login, touch)
    dialog = page.get_by_role("dialog")
    expect(dialog.get_by_role("button", name=re.compile("^Sign in to Claude"))).to_be_visible()
    page.keyboard.press("Escape")
    expect(dialog).to_be_hidden()

    with page.expect_request(check_url):
        _activate(check, touch)
    expect(check).to_be_disabled()
    pending.pop().fulfill(status=502, json={"detail": "Login check timed out"})
    expect(page.get_by_role("button", name="Sign in again", exact=True)).to_be_enabled()
    expect(page.get_by_text(re.compile("Signed in"))).to_have_count(0)
    contract.json(f"{accounts}/default/check", {"signed_in": False}, method="POST")
    _activate(check, touch)
    expect(login).to_be_enabled()
    _activate(page.get_by_role("link", name="Manage accounts"), touch)
    expect(page).to_have_url(
        f"{chat.base_url}/settings/harnesses?host={chat.host_id}&harness={harness}"
    )
    expect(
        _account_row(page, "Personal").get_by_label("Studio · Not signed in · Sign in")
    ).to_be_visible()
    expect(_account_row(page, "Uni").get_by_label("Studio · Signed in")).to_be_visible()
    star = _account_star(page, "Personal")
    _activate(star, touch)
    expect(star).to_have_attribute("aria-pressed", "true")

    # Stay in the same SPA so a reload cannot hide stale host or preference data.
    if touch:
        _activate(page.get_by_role("button", name="Open navigation", exact=True), touch)
    _activate(page.get_by_test_id("new-chat-button"), touch)
    _launch_uni(page, chat, touch, uni, creates)
    assert machine["preferred"] is True


def test_claude_inconclusive_machine_login_allows_uni(
    page: Page, chat_session_contract: ChatSessionContract, preview_appearance: bool
) -> None:
    chat = chat_session_contract
    host, machine, uni, creates = _claude_accounts(page, chat)
    machine["preferred"] = True
    host["configured_harnesses"][chat.harness] = "auth-probe-failed"
    page.goto(chat.base_url)
    warning = page.get_by_role("alert").filter(has_text="verify sign-in for Personal")
    expect(warning).to_be_visible()
    _launch_uni(page, chat, preview_appearance, uni, creates)


def _launch_uni(
    page: Page, chat: ChatSessionContract, touch: bool, uni: dict, creates: list[dict]
) -> None:
    draft = page.get_by_test_id("new-chat-landing-input")
    draft.fill("Review the course notes")
    submit = page.get_by_test_id("new-chat-landing-submit")
    picker = page.get_by_test_id("new-chat-landing-agent-select")
    expect(picker).to_have_accessible_name(re.compile("Personal"))
    expect(submit).to_be_disabled()
    _activate(picker, touch)
    trigger = (
        page.get_by_test_id("new-chat-landing-accounts-trigger")
        if touch
        else page.locator('[data-config-column="account"]')
    )
    catalog = page.get_by_test_id("new-chat-landing-agent-models")
    choice = page.get_by_test_id(f"new-chat-landing-account-{uni['id']}")
    _open_account_choices(trigger, catalog, choice, touch)
    _activate(choice, touch)
    _assert_account_summary(trigger, catalog, "Uni")
    _activate(page.get_by_test_id("new-chat-landing-agent-model-opus"), touch)
    _dismiss_account_picker(page)
    expect(submit).to_be_enabled()
    _activate(submit, touch)
    expect(page).to_have_url(chat.url)
    assert len(creates) == 1
    assert creates[0]["harness_account_id"] == uni["id"]
    assert creates[0]["model_override"] == "opus"


def test_legacy_host_keeps_model_picker_launch_and_usage(
    page: Page,
    chat_session_contract: ChatSessionContract,
    preview_appearance: bool,
    output_path: str,
) -> None:
    chat = chat_session_contract
    chat.harness = "codex-native"
    touch = preview_appearance
    creates = _open_picker(page, chat, chat.harness)
    legacy = _host(chat.host_id, "Older personal machine", chat.harness, supports_accounts=False)
    del legacy["harness_accounts"]
    chat.contract.json("/v1/hosts", {"hosts": [legacy]})
    page.reload()
    picker = page.get_by_test_id("new-chat-landing-agent-select")
    _activate(picker, touch)
    expect(page.get_by_test_id("new-chat-landing-agent-models")).to_be_visible()
    if touch:
        expect(page.get_by_test_id("new-chat-landing-accounts-trigger")).to_have_text(
            "Account: Codex"
        )
    _capture(page, output_path, "legacy-picker")
    expect(page.locator('[data-account-id]:not([data-account-id="default"])')).to_have_count(0)
    page.keyboard.press("Escape")
    expect(picker).to_have_attribute("aria-expanded", "false")

    page.get_by_test_id("new-chat-landing-input").fill("Start on the older host")
    with page.expect_response(
        lambda response: (
            response.request.method == "POST" and response.url == f"{chat.base_url}/v1/sessions"
        )
    ) as created:
        _activate(page.get_by_test_id("new-chat-landing-submit"), touch)
    assert created.value.ok
    assert len(creates) == 1
    assert "harness_account_id" not in creates[0]
    expect(page).to_have_url(chat.url)

    usage = _open_usage(page, touch)
    expect(usage.get_by_role("region", name="Session accounting")).to_be_visible()
    expect(usage.get_by_role("combobox", name="Account", exact=True)).to_have_count(0)
    _capture(page, output_path, "legacy-usage")
