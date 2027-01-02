# Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
"""Manage synthetic machines through the built SPA in desktop and touch layouts."""

import re

import pytest
from playwright.sync_api import Locator, Page, Request, Route, expect

from tests.browser_ui.chat._geometry_helpers import assert_same_vertical_center, box, open_landing
from tests.browser_ui.chat.session_contract import ChatSessionContract
from tests.browser_ui.chat.test_harness_settings_journeys import _activate, _stub_harnesses
from tests.browser_ui.chat.test_iteration6 import _evidence
from tests.browser_ui.chat.test_iteration6 import appearance as appearance
from tests.browser_ui.chat.test_unified_workspace import _capture

pytestmark = pytest.mark.timeout(90)

ONLINE_NAME = "Fixture workstation"
OFFLINE_NAME = "Fixture notebook"
LONG_NAME = "Workstation-" + "longname" * 6
LONG_ROW_NAME = "Fixture-" + "abcdefghijklmn" * 4
NO_LAST_SEEN_NAME = "Fixture without a timestamp"
NEW_NAME = "New fixture workstation"
OFFLINE_ID = "fixture-offline"
NEW_ID = "fixture-new"


@pytest.fixture
def hosts(chat_session_contract: ChatSessionContract) -> dict[str, dict]:
    chat = chat_session_contract
    _stub_harnesses(chat)
    viewer = {"user_id": "local", "is_admin": True}
    chat.contract.json("/v1/me", viewer)
    machine = {
        "owner": viewer["user_id"],
        "status": "online",
        "sandbox_provider": None,
        "last_seen_at": "2026-12-20T14:00:00Z",
        "configured_harnesses": {"claude-native": True},
    }
    hosts = {
        chat.host_id: {
            **machine,
            "host_id": chat.host_id,
            "name": ONLINE_NAME,
            "version": "0.1.2",
            "os": "Linux",
            "arch": "aarch64",
        },
        OFFLINE_ID: {
            **machine,
            "host_id": OFFLINE_ID,
            "name": OFFLINE_NAME,
            "status": "offline",
        },
        "fixture-sandbox": {
            **machine,
            "host_id": "fixture-sandbox",
            "name": "Managed sandbox fixture",
            "sandbox_provider": "modal",
        },
        "fixture-foreign": {
            **machine,
            "host_id": "fixture-foreign",
            "name": "Other owner fixture",
            "owner": "other-user",
        },
    }
    chat.contract.json("/v1/hosts", lambda _request: {"hosts": list(hosts.values())})
    return hosts


def _host_link(page: Page, name: str) -> Locator:
    return page.get_by_role("link", name=re.compile(re.escape(name)))


def _selected_machine(page: Page) -> Locator:
    return page.locator('[role="tab"][aria-selected="true"]')


def _fits_width(page: Page, element: Locator) -> None:
    bounds = box(element)
    viewport = page.evaluate("document.documentElement.clientWidth")
    assert 0 <= bounds["x"] < bounds["x"] + bounds["width"] <= viewport + 1, bounds
    assert element.evaluate("node => node.scrollWidth <= node.clientWidth + 1")


