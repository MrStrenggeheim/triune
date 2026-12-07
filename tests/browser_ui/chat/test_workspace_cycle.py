# Modified for Triune.
"""Current cycle: geometry, shared chrome and captured-file destinations."""

from urllib.parse import parse_qs, urlparse

import pytest
from playwright.sync_api import Page, expect

from tests.browser_ui.chat.session_contract import list_payload
from tests.browser_ui.chat.test_unified_workspace import (
    WorkspaceJourney,
    _capture,
    _navigate_chat,
    _open,
    _view,
)
from tests.browser_ui.chat.test_unified_workspace import (
    browser_errors as browser_errors,
)
from tests.browser_ui.chat.test_unified_workspace import (
    workspace_journey as workspace_journey,
)
from tests.browser_ui.conftest import BrowserContract


def _bounds(page: Page, label: str) -> dict[str, float]:
    result = _view(page, label).bounding_box()
    assert result
    return result


def test_pinned_view_keeps_its_rectangle_and_resizes_across_chat_layouts(
    page: Page, workspace_journey: WorkspaceJourney, output_path: str, browser_errors: list[str]
) -> None:
    first, second = workspace_journey.chats
    page.set_viewport_size({"width": 1600, "height": 1000})
    page.goto(first.url)
    _open(page, "Finder")
    before = _bounds(page, "Finder")
    page.get_by_role("tab", name="Finder", exact=True).hover()
    page.get_by_role("button", name="Pin Finder", exact=True).click()
    assert _bounds(page, "Finder") == before
    _navigate_chat(page, second)
    assert _bounds(page, "Finder") == before
    expect(_view(page, "Chat B")).to_be_visible()
    _capture(page, output_path, "pinned-explorer-unchanged-in-chat-b")
    divider = page.get_by_role("separator", name="Resize panes", exact=True)
    bounds = divider.bounding_box()
    assert bounds
    x = bounds["x"] + bounds["width"] / 2
    y = bounds["y"] + bounds["height"] / 2
    page.mouse.move(x, y)
    page.mouse.down()
    page.mouse.move(x - 90, y, steps=8)
    page.mouse.up()
    after = _bounds(page, "Finder")
    assert after["width"] > before["width"] + 70
    _navigate_chat(page, first)
    assert _bounds(page, "Finder") == after
    page.reload()
    assert _bounds(page, "Finder") == after
    _capture(page, output_path, "pinned-explorer-resized-and-restored")
    divider = page.get_by_role("separator", name="Resize panes", exact=True)
    expect(divider).to_have_attribute("aria-valuemin", "20")
    expect(divider).to_have_attribute("aria-valuemax", "80")
    for _ in range(12):
        divider.press("ArrowRight")
    expect(divider).to_have_attribute("aria-valuenow", "80")
    narrow = _bounds(page, "Finder")
    workspace_bounds = page.locator(".dock-workspace").bounding_box()
    assert workspace_bounds
    assert abs(narrow["width"] - workspace_bounds["width"] * 0.2) <= 2
    page.reload()
    assert _bounds(page, "Finder") == narrow
    _capture(page, output_path, "pinned-explorer-twenty-percent-minimum")
    assert browser_errors == []


