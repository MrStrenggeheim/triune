"""Browser geometry for the left navigation's shared content insets."""

import json
from pathlib import Path

import pytest
from playwright.sync_api import Page, expect


@pytest.mark.parametrize("width", [1280, 390], ids=["desktop", "phone"])
def test_sidebar_keeps_balanced_content_insets(
    page: Page,
    chat_session_contract,
    width: int,
    browser_name: str,
    request: pytest.FixtureRequest,
) -> None:
    page.set_viewport_size({"width": width, "height": 844})
    chat_session_contract.seed_transcript(1)
    page.goto(chat_session_contract.url)
    sidebar = page.get_by_role("complementary", name="Conversations", include_hidden=True)
    if width < 768:
        page.get_by_role("button", name="Open sidebar", exact=True).click()
    expect(sidebar).to_be_visible()
    expect(sidebar).to_have_attribute("aria-hidden", "false")
    expect(sidebar).to_have_css("translate", "0px")
    nav = sidebar.locator("nav").first
    expect(nav).to_be_visible()
    expect(sidebar.locator(".sidebar-header-row")).to_have_count(0)
    metrics = sidebar.evaluate(
        """el => {
            const metrics = node => {
                const box = node.getBoundingClientRect();
                const css = getComputedStyle(node);
                return {x:box.x,width:box.width,paddingLeft:css.paddingLeft,
                    paddingRight:css.paddingRight,gap:css.gap,display:css.display,
                    boxSizing:css.boxSizing,overflowX:css.overflowX};
            };
            const ancestors=[];
            for(let node=el;node;node=node.parentElement) {
                const box=node.getBoundingClientRect(),css=getComputedStyle(node);
                ancestors.push({tag:node.tagName,cls:node.className,x:box.x,width:box.width,
                    scrollLeft:node.scrollLeft,scrollWidth:node.scrollWidth,clientWidth:node.clientWidth,
                    transform:css.transform,translate:css.translate,overflowX:css.overflowX});
            }
            return {windowScrollX:window.scrollX,ancestors,aside:metrics(el),
                nav:metrics(el.querySelector('nav')),
                links:[...el.querySelectorAll('nav a')].slice(0,5).map(metrics)};
        }"""
    )
    output = Path(request.config.getoption("output"))
    output.mkdir(parents=True, exist_ok=True)
    (output / f"sidebar-{browser_name}-{width}.json").write_text(json.dumps(metrics, indent=2))
    page.screenshot(
        path=str(output / f"sidebar-{browser_name}-{width}.png"), animations="disabled"
    )
    assert metrics["nav"]["paddingLeft"] == metrics["nav"]["paddingRight"] == "8px", metrics
    assert metrics["nav"]["x"] >= metrics["aside"]["x"], metrics
    assert abs(metrics["aside"]["x"]) <= 0.5, metrics
    assert all(
        item["scrollLeft"] == 0 for item in metrics["ancestors"] if item["tag"] in {"HTML", "BODY"}
    ), metrics


@pytest.mark.parametrize("theme,density", [("light", "comfortable"), ("dark", "compact")])
def test_project_and_session_rows_share_desktop_controls(
    page: Page, chat_session_contract, theme: str, density: str
) -> None:
    page.set_viewport_size({"width": 1280, "height": 800})
    page.add_init_script(
        f"localStorage.setItem('web-theme', {json.dumps(theme)});"
        f"localStorage.setItem('omnigent:list-density', {json.dumps(density)});"
    )
    project = "A long project name to check title and action clearance"
    chat_session_contract.contract.json(
        "/v1/sessions/projects", [{"id": "test-project", "name": project}]
    )
    page.goto(chat_session_contract.url)
    folder_title = page.get_by_role("button", name=project, exact=True)
    expect(folder_title).to_be_visible()
    folder = page.locator(".sidebar-row-surface").filter(has=folder_title)
    shortcut = folder.get_by_test_id("project-new-session")
    more = folder.get_by_test_id("project-actions")
    disclosure = folder.locator(".sidebar-folder-chevron")
    controls = folder.locator("[data-sidebar-row-controls]")
    expect(controls).to_be_hidden()
    expect(disclosure).to_be_hidden()

    folder_title.hover()
    for action in (shortcut, more):
        action.hover()
        expect(disclosure).to_be_visible()
        expect(folder).not_to_have_css("background-color", "rgba(0, 0, 0, 0)")
        assert (
            action.bounding_box()["x"]
            >= folder_title.bounding_box()["x"] + (folder_title.bounding_box()["width"])
        )
    session = (
        page.locator("li.sidebar-row-surface")
        .filter(has=page.get_by_test_id("conversation-actions"))
        .first
    )
    session.hover()
    session_controls = session.locator("[data-sidebar-row-controls]")
    expect(session_controls).to_have_css(
        "column-gap", controls.evaluate("el => getComputedStyle(el).columnGap")
    )
    expect(more).to_be_hidden()
    page.mouse.move(1279, 0)
    page.keyboard.press("Tab")
    folder_title.focus()
    expect(folder_title).to_be_focused()
    expect(controls).to_be_visible()
    page.keyboard.press("Tab")
    expect(shortcut).to_be_focused()
    page.keyboard.press("Tab")
    expect(more).to_be_focused()
    page.keyboard.press("Enter")
    expect(page.get_by_role("menu")).to_be_visible()
    expect(disclosure).to_be_visible()
    expect(folder).not_to_have_css("background-color", "rgba(0, 0, 0, 0)")
    page.keyboard.press("Escape")
    expect(more).to_be_focused()


@pytest.mark.browser_context_args(has_touch=True, viewport={"width": 390, "height": 844})
def test_project_and_session_rows_keep_touch_menu_reachable(page: Page, chat_session_contract):
    project = "Touch project"
    chat_session_contract.contract.json(
        "/v1/sessions/projects", [{"id": "test-project", "name": project}]
    )
    page.goto(chat_session_contract.url)
    page.get_by_role("button", name="Open navigation", exact=True).tap()
    folder_title = page.get_by_role("button", name=project, exact=True)
    expect(folder_title).to_be_visible()
    folder = page.locator(".sidebar-row-surface").filter(has=folder_title)
    expect(folder.get_by_test_id("project-new-session")).to_be_hidden()
    more = folder.get_by_test_id("project-actions")
    expect(more).to_be_visible()
    expect(more).to_have_css("width", "44px")
    expect(page.get_by_test_id("conversation-actions").first).to_have_css("width", "44px")
    more.tap()
    expect(page.get_by_role("menuitem", name="New session", exact=True)).to_be_visible()