def test_hosts_details_rename_and_harness_target(
    page: Page,
    chat_session_contract: ChatSessionContract,
    hosts: dict[str, dict],
    appearance: tuple[str, str, str],
    output_path: str,
) -> None:
    chat = chat_session_contract
    touch = appearance[0] == "phone"
    hosts["fixture-unknown-last-seen"] = {
        **hosts[OFFLINE_ID],
        "host_id": "fixture-unknown-last-seen",
        "name": NO_LAST_SEEN_NAME,
        "last_seen_at": None,
    }
    hosts["fixture-long-name"] = {
        **hosts[chat.host_id],
        "host_id": "fixture-long-name",
        "name": LONG_ROW_NAME,
    }
    assert page.viewport_size
    open_landing(page, chat, dict(page.viewport_size))
    assert page.evaluate("matchMedia('(pointer: coarse)').matches") == touch
    if touch:
        page.get_by_role("button", name="Open navigation", exact=True).tap()
    _activate(page.get_by_role("link", name="Settings", exact=True), touch)
    navigation = page.get_by_role("navigation", name="Settings sections")
    hosts_nav = navigation.get_by_role("link", name="Hosts", exact=True)
    expect(hosts_nav).to_be_visible()
    names = [name.strip() for name in navigation.get_by_role("link").all_inner_texts()]
    hosts_index = names.index("Hosts")
    assert names[hosts_index : hosts_index + 2] == ["Hosts", "Harnesses"]
    _activate(hosts_nav, touch)
    expect(page).to_have_url(f"{chat.base_url}/settings/hosts")

    region = page.get_by_role("region", name="Settings detail")
    title_area = page.get_by_role("banner", name="Application") if touch else region
    heading = title_area.get_by_role("heading", name="Hosts", exact=True)
    add = region.get_by_role("button", name="Add", exact=True)
    expect(heading).to_be_visible()
    expect(page.get_by_role("heading", level=1)).to_have_count(1)
    online = _host_link(page, ONLINE_NAME)
    offline = _host_link(page, OFFLINE_NAME)
    no_timestamp = _host_link(page, NO_LAST_SEEN_NAME)
    long_name = _host_link(page, LONG_ROW_NAME)
    rows = {
        "online": (online, ONLINE_NAME, online.get_by_text("Online", exact=True)),
        "offline_dated": (offline, OFFLINE_NAME, offline.locator("time").locator("..")),
        "offline_undated": (
            no_timestamp,
            NO_LAST_SEEN_NAME,
            no_timestamp.get_by_text("Offline", exact=True),
        ),
        "long_name": (long_name, LONG_ROW_NAME, long_name.get_by_text("Online", exact=True)),
    }
    expect(online.locator("time")).to_have_count(0)
    expect(no_timestamp.locator("time")).to_have_count(0)
    expect(online.get_by_text("1 harness", exact=True)).to_be_visible()
    expect(offline.locator("time")).to_have_attribute(
        "datetime", hosts[OFFLINE_ID]["last_seen_at"]
    )
    expect(region.get_by_role("list").get_by_role("link")).to_have_count(len(rows))
    expect(
        region.get_by_text(re.compile("System information|Version|Architecture"))
    ).to_have_count(0)
    expect(region.get_by_role("button", name="Update instructions")).to_have_count(0)
    heading.evaluate("node => node.scrollIntoView({block: 'start'})")
    if touch:
        assert box(add)["y"] >= box(title_area)["y"] + box(title_area)["height"]
    else:
        assert_same_vertical_center(box(heading), box(add))
        assert box(heading)["x"] < box(add)["x"]
    _fits_width(page, region)
    _capture(page, output_path, "hosts-list")
    geometry = {
        state: {
            "row": box(row),
            "name": box(row.get_by_text(name, exact=True)),
            "status": box(status),
        }
        for state, (row, name, status) in rows.items()
    }
    _evidence(output_path, "host-rows", {"viewport": page.viewport_size, "rows": geometry})
    for row, name, status in rows.values():
        _fits_width(page, row)
        expect(row).to_have_accessible_name(re.compile(re.escape(name)))
        expect(status).to_be_visible()
    heights = [item["row"]["height"] for item in geometry.values()]
    assert max(heights) - min(heights) <= 1, geometry
    name_heights = [item["name"]["height"] for item in geometry.values()]
    assert max(name_heights) - min(name_heights) <= 1, geometry
    for item in geometry.values():
        name, status = item["name"], item["status"]
        assert status["width"] > 1, item
        assert name["y"] + name["height"] <= status["y"] + 1, item
    expect(offline).to_have_accessible_name(re.compile(r"^Fixture notebook Offline Last seen\b"))
    assert box(offline.get_by_text("Offline", exact=True))["width"] <= 1
    expect(no_timestamp.get_by_text(re.compile(r"^Last seen"))).to_have_count(0)

    add.focus()
    page.keyboard.press("Tab")
    expect(online).to_be_focused()
    assert online.evaluate("node => node.matches(':focus-visible')")
    if touch:
        online.tap()
    else:
        page.keyboard.press("Enter")
    expect(page).to_have_url(f"{chat.base_url}/settings/hosts/{chat.host_id}")
    expect(region.get_by_text("Linux", exact=True)).to_be_visible()
    expect(region.get_by_text("aarch64", exact=True)).to_be_visible()
    expect(region.get_by_text("0.1.2", exact=True)).to_be_visible()
    expect(region.get_by_text("Online", exact=True)).to_be_visible()
    expect(region.get_by_role("button", name="Remove", exact=True)).to_have_count(0)
    title_area.get_by_role("heading", level=1).evaluate(
        "node => node.scrollIntoView({block: 'start'})"
    )
    _fits_width(page, region)
    _capture(page, output_path, "host-details")

    _activate(region.get_by_role("button", name="Update instructions"), touch)
    update = page.get_by_role("dialog", name="Update instructions")
    expect(update.get_by_text("triune upgrade --dry-run", exact=True)).to_be_visible()
    page.context.grant_permissions(["clipboard-read", "clipboard-write"])
    _activate(update.get_by_role("button", name="Copy command", exact=True), touch)
    expect(update.get_by_role("button", name="Copied", exact=True)).to_be_visible()
    assert page.evaluate("navigator.clipboard.readText()") == "triune upgrade --dry-run"
    _activate(update.get_by_role("button", name="Close", exact=True), touch)

    endpoint = f"/v1/hosts/{chat.host_id}"
    attempts: list[dict] = []

    def reject_rename(request: Request) -> dict:
        attempts.append(request.post_data_json)
        return {"detail": "Synthetic rename failure"}

    chat.contract.json(endpoint, reject_rename, method="PATCH", status=409)
    _activate(region.get_by_role("button", name="Rename", exact=True), touch)
    name = page.get_by_role("textbox", name="Name", exact=True)
    save = page.get_by_role("button", name="Save", exact=True)
    name.fill(LONG_NAME)
    _activate(save, touch)
    expect(region.get_by_role("alert")).to_contain_text("Synthetic rename failure")
    expect(name).to_have_value(LONG_NAME)

    def save_rename(request: Request) -> dict:
        payload = request.post_data_json
        attempts.append(payload)
        hosts[chat.host_id]["name"] = payload["name"]
        return {**hosts[chat.host_id], "runners": []}

    chat.contract.json(endpoint, save_rename, method="PATCH")
    _activate(save, touch)
    expect(title_area.get_by_role("heading", name=LONG_NAME, exact=True)).to_be_visible()
    assert attempts == [{"name": LONG_NAME}, {"name": LONG_NAME}]
    page.reload()
    renamed = title_area.get_by_role("heading", name=LONG_NAME, exact=True)
    expect(renamed).to_be_visible()
    _fits_width(page, region)
    if touch:
        _fits_width(page, title_area)
    else:
        _fits_width(page, renamed)
    _activate(region.get_by_role("link", name="Harnesses", exact=True), touch)
    expect(page).to_have_url(f"{chat.base_url}/settings/harnesses?host={chat.host_id}")
    expect(page.get_by_test_id("harness-card-claude-native")).to_be_visible()
    expect(_selected_machine(page)).to_contain_text(LONG_NAME)
    _fits_width(page, page.get_by_role("tabpanel"))