def test_tab_drag_previews_and_shared_context_menu(
    page: Page, workspace_journey: WorkspaceJourney, output_path: str, browser_errors: list[str]
) -> None:
    page.set_viewport_size({"width": 1600, "height": 1000})
    page.goto(workspace_journey.chats[0].url)
    _open(page, "Finder")
    source = page.get_by_role("tab", name="Finder", exact=True)
    target = page.get_by_role("tab", name="Chat A", exact=True)
    source_bounds, target_bounds = source.bounding_box(), target.bounding_box()
    assert source_bounds and target_bounds
    x = source_bounds["x"] + source_bounds["width"] / 2
    y = source_bounds["y"] + source_bounds["height"] / 2
    paint = """el => {
      const style = getComputedStyle(el);
      const pin = el.querySelector('.dock-tab-pin');
      return [el.querySelector('[role=tab]').ariaSelected, style.backgroundColor, style.boxShadow,
              getComputedStyle(el.querySelector('.dock-tab-type-icon')).opacity,
              pin && getComputedStyle(pin).opacity, el.querySelector('.dock-tab-close').ariaLabel];
    }"""
    page.mouse.move(x, y)
    expect(source.locator("..").locator(".dock-tab-pin")).to_have_css("opacity", "1")
    selected_face = source.locator("..").evaluate(paint)
    page.mouse.down()
    page.mouse.move(x + 12, y, steps=3)
    page.mouse.move(target_bounds["x"] + 4, target_bounds["y"] + 20, steps=12)
    expect(page.locator('.dock-tab-group[data-insertion="true"]')).to_have_count(1)
    expect(page.locator('.dock-pane-header [data-drop-feedback="insertion"]')).to_have_count(0)
    ghost = page.locator(".dock-tab-ghost")
    expect(ghost).to_be_visible()
    assert selected_face[0] == "true"
    assert ghost.evaluate(paint) == selected_face
    initial = ghost.bounding_box()
    assert initial
    page.mouse.move(target_bounds["x"] + 14, target_bounds["y"] + 20)
    page.wait_for_function(
        """left => {
          const ghost = document.querySelector('.dock-tab-ghost');
          return Math.abs(ghost.getBoundingClientRect().left - left) < 2;
        }""",
        arg=initial["x"] + 10,
    )
    page.wait_for_function(
        """left => {
          const target = document.querySelector('.dock-tab-group[data-insertion=true]');
          return target.getBoundingClientRect().left > left;
        }""",
        arg=target_bounds["x"] + 10,
    )
    _capture(page, output_path, "tab-insertion-gap")
    page.mouse.up()
    expect(page.locator(".dock-pane:not([hidden])")).to_have_count(1)
    expect(page.get_by_role("tab", name="Chat A", exact=True)).to_be_visible()
    source = page.get_by_role("tab", name="Finder", exact=True)
    source.click(button="right")
    expect(page.get_by_role("menuitem", name="Split right", exact=True)).to_be_visible()
    page.keyboard.press("Escape")
    target.click()
    bounds = source.bounding_box()
    assert bounds
    page.mouse.move(bounds["x"] + bounds["width"] / 2, bounds["y"] + 20)
    expect(source.locator("..").locator(".dock-tab-pin")).to_have_css("opacity", "1")
    inactive_face = source.locator("..").evaluate(paint)
    page.mouse.down()
    page.mouse.move(bounds["x"] + bounds["width"] / 2 + 12, bounds["y"] + 20, steps=3)
    zone = page.locator('.dock-pane:not([hidden]) .dock-drop-zone[data-edge="right"]')
    zone.hover()
    assert inactive_face[0] == "false"
    dragged_face = ghost.evaluate(paint)
    assert dragged_face == inactive_face, (dragged_face, inactive_face)
    preview = page.locator('.dock-placement-preview[data-edge="right"]')
    expect(preview).to_be_visible()
    projected = preview.bounding_box()
    canvas = page.locator(".dock-canvas").bounding_box()
    assert projected and canvas
    assert abs(projected["width"] - canvas["width"] / 2) < 2
    assert zone.evaluate("el => getComputedStyle(el).borderWidth") == "0px"
    _capture(page, output_path, "tab-drop-half-pane-preview")
    page.mouse.up()
    final = _bounds(page, "Finder")
    assert abs(final["x"] - projected["x"]) < 2
    assert abs(final["width"] - projected["width"]) < 2
    _capture(page, output_path, "tab-drop-final-placement")
    header = page.locator(".dock-pane-header").filter(has=target)
    plus = header.get_by_role("button", name="Add view to pane")
    plus_box = plus.bounding_box()
    bounds = source.bounding_box()
    assert plus_box and bounds
    # Keep the pointer in the strip's trailing space while measuring the animated add button.
    append_x = plus_box["x"] + plus_box["width"] + bounds["width"] + 30
    page.mouse.move(bounds["x"] + bounds["width"] / 2, bounds["y"] + 20)
    page.mouse.down()
    page.mouse.move(bounds["x"] + bounds["width"] / 2 + 12, bounds["y"] + 20, steps=3)
    page.mouse.move(append_x, plus_box["y"] + 15)
    expect(header.locator(".dock-tab-end")).to_have_attribute("data-insertion", "true")
    page.wait_for_function(
        "([button, left]) => button.getBoundingClientRect().left > left",
        arg=[plus.element_handle(), plus_box["x"] + bounds["width"] / 2],
    )
    page.keyboard.press("Escape")
    page.mouse.up()
    page.wait_for_function(
        """([button, left]) => Math.abs(button.getBoundingClientRect().left - left) < 1""",
        arg=[plus.element_handle(), plus_box["x"]],
    )
    plus.click()
    expect(page.get_by_role("menuitem", name="Finder", exact=True)).to_be_visible()
    page.keyboard.press("Escape")
    page.mouse.move(bounds["x"] + bounds["width"] / 2, bounds["y"] + 20)
    page.mouse.down()
    page.mouse.move(bounds["x"] + bounds["width"] / 2 + 12, bounds["y"] + 20, steps=3)
    page.mouse.move(append_x, plus_box["y"] + 15)
    expect(header.locator(".dock-tab-end")).to_have_attribute("data-insertion", "true")
    add = header.locator(".dock-tab-add")
    add.evaluate("el => Promise.all(el.getAnimations().map(animation => animation.finished))")
    projected_add = add.bounding_box()
    assert projected_add
    add.evaluate("""el => {
      window.addAfterDrop = new Promise(resolve => document.addEventListener('mouseup', () => {
        const positions = [];
        function sample() {
          positions.push(el.getBoundingClientRect().left);
          if (positions.length < 5) requestAnimationFrame(sample);
          else resolve(positions);
        }
        requestAnimationFrame(sample);
      }, {once: true}));
    }""")
    page.mouse.up()
    expect(page.locator(".dock-pane:not([hidden])")).to_have_count(1)
    expect(header.get_by_role("tab").last).to_have_accessible_name("Finder")
    assert page.evaluate("window.addAfterDrop") == pytest.approx([projected_add["x"]] * 5, abs=2)
    assert browser_errors == []


