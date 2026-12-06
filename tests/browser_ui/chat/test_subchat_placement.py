# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
# Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
"""Exercise sidebar placement against the existing API contract."""

from urllib.parse import parse_qs, urlparse

import pytest
from playwright.sync_api import Locator, Page, Request, Route, expect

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
        child_row.dispatch_event("dragover", drag_event)
        expect(sidebar.locator("[data-placement-over=true]")).to_have_count(0)
        promotion.dispatch_event("dragover", drag_event)
        expect(promotion).to_have_attribute("data-placement-over", "true")
        expect(promotion.locator('[data-drop-feedback="folder"]')).to_be_visible()
        assert writes == []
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
    expect(destination_row.locator('[data-drop-feedback="folder"]')).to_be_visible()
    expect(destination_row.get_by_text("Nest under Chat B")).to_have_count(0)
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
    page.get_by_role("button", name="Undo", exact=True).click()
    expect(child_row.locator("[data-sidebar-tree-guide]")).to_have_count(0)
    assert writes == [None, destination.session_id, None]


@pytest.mark.parametrize("gesture", ["native", "keyboard"])
def test_session_project_preview_cancel_and_drop(
    page: Page,
    workspace_journey: WorkspaceJourney,
    browser_contract: BrowserContract,
    gesture: str,
) -> None:
    source, other = workspace_journey.chats
    if gesture == "native":
        other.update_session(labels={"omnigent.pinned": "10"})
    project = {"id": "project-docs", "name": "Documentation"}

    def sessions(request: Request):
        query = parse_qs(urlparse(request.url).query)
        rows = [chat.session_snapshot() for chat in workspace_journey.chats]
        if query.get("visibility") == ["shared"]:
            rows = []
        if query.get("pinned") == ["true"]:
            rows = [row for row in rows if row["labels"].get("omnigent.pinned")]
        if query.get("project"):
            rows = [row for row in rows if row.get("project_id") == project["id"]]
        return list_payload(rows)

    browser_contract.json("/v1/sessions", sessions)
    browser_contract.json("/v1/projects", list_payload([project]))
    browser_contract.json("/v1/sessions/projects", [project])
    writes = []

    def update(route: Route):
        if route.request.method != "PATCH":
            route.fallback()
            return
        writes.append(route.request.post_data_json)
        source.update_session(project_id=writes[-1]["project_id"])
        route.fulfill(json=source.session_snapshot())

    browser_contract.route(f"{browser_contract.base_url}/v1/sessions/{source.session_id}", update)
    page.goto(source.url)
    sidebar = page.get_by_role("complementary", name="Conversations")
    projects = sidebar.get_by_role("button", name="Projects", exact=True)
    if projects.get_attribute("aria-expanded") == "false":
        projects.click()
    folder = sidebar.locator('[data-sidebar-drop-name="Documentation"]')
    link = sidebar.get_by_role("link", name="Chat A", exact=True)
    marker = folder.locator('[data-drop-feedback="folder"]')
    for cancel in (True, False):
        transfer = page.evaluate_handle("new DataTransfer()")
        event = {"dataTransfer": transfer}
        if gesture == "keyboard":
            link.press("Space")
            for _ in range(3):
                page.keyboard.press("ArrowUp")
                if marker.is_visible():
                    break
        else:
            link.dispatch_event("dragstart", event)
            folder.dispatch_event("dragover", event)
        expect(marker).to_be_visible()
        expect(marker).to_have_text("")
        assert writes == []
        if cancel:
            page.keyboard.press("Escape")
            expect(marker).to_have_count(0)
            folder.dispatch_event("drop", event)
            assert writes == []
        else:
            with page.expect_response(
                lambda response: (
                    response.request.method == "PATCH"
                    and response.url.endswith(f"/sessions/{source.session_id}")
                )
            ):
                if gesture == "keyboard":
                    page.keyboard.press("Space")
                else:
                    folder.dispatch_event("drop", event)
            expect(marker).to_have_count(0)
            assert [write["project_id"] for write in writes] == [project["id"]]
            expect(folder.get_by_role("link", name="Chat A")).to_be_visible()

    page.reload()
    event = {"dataTransfer": page.evaluate_handle("new DataTransfer()")}
    folder.get_by_role("link", name="Chat A").dispatch_event("dragstart", event)
    if gesture == "native":
        pin = sidebar.get_by_test_id("sidebar-pin-drop-zone")
        pin.dispatch_event("dragover", event)
        expect(pin.locator('[data-drop-feedback="outline"]')).to_be_visible()
        unfile = sidebar.get_by_test_id("sidebar-ungroup-drop-zone")
        appearance = "folder"
    else:
        unfile = sidebar.get_by_test_id("sidebar-chats-drop-zone")
        appearance = "outline"
    unfile.dispatch_event("dragover", event)
    expect(unfile.locator(f'[data-drop-feedback="{appearance}"]')).to_be_visible()
    expect(sidebar.locator("[data-drop-feedback]")).to_have_count(1)
    assert len(writes) == 1
    with page.expect_response(
        lambda r: r.request.method == "PATCH" and r.url.endswith(f"/sessions/{source.session_id}")
    ):
        unfile.dispatch_event("drop", event)
    assert [write["project_id"] for write in writes] == [project["id"], ""]


