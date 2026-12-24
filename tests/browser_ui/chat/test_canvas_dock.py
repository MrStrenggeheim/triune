"""Canvas navigation through the normal workbench in the built SPA."""

import pytest
from playwright.sync_api import Page, expect

from tests.browser_ui.chat.session_contract import list_payload
from tests.browser_ui.chat.test_unified_workspace import (
    WorkspaceJourney,
    _capture,
    _open,
    _view,
)
from tests.browser_ui.chat.test_unified_workspace import (
    workspace_journey as workspace_journey,
)
from tests.browser_ui.conftest import BrowserContract

PROJECT_ID = "canvas-review"
PROJECT_NAME = "Release review"


def _set_canvas_feature(contract: BrowserContract, *, enabled: bool) -> None:
    contract.json(
        "/v1/info",
        {
            "accounts_enabled": False,
            "single_user": True,
            "login_url": None,
            "needs_setup": False,
            "features": {"canvas": enabled},
        },
    )


@pytest.fixture
def canvas_journey(
    browser_contract: BrowserContract, workspace_journey: WorkspaceJourney
) -> WorkspaceJourney:
    _set_canvas_feature(browser_contract, enabled=True)
    _, second = workspace_journey.chats
    second.update_session(project_id=PROJECT_ID)
    project = {"id": PROJECT_ID, "name": PROJECT_NAME, "icon": None}
    browser_contract.json("/v1/projects", list_payload([project]))
    browser_contract.json("/v1/sessions/projects", [project])
    return workspace_journey


@pytest.mark.parametrize(
    ("viewport", "width", "height"),
    [
        ("desktop", 1440, 900),
        pytest.param(
            "phone",
            390,
            844,
            marks=pytest.mark.browser_context_args(has_touch=True, is_mobile=True),
        ),
    ],
    ids=["desktop", "phone"],
)
def test_canvas_opens_from_add_view(
    page: Page,
    canvas_journey: WorkspaceJourney,
    output_path: str,
    viewport: str,
    width: int,
    height: int,
) -> None:
    first, _ = canvas_journey.chats
    page.set_viewport_size({"width": width, "height": height})
    page.goto(first.url)
    expect(_view(page, "Chat A")).to_be_visible()
    app_header = page.get_by_role("banner", name="Application")
    expect(app_header).to_have_count(1)
    if viewport == "phone":
        app_header.get_by_role("button", name="Open navigation", exact=True).click()
    primary = page.get_by_test_id("sidebar-primary-nav")
    expect(primary).to_be_visible()
    expect(primary.get_by_text("Canvas", exact=True)).to_have_count(0)
    if viewport == "phone":
        page.get_by_test_id("sidebar-scrim").click(position={"x": width - 28, "y": 100})
    page.get_by_role("button", name="Add view to pane", exact=True).click()
    page.get_by_role("menuitem", name="Canvas", exact=True).click()

    dock = page.locator(".dock-workspace")
    canvas_tab = dock.get_by_role("tab", name="Canvas", exact=True)
    board = _view(page, "Canvas")
    expect(canvas_tab).to_have_attribute("aria-selected", "true")
    expect(dock.get_by_role("tab", name="Chat A", exact=True)).to_be_visible()
    expect(app_header).to_have_count(1)
    board.get_by_role("tab", name=PROJECT_NAME, exact=True).click()
    card = board.get_by_test_id("session-card").filter(has_text="Chat B")
    card.click()
    expect(_view(page, "Chat B").get_by_text("Answer from Chat B", exact=True)).to_be_visible()
    if viewport == "desktop":
        expect(card).to_be_visible()
        expect(dock.get_by_role("separator", name="Resize panes")).to_be_visible()
        _capture(page, output_path, viewport)
    else:
        expect(board).not_to_be_visible()
        expect(dock.get_by_role("separator", name="Resize panes")).to_have_count(0)

    _open(page, "Canvas")
    expect(canvas_tab).to_have_attribute("aria-selected", "true")
    expect(board.get_by_role("tab", name=PROJECT_NAME, exact=True)).to_have_attribute(
        "aria-selected", "true"
    )
    expect(card).to_be_visible()
    expect(app_header).to_be_visible()
    assert page.evaluate("document.documentElement.scrollWidth <= window.innerWidth")
    if viewport == "phone":
        _capture(page, output_path, viewport)
    canvas_tab.hover()
    dock.get_by_role("button", name="Close Canvas", exact=True).click()
    expect(canvas_tab).to_have_count(0)
    expect(board).not_to_be_visible()


def test_canvas_deep_link_restores_the_project(
    page: Page, canvas_journey: WorkspaceJourney
) -> None:
    first, second = canvas_journey.chats
    page.set_viewport_size({"width": 1440, "height": 900})
    page.goto(f"{first.contract.base_url}/canvas/c/{second.session_id}?canvas={PROJECT_ID}")
    board = _view(page, "Canvas")
    project = board.get_by_role("tab", name=PROJECT_NAME, exact=True)
    expect(_view(page, "Chat B")).to_be_visible()
    expect(project).to_have_attribute("aria-selected", "true")
    page.reload()
    expect(_view(page, "Chat B")).to_be_visible()
    expect(project).to_have_attribute("aria-selected", "true")


def test_canvas_routes_are_unavailable_when_disabled(
    page: Page, browser_contract: BrowserContract, workspace_journey: WorkspaceJourney
) -> None:
    _set_canvas_feature(browser_contract, enabled=False)
    first, _ = workspace_journey.chats
    page.goto(first.url)
    expect(_view(page, "Chat A")).to_be_visible()
    page.get_by_role("button", name="Add view to pane", exact=True).click()
    menu = page.get_by_role("menu", name="Add view to pane", exact=True)
    expect(menu).to_be_visible()
    expect(menu.get_by_role("menuitem", name="Canvas", exact=True)).to_have_count(0)
    for path in ("/canvas", f"/canvas/c/{first.session_id}?canvas={PROJECT_ID}"):
        page.goto(f"{browser_contract.base_url}{path}")
        expect(page.get_by_role("heading", name="Page not found")).to_be_visible()
        expect(_view(page, "Canvas")).to_have_count(0)