def test_search_trigger_and_popup_share_the_application_center(
    page: Page, workspace_journey: WorkspaceJourney, output_path: str, browser_errors: list[str]
) -> None:
    page.goto(workspace_journey.chats[0].url)
    for name, width, height, density in (
        ("desktop", 1440, 1000, "comfortable"),
        ("narrow-desktop", 860, 900, "comfortable"),
        ("phone-comfortable", 390, 844, "comfortable"),
        ("phone", 390, 844, "compact"),
        ("small-phone", 320, 720, "compact"),
    ):
        page.set_viewport_size({"width": width, "height": height})
        page.evaluate("value => document.documentElement.dataset.listDensity = value", density)
        scrim = page.get_by_test_id("sidebar-scrim")
        if scrim.is_visible() and scrim.get_attribute("tabindex") == "0":
            scrim.click(position={"x": width - 4, "y": 180})
        search = page.get_by_role("button", name="Search or run a command", exact=True)
        app = page.get_by_role("banner", name="Application")
        app_bounds = app.bounding_box()
        trigger_bounds = search.bounding_box()
        assert app_bounds and trigger_bounds
        center = app_bounds["x"] + app_bounds["width"] / 2
        assert abs(trigger_bounds["x"] + trigger_bounds["width"] / 2 - center) < 1
        open_button = app.get_by_role("button", name="Open view", exact=True)
        open_bounds = open_button.bounding_box()
        expect(app.get_by_role("button", name="Settings", exact=True)).to_have_count(0)
        bell_bounds = app.get_by_role("button", name="Notifications", exact=True).bounding_box()
        assert open_bounds and bell_bounds
        if width >= 768:
            assert abs(open_bounds["x"] - trigger_bounds["x"] - trigger_bounds["width"] - 8) < 1
        assert open_bounds["x"] + open_bounds["width"] <= bell_bounds["x"] - 4
        assert trigger_bounds["width"] >= 28
        if width == 390 and density == "compact":
            assert trigger_bounds["width"] >= 110
        if width >= 768:
            expect(open_button).to_have_text("Open")
        expect(open_button.locator("svg")).to_have_count(1)
        _capture(page, output_path, name + "-search-and-open")
        open_button.click()
        expect(page.get_by_role("menuitem", name="Finder", exact=True)).to_be_visible()
        page.keyboard.press("Escape")
        search.click()
        popup = page.get_by_role("dialog", name="Command palette", exact=True)
        expect(popup).to_be_visible()
        popup_bounds = popup.bounding_box()
        assert popup_bounds
        assert abs(popup_bounds["x"] + popup_bounds["width"] / 2 - center) < 1
        assert popup_bounds["y"] >= app_bounds["y"] + app_bounds["height"]
        expect(page.locator('[data-slot="dialog-overlay"]')).to_have_count(0)
        _capture(page, output_path, name + "-centered-search")
        page.get_by_test_id("command-palette-input").press("Escape")
        expect(popup).to_have_count(0)
    assert browser_errors == []