def test_hosts_connection_and_offline_removal(
    page: Page,
    chat_session_contract: ChatSessionContract,
    hosts: dict[str, dict],
    appearance: tuple[str, str, str],
    output_path: str,
) -> None:
    chat = chat_session_contract
    touch = appearance[0] == "phone"
    list_url = f"{chat.base_url}/settings/hosts"
    page.goto(list_url)
    region = page.get_by_role("region", name="Settings detail")
    _activate(region.get_by_role("button", name="Add", exact=True), touch)
    connect = page.get_by_role("dialog", name="Connect a host")
    expect(connect.get_by_test_id("connect-host-command")).to_contain_text(chat.base_url)
    expect(connect.get_by_role("status")).to_contain_text("Waiting for connection")
    _fits_width(page, connect)
    _capture(page, output_path, "host-add")

    hosts[NEW_ID] = {**hosts[chat.host_id], "host_id": NEW_ID, "name": NEW_NAME}
    expect(connect.get_by_role("status")).to_contain_text(f"{NEW_NAME} connected.", timeout=12_000)
    _activate(connect.get_by_role("link", name="Open Harnesses"), touch)
    expect(page).to_have_url(f"{chat.base_url}/settings/harnesses?host={NEW_ID}")
    expect(page.get_by_test_id("harness-card-claude-native")).to_be_visible()
    expect(_selected_machine(page)).to_contain_text(NEW_NAME)

    page.goto(list_url)
    expect(_host_link(page, NEW_NAME)).to_be_visible()
    _activate(_host_link(page, OFFLINE_NAME), touch)
    expect(region.get_by_text("Offline", exact=True)).to_be_visible()
    expect(region.locator("time")).to_have_attribute("datetime", hosts[OFFLINE_ID]["last_seen_at"])
    expect(region.get_by_role("button", name="Update instructions")).to_have_count(0)
    _activate(region.get_by_role("button", name="Reconnect", exact=True), touch)
    reconnect = page.get_by_role("dialog", name="Reconnect host")
    expect(reconnect).to_contain_text(OFFLINE_NAME)
    expect(reconnect.get_by_test_id("connect-host-command")).to_contain_text(chat.base_url)
    _activate(reconnect.get_by_role("button", name="Close", exact=True), touch)

    deletes: list[str] = []
    endpoint = f"/v1/hosts/{OFFLINE_ID}"

    def remove(route: Route) -> None:
        if route.request.method != "DELETE":
            route.fallback()
            return
        deletes.append(route.request.url)
        del hosts[OFFLINE_ID]
        route.fulfill(status=204)

    remove_button = region.get_by_role("button", name="Remove", exact=True)
    confirm = page.get_by_role("alertdialog", name=f"Remove {OFFLINE_NAME}?")
    confirm_remove = confirm.get_by_role("button", name="Remove", exact=True)
    _activate(remove_button, touch)
    expect(confirm).to_contain_text(OFFLINE_NAME)
    _activate(confirm.get_by_role("button", name="Cancel", exact=True), touch)
    expect(confirm).to_be_hidden()
    expect(remove_button).to_be_visible()
    assert deletes == []

    def reject_remove(request: Request) -> dict:
        deletes.append(request.url)
        hosts[OFFLINE_ID]["status"] = "online"
        return {"detail": "This host came back online."}

    chat.contract.json(endpoint, reject_remove, method="DELETE", status=409)
    _activate(remove_button, touch)
    _activate(confirm_remove, touch)
    expect(confirm.get_by_role("alert")).to_contain_text("This host came back online.")
    expect(confirm_remove).to_be_disabled()
    assert OFFLINE_ID in hosts
    assert deletes == [f"{chat.base_url}{endpoint}"]
    _activate(confirm.get_by_role("button", name="Cancel", exact=True), touch)
    expect(region.get_by_text("Online", exact=True)).to_be_visible()
    expect(remove_button).to_have_count(0)

    hosts[OFFLINE_ID]["status"] = "offline"
    page.reload()
    chat.contract.route(f"{chat.base_url}{endpoint}", remove)
    _activate(remove_button, touch)
    _activate(confirm_remove, touch)
    expect(page).to_have_url(list_url)
    expect(_host_link(page, OFFLINE_NAME)).to_have_count(0)
    assert deletes == [f"{chat.base_url}{endpoint}"] * 2