@pytest.mark.only_browser("chromium")
def test_native_session_drag_scrolls_sidebar_edge(
    page: Page, workspace_journey: WorkspaceJourney, browser_contract: BrowserContract
) -> None:
    source, _ = workspace_journey.chats
    projects = [{"id": f"docs-{n}", "name": f"Documentation {n:02}"} for n in range(40)]
    browser_contract.json("/v1/projects", list_payload(projects))
    browser_contract.json("/v1/sessions/projects", projects)
    page.set_viewport_size({"width": 1280, "height": 650})
    page.goto(source.url)
    sidebar = page.get_by_role("complementary", name="Conversations")
    toggle = sidebar.get_by_role("button", name="Projects", exact=True)
    if toggle.get_attribute("aria-expanded") == "false":
        toggle.click()
    link = sidebar.get_by_role("link", name="Chat A", exact=True)
    link.scroll_into_view_if_needed()
    nav = sidebar.locator("nav[data-scrollbar=hidden]")
    start = nav.evaluate("el => el.scrollTop")
    assert start > 100
    bounds = nav.bounding_box()
    assert bounds
    x, y = _point(link)
    page.mouse.move(x, y)
    page.mouse.down()
    try:
        page.mouse.move(x + 32, y, steps=4)
        edge = bounds["y"] + 6
        page.mouse.move(x, edge, steps=10)
        page.mouse.move(x + 2, edge)
        page.wait_for_function(
            "start => document.querySelector('[data-testid=sidebar-conversation-list]')"
            ".closest('nav').scrollTop < start - 60",
            arg=start,
            timeout=4000,
        )
    finally:
        page.keyboard.press("Escape")
        page.mouse.up()
    expect(sidebar.locator("[data-drop-feedback]")).to_have_count(0)


@pytest.mark.only_browser("chromium")
@pytest.mark.parametrize("image_ready", [True, False], ids=["custom-face", "native-fallback"])
def test_native_session_face_crosses_sidebar_and_dock(
    page: Page, workspace_journey: WorkspaceJourney, image_ready: bool
) -> None:
    parent, source = workspace_journey.chats
    source.update_session(title="Test Intent")
    page.goto(parent.url)
    sidebar = page.get_by_role("complementary", name="Conversations")
    link = sidebar.get_by_role("link", name="Test Intent", exact=True)
    row = sidebar.locator(f'[data-sidebar-session-id="{parent.session_id}"]')
    face = page.locator("[data-sidebar-drag-overlay]")
    if not image_ready:
        sidebar.locator("img[draggable=false][width='1']").evaluate(
            "img => img.removeAttribute('src')"
        )
    page.evaluate("""() => {
        window.nativeImages = [];
        document.addEventListener('dragstart', e => {
            window.dragTypes = Array.from(e.dataTransfer.types);
            window.dragPayload = e.isTrusted && JSON.parse(
                e.dataTransfer.getData('application/x-omnigent-conversation')).id;
        }, {once: true});
        const paint = DataTransfer.prototype.setDragImage;
        DataTransfer.prototype.setDragImage = function(image, x, y) {
            nativeImages.push([image.isConnected, image.complete,
                image.naturalWidth, image.naturalHeight]);
            paint.call(this, image, x, y);
        };
    }""")
    x, y = _point(link)
    page.mouse.move(x, y)
    page.mouse.down()
    try:
        page.mouse.move(x + 25, y, steps=4)
        px, py = _point(row)
        page.mouse.move(px, py, steps=8)
        page.mouse.move(px + 1, py)
        expect(row).to_have_attribute("data-placement-over", "true")
        expect(face).to_have_count(int(image_ready))
        assert page.evaluate("dragPayload") == source.session_id
        assert page.evaluate("dragTypes") == ["application/x-omnigent-conversation"]
        assert page.evaluate("nativeImages") == ([[True, True, 1, 1]] if image_ready else [])
        lifted = face.element_handle() if image_ready else None
        if lifted:
            box = row.bounding_box()
            assert box
            edge = round(box["y"])
            positions = []
            for delta in (-2, 0, 2, -1):
                page.mouse.move(px, edge + delta)
                page.mouse.move(px + 1, edge + delta)
                positions.append(lifted.evaluate("e => e.getBoundingClientRect().top"))
            assert max(positions) - min(positions) <= 6, positions
        dx, dy = _point(page.locator(".dock-pane:visible").first)
        page.mouse.move(dx, dy, steps=12)
        page.mouse.move(dx + 1, dy)
        expect(page.locator(".dock-placement-preview")).to_be_visible()
        expect(page.locator(".dock-tab-ghost")).to_have_count(0)
        expect(face).to_have_count(int(image_ready))
        if lifted:
            assert lifted.evaluate(
                """(e, [x, y]) => {
                const b = e.getBoundingClientRect();
                return e.isConnected && b.left <= x && x <= b.right && b.top <= y && y <= b.bottom;
            }""",
                [dx + 1, dy],
            )
        page.mouse.move(px, py, steps=12)
        page.mouse.move(px + 1, py)
        expect(row).to_have_attribute("data-placement-over", "true")
        expect(page.locator(".dock-placement-preview")).to_have_count(0)
        if lifted:
            assert lifted.evaluate(
                "e => e === document.querySelector('[data-sidebar-drag-overlay]')"
            )
            page.mouse.move(dx, dy, steps=12)
            page.mouse.move(dx + 1, dy)
            expect(page.locator(".dock-placement-preview")).to_be_visible()
            page.mouse.up()
    finally:
        page.keyboard.press("Escape")
        page.mouse.up()
    expect(face).to_have_count(0)
    expect(row).not_to_have_attribute("data-placement-over", "true")
    if image_ready:
        expect(page.get_by_role("tab", name="Test Intent", exact=True)).to_have_count(1)
    else:
        expect(page).to_have_url(parent.url)