def test_density_preview_cards_and_overflow_scrollbars(
    page: Page, workspace_journey: WorkspaceJourney, output_path: str, browser_errors: list[str]
) -> None:
    first = workspace_journey.chats[0]
    page.set_viewport_size({"width": 1440, "height": 1000})
    page.goto(first.contract.base_url + "/settings/appearance")
    comfortable = page.get_by_test_id("list-density-comfortable")
    compact = page.get_by_test_id("list-density-compact")
    expect(comfortable).to_have_attribute("role", "radio")
    expect(comfortable).to_contain_text("48px rows")
    expect(compact).to_contain_text("36px rows")
    compact.click()
    expect(compact).to_have_attribute("aria-checked", "true")
    comfortable.click()
    expect(comfortable).to_have_attribute("aria-checked", "true")
    _capture(page, output_path, "desktop-density-preview-cards")
    page.set_viewport_size({"width": 390, "height": 844})
    if page.get_by_role("button", name="Close navigation", exact=True).is_visible():
        page.keyboard.press("Control+b")
    expect(page.get_by_role("button", name="Open navigation", exact=True)).to_be_visible()
    page.locator("html").evaluate("el => el.classList.add('dark')")
    compact.scroll_into_view_if_needed()
    expect(compact).to_be_visible()
    _capture(page, output_path, "phone-dark-density-preview-cards")
    page.goto(first.url)
    composer = _view(page, "Chat A").get_by_label("Message the agent")
    composer.fill("A long draft\n" * 35)
    expect(composer).to_have_css("scrollbar-width", "none")
    tabs = page.get_by_role("tablist", name="Views in main")
    expect(tabs).to_have_css("scrollbar-width", "none")
    assert page.locator(".chat-composer-form [data-overlay-scrollbar]").count() == 0
    _capture(page, output_path, "phone-dark-barless-composer")
    assert browser_errors == []


