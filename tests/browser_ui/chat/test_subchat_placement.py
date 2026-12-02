# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
# Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
"""Exercise sidebar placement against the existing API contract."""

import pytest
from playwright.sync_api import Locator, Page, Route, expect

from tests.browser_ui.chat.session_contract import list_payload
from tests.browser_ui.chat.test_touch_refinement_iteration import _contact
from tests.browser_ui.chat.test_unified_workspace import WorkspaceJourney
from tests.browser_ui.chat.test_unified_workspace import workspace_journey as workspace_journey
from tests.browser_ui.conftest import BrowserContract


def _point(locator: Locator) -> tuple[float, float]:
    box = locator.bounding_box()
    assert box
    return box["x"] + box["width"] / 2, box["y"] + box["height"] / 2


def _drag_mouse(page: Page, source: Locator, target: Locator) -> None:
    page.evaluate("""() => {
      window.sidebarDragEvents = [];
      for (const type of ['dragstart', 'drop']) {
        document.addEventListener(type, event => {
          window.sidebarDragEvents.push([type, event.isTrusted]);
        }, {capture: true, once: true});
      }
    }""")

    start_x, start_y = _point(source)
    page.mouse.move(start_x, start_y)
    page.mouse.down()
    try:
        page.mouse.move(start_x + 45, start_y + 5, steps=4)
        expect(target).to_be_visible()
        end_x, end_y = _point(target)
        page.mouse.move(end_x, end_y, steps=8)
        page.mouse.move(end_x + 4, end_y + 1)
        expect(target).to_have_attribute("data-placement-over", "true")
    finally:
        page.mouse.up()
    page.wait_for_function("() => window.sidebarDragEvents.length === 2", timeout=5000)
    assert page.evaluate("window.sidebarDragEvents") == [["dragstart", True], ["drop", True]]


@pytest.mark.parametrize(
    "gesture",
    [
        "native-drop",
        pytest.param(
            "mouse",
            marks=[pytest.mark.only_browser("chromium"), pytest.mark.timeout(30)],
        ),
        pytest.param(
            "touch",
            id="touch",
            marks=[
                pytest.mark.only_browser("chromium"),
                pytest.mark.browser_context_args(has_touch=True, is_mobile=True),
            ],
        ),
    ],
)
def test_native_drop_promotion_and_keyboard_nesting(
    page: Page,
    workspace_journey: WorkspaceJourney,
    browser_contract: BrowserContract,
    gesture: str,
) -> None:
    touch = gesture == "touch"
    original, destination = workspace_journey.chats
    child_id = "placement-child"
    parent_label = "omnigent.subchat.sidebar_parent_id"
    parent: str | None = original.session_id
    writes: list[str | None] = []

    def child():
        return {
            **original.session_snapshot(),
            "id": child_id,
            "title": "Movable subchat",
            "labels": {"omnigent.subchat.conversation_id": child_id, parent_label: parent or ""},
            "branch": {
                "source_conversation_id": original.session_id,
                "reference_only": True,
                "recovery": "replay",
            },
        }

    def sessions(_):
        return list_payload(
            [
                {
                    **chat.session_snapshot(),
                    "has_sidebar_children": parent == chat.session_id,
                }
                for chat in workspace_journey.chats
            ]
            + ([child()] if parent is None else [])
        )

    def place(route: Route):
        nonlocal parent
        assert route.request.method == "PATCH"
        parent = route.request.post_data_json["parent_id"]
        writes.append(parent)
        route.fulfill(status=204)

    browser_contract.json("/v1/sessions", sessions)
    for chat in workspace_journey.chats:
        browser_contract.json(
            f"/v1/sessions/{chat.session_id}/branch-children",
            lambda _, chat=chat: list_payload([child()] if parent == chat.session_id else []),
        )
    browser_contract.json(f"/v1/sessions/{child_id}/items", list_payload([]))
    browser_contract.json(f"/v1/sessions/{child_id}", lambda _: child())
    browser_contract.route(f"{browser_contract.base_url}/v1/sessions/{child_id}/placement", place)
    page.set_viewport_size({"width": 390 if touch else 1440, "height": 900})
    page.goto(original.url, wait_until="domcontentloaded")

    sidebar = page.get_by_role("complementary", name="Conversations")
    if touch:
        page.get_by_role("button", name="Open navigation", exact=True).click()
    sidebar.get_by_role("button", name="Expand subchats of Chat A", exact=True).click()
    child_row = sidebar.locator(f'[data-sidebar-session-id="{child_id}"]')
    child_link = child_row.get_by_role("link", name="Movable subchat")
    expect(child_row.locator("[data-sidebar-tree-guide]")).to_have_count(1)

    promotion = sidebar.locator('[data-sidebar-drop="subchat-placement"]')
    if touch:
        start_x, start_y = _point(child_link)
        with _contact(page, child_link) as contact:
            page.wait_for_timeout(350)
            contact.move(start_x - 24, start_y)
            expect(promotion).to_be_visible()
            contact.move(*_point(promotion))
            expect(promotion).to_have_attribute("data-placement-over", "true")
    elif gesture == "mouse":
        _drag_mouse(page, child_link, promotion)
    else:
        transfer = page.evaluate_handle("new DataTransfer()")
        drag_event = {"dataTransfer": transfer}
        child_link.dispatch_event("dragstart", drag_event)
        expect(promotion).to_be_visible()
        promotion.dispatch_event("dragover", drag_event)
        expect(promotion).to_have_attribute("data-placement-over", "true")
        promotion.dispatch_event("drop", drag_event)
    expect(promotion).to_have_count(0)
    expect(child_link).to_be_visible()
    expect(child_row.locator("[data-sidebar-tree-guide]")).to_have_count(0)
    assert writes == [None]

    destination_row = sidebar.locator(f'[data-sidebar-session-id="{destination.session_id}"]')

    if gesture == "mouse":
        _drag_mouse(page, child_link, destination_row)
        expect(
            destination_row.get_by_role("button", name="Collapse subchats of Chat B")
        ).to_be_visible()
        expect(child_row.locator("[data-sidebar-tree-guide]")).to_have_count(1)
        assert writes == [None, destination.session_id]
        expect(page).to_have_url(original.url)
        return

    def pick_destination():
        child_link.press("Space")
        expect(child_row).to_have_css("opacity", "0.4")
        direction = (
            "ArrowDown" if _point(destination_row)[1] > _point(child_link)[1] else "ArrowUp"
        )
        page.keyboard.press(direction)
        expect(sidebar.locator('[data-placement-over="true"]')).to_have_count(1)
        if destination_row.get_attribute("data-placement-over") != "true":
            page.keyboard.press(direction)
        expect(destination_row).to_have_attribute("data-placement-over", "true")

    pick_destination()
    expect(destination_row.get_by_text("Nest under Chat B")).to_be_visible()
    page.keyboard.press("Escape")
    expect(destination_row).not_to_have_attribute("data-placement-over", "true")
    expect(child_link).to_be_focused()
    assert writes == [None]

    pick_destination()
    page.keyboard.press("Space")
    expect(
        destination_row.get_by_role("button", name="Collapse subchats of Chat B")
    ).to_be_visible()
    expect(child_row.locator("[data-sidebar-tree-guide]")).to_have_count(1)
    expect(child_link).to_be_focused()
    assert writes == [None, destination.session_id]
    expect(page).to_have_url(original.url)