def test_keyboard_pin_order_previews_then_persists(
    page: Page, workspace_journey: WorkspaceJourney, browser_contract: BrowserContract
) -> None:
    first, second = workspace_journey.chats
    label = "omnigent.pinned"
    first.update_session(labels={label: "10"})
    second.update_session(labels={label: "20"})
    writes = []

    def reorder(route: Route):
        if route.request.method != "PATCH":
            route.fallback()
            return
        labels = route.request.post_data_json["labels"]
        writes.append(labels)
        second.update_session(labels=labels)
        route.fulfill(json=second.session_snapshot())

    url = f"{browser_contract.base_url}/v1/sessions/{second.session_id}"
    browser_contract.route(url, reorder)
    page.goto(first.url)
    pinned = page.get_by_test_id("sidebar-pin-drop-zone")
    link = pinned.get_by_role("link", name="Chat B", exact=True)
    link.press("Space")
    marker = pinned.get_by_test_id("pin-order-insertion")
    for _ in range(3):
        page.keyboard.press("ArrowUp")
        if marker.is_visible():
            break
    expect(marker).to_be_visible()
    assert writes == []
    with page.expect_response(lambda r: r.request.method == "PATCH" and r.url == url):
        page.keyboard.press("Space")
    assert len(writes) == 1 and int(writes[0][label]) < 10
    page.reload()
    expect(pinned.get_by_role("link").first).to_have_accessible_name("Chat B")


@pytest.mark.parametrize("motion", ["no-preference", "reduce"])
def test_blur_cancels_project_header_order_before_release(
    page: Page, workspace_journey: WorkspaceJourney, browser_contract: BrowserContract, motion: str
) -> None:
    page.emulate_media(reduced_motion=motion)
    projects = [{"id": "one", "name": "Alpha"}, {"id": "two", "name": "Beta"}]
    writes = []
    browser_contract.json("/v1/projects", list_payload(projects))
    browser_contract.json("/v1/sessions/projects", projects)

    def save(route: Route):
        if route.request.method != "PUT":
            route.fallback()
            return
        writes.append(route.request.post_data_json["ordered_project_ids"])
        route.fulfill(json={"ordered_project_ids": writes[-1], "sort_mode": "manual"})

    url = f"{browser_contract.base_url}/v1/projects/order"
    browser_contract.route(url, save)
    page.goto(workspace_journey.chats[0].url)
    sidebar = page.get_by_role("complementary", name="Conversations")
    toggle = sidebar.get_by_role("button", name="Projects", exact=True)
    if toggle.get_attribute("aria-expanded") == "false":
        toggle.click()
    source = sidebar.locator('[data-project-order-name="Beta"]')
    target = sidebar.locator('[data-project-order-name="Alpha"]')
    marker = sidebar.get_by_test_id("project-order-insertion")
    for cancel in (True, False):
        page.mouse.move(*_point(source))
        page.mouse.down()
        page.mouse.move(*_point(target), steps=10)
        expect(marker).to_be_visible()
        moving = sidebar.locator('[data-sidebar-drop-name="Alpha"] > [data-sidebar-reorder-face]')
        page.wait_for_function(
            "e => new DOMMatrix(getComputedStyle(e).transform).m42 > 0",
            arg=moving.element_handle(),
        )
        duration = moving.evaluate("e => parseFloat(getComputedStyle(e).transitionDuration)")
        if motion == "reduce":
            assert duration < 0.001
        else:
            assert 0 < duration < 0.3
        expect(page.locator("[data-sidebar-drag-overlay] .sidebar-row-surface")).to_be_visible()
        assert writes == []
        if cancel:
            page.evaluate("window.dispatchEvent(new Event('blur'))")
            expect(marker).to_have_count(0)
            expect(source).to_have_css("opacity", "1")
            page.mouse.up()
            expect(sidebar.locator("[data-project-order-name]").first).to_have_text("Alpha")
        else:
            with page.expect_response(lambda r: r.request.method == "PUT" and r.url == url):
                page.mouse.up()
    assert writes == [["two", "one"]]