def test_paged_subchats_and_shallow_hierarchy_guides(
    page: Page,
    workspace_journey: WorkspaceJourney,
    browser_contract: BrowserContract,
    output_path: str,
    browser_errors: list[str],
) -> None:
    first, second = workspace_journey.chats
    roots = [{**first.session_snapshot(), "has_sidebar_children": True}, second.session_snapshot()]
    children = []
    for index, parent in enumerate(
        [first.session_id, first.session_id, "child-0", "child-0", "child-0"]
    ):
        children.append(
            {
                **roots[0],
                "id": f"child-{index}",
                "title": f"Child {index}",
                "has_sidebar_children": index == 0,
                "labels": {"omnigent.subchat.conversation_id": f"child-{index}"},
                "branch": {
                    "source_conversation_id": parent,
                    "reference_only": True,
                    "recovery": "replay",
                },
            }
        )
        browser_contract.json(f"/v1/sessions/child-{index}/items", list_payload([]))
    browser_contract.json("/v1/sessions", list_payload(roots))

    def root_children(request):
        after = parse_qs(urlparse(request.url).query).get("after")
        if after == ["child-0"]:
            return list_payload([children[1]])
        return {**list_payload(children[:1]), "has_more": True}

    browser_contract.json(f"/v1/sessions/{first.session_id}/branch-children", root_children)
    browser_contract.json("/v1/sessions/child-0/branch-children", list_payload(children[2:]))
    page.set_viewport_size({"width": 1440, "height": 1000})
    page.goto(first.url)
    root = page.locator(f'aside [data-sidebar-session-id="{first.session_id}"]')
    expander = root.get_by_role("button", name="Expand subchats of Chat A", exact=True)
    expect(expander).to_have_text("")
    expect(expander).to_have_css("cursor", "pointer")
    expander.click()
    expect(page.locator('aside [data-sidebar-session-id="child-0"]')).to_be_visible()
    expect(page.locator('aside [data-sidebar-session-id="child-2"]')).to_have_count(0)
    child = page.locator('aside [data-sidebar-session-id="child-0"]')
    nested = child.get_by_role("button", name="Expand subchats of Child 0", exact=True)
    expect(page.locator('aside [data-sidebar-session-id="child-1"]')).to_have_count(0)
    page.get_by_role("button", name="Load more subchats").click()
    expect(page.locator('aside [data-sidebar-session-id="child-1"]')).to_be_visible()
    expect(nested).to_have_text("")
    nested.click()
    expect(page.locator('aside [data-sidebar-session-id="child-2"]')).to_be_visible()
    _capture(page, output_path, "paged-subchats-and-guides")
    assert browser_errors == []


@pytest.mark.parametrize(
    ("mobile", "button_extent"),
    [
        pytest.param(False, "24px", id="desktop"),
        pytest.param(
            True,
            "44px",
            marks=pytest.mark.browser_context_args(has_touch=True, is_mobile=True),
            id="phone",
        ),
    ],
)
def test_subchat_count_appearance_preference(
    page: Page,
    workspace_journey: WorkspaceJourney,
    output_path: str,
    mobile: bool,
    button_extent: str,
) -> None:
    first, second = workspace_journey.chats
    first.update_session(
        has_sidebar_children=True,
        sidebar_descendants=[
            {
                "id": second.session_id,
                "parent_id": first.session_id,
                "owned": True,
                "status": "idle",
                "updated_at": 100,
                "viewer_last_seen": 100,
                "pending_elicitations_count": 0,
                "latest_error": "clear",
            }
        ],
    )
    page.set_viewport_size({"width": 390 if mobile else 1440, "height": 900})
    page.goto(first.contract.base_url + "/settings/appearance")
    toggle = page.get_by_role("switch", name="Show subchat counts")
    expect(toggle).not_to_be_checked()
    if mobile:
        page.get_by_role("button", name="Open navigation", exact=True).click()
    expander = page.get_by_role("button", name="Expand subchats of Chat A", exact=True)
    expect(expander).to_have_text("")
    expect(expander).to_have_css("width", button_extent)
    expect(expander).to_have_css("height", button_extent)
    _capture(page, output_path, "subchat-counts-off")
    if mobile:
        page.get_by_test_id("sidebar-scrim").click(position={"x": 380, "y": 420})
    toggle.click()
    if mobile:
        page.get_by_role("button", name="Open navigation", exact=True).click()
    counted_expander = page.get_by_role("button", name="Expand subchats of Chat A, 1 subchat")
    expect(counted_expander).to_have_text("1")
    _capture(page, output_path, "subchat-counts-on")
    page.reload()
    expect(toggle).to_be_checked()
    toggle.click()
    if mobile:
        page.get_by_role("button", name="Open navigation", exact=True).click()
    expect(expander).to_have_text("")
