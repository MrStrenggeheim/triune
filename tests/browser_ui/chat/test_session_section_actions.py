"""Operate the Sessions section menu with neighboring pins and project folders."""

from time import time
from urllib.parse import quote

import pytest
from playwright.sync_api import Page, expect

from tests.browser_ui.chat.session_contract import list_payload
from tests.browser_ui.chat.test_unified_workspace import WorkspaceJourney
from tests.browser_ui.chat.test_unified_workspace import workspace_journey as workspace_journey
from tests.browser_ui.conftest import BrowserContract


@pytest.mark.parametrize(
    "width",
    [
        1440,
        pytest.param(390, marks=pytest.mark.browser_context_args(has_touch=True, is_mobile=True)),
    ],
)
def test_session_section_actions(
    page: Page, workspace_journey: WorkspaceJourney, browser_contract: BrowserContract, width: int
) -> None:
    first, second = workspace_journey.chats
    now = int(time())
    first.update_session(created_at=100, updated_at=now, has_sidebar_children=True)
    second.update_session(created_at=now, updated_at=now - 1)
    rows = [chat.session_snapshot() for chat in (first, second)]
    child = {
        **rows[1],
        "id": "child",
        "title": "Nested chat",
        "labels": {"omnigent.subchat.sidebar_parent_id": first.session_id},
    }
    browser_contract.json(
        f"/v1/sessions/{first.session_id}/branch-children", list_payload([child])
    )
    pins = [
        {**rows[0], "id": name, "title": name, "labels": {"omnigent.pinned": str(index + 1)}}
        for index, name in enumerate(("Pin Z", "Pin A"))
    ]
    browser_contract.json(
        "/v1/info", {"single_user": True, "features": {"sidebar_grouping_ui": True}}
    )
    projects = [{"id": name, "name": name} for name in ("Zulu", "Alpha")]
    filed = {**rows[0], "id": "filed", "title": "Filed", "project_id": "Zulu"}
    for row in [child, filed, *pins]:
        browser_contract.json(f"/v1/sessions/{quote(row['id'])}/items", list_payload([]))
    browser_contract.json("/v1/sessions/projects", projects)
    browser_contract.json(
        "/v1/projects/order", {"ordered_project_ids": ["Zulu", "Alpha"], "sort_mode": "manual"}
    )
    browser_contract.json(
        "/v1/sessions",
        lambda request: list_payload(
            pins
            if "pinned=true" in request.url
            else [filed]
            if "project=" in request.url
            else [*rows, filed]
        ),
    )
    page.set_viewport_size({"width": width, "height": 900})
    page.goto(first.url, wait_until="domcontentloaded")
    sidebar = page.get_by_role("complementary", name="Conversations")
    if width == 390:
        page.get_by_role("button", name="Open navigation", exact=True).click()
    sessions = sidebar.get_by_role("button", name="Sessions", exact=True)
    more = sidebar.get_by_test_id("session-list-actions")
    section = (
        sidebar.locator("section").filter(has=page.get_by_test_id("session-list-actions")).last
    )
    project = sidebar.get_by_role("button", name="Zulu", exact=True)
    project.click()
    expect(sidebar.get_by_text("Filed", exact=True)).to_be_visible()
    pin_section = (
        sidebar.locator("section")
        .filter(has=page.get_by_role("button", name="Pinned", exact=True))
        .last
    )
    expect(pin_section.locator("[data-sidebar-session-id]").first).to_have_attribute(
        "data-sidebar-session-id", "Pin Z"
    )
    folder_order = sidebar.locator("[data-project-order-name]")
    expect(folder_order.first).to_have_attribute("data-project-order-name", "Zulu")
    root_rows = section.locator("[data-sidebar-session-id]")
    expect(root_rows.first).to_have_attribute("data-sidebar-session-id", first.session_id)

    project_more = sidebar.get_by_role("button", name="Project list actions")
    project_more.press("Enter")
    page.get_by_role("menuitem", name="Sort projects by").press("ArrowRight")
    expect(page.get_by_role("menuitemradio", name="Manual order")).to_be_checked()
    page.keyboard.press("Escape")
    page.keyboard.press("Escape")
    expect(project_more).to_be_focused()

    sort = page.get_by_role("menuitem", name="Sort sessions by")
    if width == 390:
        more.tap()
        sort.tap()
    else:
        sessions.hover()
        more.click()
        sort.hover()
    page.get_by_role("menuitemradio", name="Created", exact=True).click()
    expect(root_rows.first).to_have_attribute("data-sidebar-session-id", second.session_id)
    more.focus()
    more.press("Enter")
    page.get_by_role("menuitem", name="Sort sessions by").press("ArrowRight")
    expect(page.get_by_role("menuitemradio", name="Created")).to_be_checked()
    page.keyboard.press("Escape")
    page.get_by_role("menuitem", name="Collapse all", exact=True).press("Enter")
    expect(sessions).to_have_attribute("aria-expanded", "false")
    expect(sidebar.get_by_text("Filed", exact=True)).to_be_visible()
    sessions.press("Enter")
    more.press("Enter")
    page.get_by_role("menuitem", name="Select sessions").press("Enter")
    checkboxes = sidebar.get_by_role("checkbox")
    expect(checkboxes).to_have_count(2)
    checkboxes.first.press("Space")
    expect(checkboxes.first).to_be_checked()

    # A narrow desktop sidebar and the smallest phone drawer must fit all five actions.
    if width == 1440:
        sidebar.evaluate("el => el.style.width = '176px'")
    else:
        page.set_viewport_size({"width": 320, "height": 900})
    delete = sidebar.get_by_test_id("bulk-delete")
    expect(delete).to_be_enabled()
    expect(sidebar.get_by_role("status").filter(has_text="1 selected")).to_have_count(1)
    expect(sidebar.get_by_text("1", exact=True)).to_be_visible()
    bounds = sidebar.bounding_box()
    exit_action = sidebar.get_by_role("button", name="Exit selection mode").bounding_box()
    action = delete.bounding_box()
    assert bounds and exit_action and action
    assert action["y"] == pytest.approx(exit_action["y"], abs=1)
    assert action["x"] + action["width"] <= bounds["x"] + bounds["width"]
    if width == 1440:
        sidebar.evaluate("el => el.style.removeProperty('width')")
    else:
        page.set_viewport_size({"width": width, "height": 900})

    sidebar.get_by_role("button", name="Exit selection mode").press("Enter")
    expect(sidebar.get_by_role("checkbox")).to_have_count(0)
    expect(root_rows.first).to_have_attribute("data-sidebar-session-id", second.session_id)
    expect(pin_section.locator("[data-sidebar-session-id]").first).to_have_attribute(
        "data-sidebar-session-id", "Pin Z"
    )
    expect(folder_order.first).to_have_attribute("data-project-order-name", "Zulu")

    if width == 1440:
        sidebar.get_by_role("button", name="Expand subchats of Chat A", exact=True).click()
        expect(sidebar.get_by_text("Nested chat", exact=True)).to_be_visible()
        sessions.hover()
        more.click()
        page.get_by_role("menuitem", name="Collapse all", exact=True).click()
        expect(sidebar.get_by_text("Nested chat", exact=True)).to_have_count(0)
        expect(sessions).to_have_attribute("aria-expanded", "true")
        expect(project).to_have_attribute("aria-expanded", "true")
        page.reload(wait_until="domcontentloaded")
        expect(root_rows.first).to_have_attribute("data-sidebar-session-id", second.session_id)
        session_filter = sidebar.get_by_test_id("session-filter")
        session_filter.click()
        page.mouse.move(width - 1, 0)
        expect(session_filter).to_have_attribute("aria-expanded", "true")
        expect(more.locator("..")).to_have_css("opacity", "1")
        page.get_by_test_id("session-ordering-menu").hover()
        expect(page.get_by_role("menuitemradio", name="Created")).to_be_checked()
        page.get_by_role("menuitemradio", name="Updated").click()
        expect(root_rows.first).to_have_attribute("data-sidebar-session-id", first.session_id)
        expect(session_filter).to_have_attribute("aria-expanded", "false")
        session_filter.press("Enter")
        page.get_by_test_id("session-grouping-menu").press("ArrowRight")
        page.get_by_test_id("session-grouping-created").press("Enter")
        today = sidebar.get_by_role("button", name="Created today", exact=True)
        earlier = sidebar.get_by_role("button", name="Earlier", exact=True)
        expect(today).to_have_attribute("aria-expanded", "true")
        expect(earlier).to_have_attribute("aria-expanded", "true")
        today.hover()
        more.click()
        page.get_by_role("menuitem", name="Collapse all", exact=True).click()
        expect(today).to_have_attribute("aria-expanded", "false")
        expect(earlier).to_have_attribute("aria-expanded", "false")
        expect(sidebar.get_by_role("link", name="Pin Z")).to_be_visible()