def test_stale_harness_link_requires_explicit_machine_selection(
    page: Page,
    chat_session_contract: ChatSessionContract,
    hosts: dict[str, dict],
    appearance: tuple[str, str, str],
) -> None:
    chat = chat_session_contract
    touch = appearance[0] == "phone"
    url = f"{chat.base_url}/settings/harnesses?host={OFFLINE_ID}"
    gallery = page.get_by_test_id("harness-card-claude-native")
    add = page.get_by_test_id("harness-add")

    page.goto(url)
    expect(page.get_by_test_id("harness-offline")).to_contain_text(OFFLINE_NAME)
    expect(add).to_have_count(0)
    expect(gallery).to_contain_text("Last known:")
    expect(gallery.get_by_role("button")).to_have_count(0)
    expect(gallery.get_by_role("link")).to_have_count(0)

    del hosts[OFFLINE_ID]
    page.reload()
    expect(page.get_by_test_id("harness-no-host")).to_contain_text("unavailable")
    expect(_selected_machine(page)).to_have_count(0)
    expect(add).to_have_count(0)
    expect(gallery).to_have_count(0)

    _activate(page.get_by_role("tab", name=re.compile(ONLINE_NAME)), touch)
    settings = gallery.get_by_role("link")
    expect(settings).to_have_attribute(
        "href", f"/settings/harnesses/claude-native?host={chat.host_id}"
    )
    _activate(settings, touch)
    expect(_selected_machine(page)).to_contain_text(ONLINE_NAME)
