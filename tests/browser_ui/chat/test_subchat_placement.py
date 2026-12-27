# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
# Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
"""Exercise sidebar placement against the existing API contract."""

from typing import Literal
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


def _start_mouse_drag(page: Page, source: Locator) -> None:
    x, y = _point(source)
    page.mouse.move(x, y)
    page.mouse.down()
    page.mouse.move(x + 16, y + 4, steps=4)
    expect(page.locator("[data-sidebar-drag-overlay]")).to_be_visible()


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
        page.mouse.move(*_point(source), steps=4)
        expect(page.locator('[data-placement-over="true"]')).to_have_count(0)
        end_x, end_y = _point(target)
        page.mouse.move(end_x, end_y, steps=8)
        page.mouse.move(end_x + 4, end_y + 1)
        expect(target).to_have_attribute("data-placement-over", "true")
    finally:
        page.mouse.up()
    assert page.evaluate("window.sidebarDragEvents") == []


def _capture_touch_grab(surface: Locator) -> None:
    surface.evaluate("""surface => {
        window.touchDragstarts = 0;
        document.addEventListener('dragstart', () => ++window.touchDragstarts, true);
        const rect = node => {
            if (!node) return null;
            const {x, y, width, height} = node.getBoundingClientRect();
            return {x, y, width, height};
        };
        const viewport = () => ({
            window: [scrollX, scrollY, innerWidth, innerHeight],
            visual: [visualViewport.offsetLeft, visualViewport.offsetTop,
                visualViewport.pageLeft, visualViewport.pageTop, visualViewport.scale],
            sidebarScroll: surface.closest('nav')?.scrollTop
        });
        window.touchTrace = [];
        const capture = e => {
            if (!surface.contains(e.target)) return;
            window.touchGrab = {
                trusted: e.isTrusted, type: e.pointerType, x: e.clientX, y: e.clientY,
                screen: [e.screenX, e.screenY], rect: rect(surface), viewport: viewport()
            };
            document.removeEventListener('pointerdown', capture, true);
        };
        document.addEventListener('pointerdown', capture, true);
        document.addEventListener('touchmove', e => {
            const t = e.touches[0];
            if (t) window.touchTrace.push({
                trusted: e.isTrusted, client: [t.clientX, t.clientY],
                screen: [t.screenX, t.screenY], viewport: viewport(),
                source: rect(surface)
            });
        }, true);
    }""")


def _expected_drag_face(original, start, point, size):
    return {
        "x": point[0] - (start[0] - original["x"]) * size["width"] / original["width"],
        "y": point[1] - (start[1] - original["y"]) * size["height"] / original["height"],
        "width": size["width"],
        "height": size["height"],
    }


def _expect_touch_face(
    page: Page, grab: dict, point: tuple[float, float], presentation: str = "row"
) -> None:
    face = page.locator("[data-sidebar-drag-overlay], .dock-tab-ghost")
    expect(face).to_have_count(1)
    expect(face).to_have_attribute("data-drag-presentation", presentation)
    box = face.bounding_box()
    assert box
    size = grab["rect"] if presentation == "row" else box
    expected = _expected_drag_face(grab["rect"], (grab["x"], grab["y"]), point, size)
    page.wait_for_timeout(100)
    trace = page.evaluate("""() => {
        const rect = node => {
            if (!node) return null;
            const {x, y, width, height} = node.getBoundingClientRect();
            return {x, y, width, height};
        };
        return {
            finger: window.touchTrace.at(-1),
            face: rect(document.querySelector('[data-sidebar-drag-overlay]')),
            target: document.querySelector('[data-placement-over=true]')
                ?.dataset.sidebarSessionId ?? null,
            outline: document.querySelector('[data-sidebar-destination-outline]')
                ?.dataset.sidebarOutlineFor ?? null,
            dock: rect(document.querySelector('.dock-placement-preview')),
            window: [scrollX, scrollY, innerWidth, innerHeight],
            visual: [visualViewport.offsetLeft, visualViewport.offsetTop,
                visualViewport.pageLeft, visualViewport.pageTop, visualViewport.scale]
        };
    }""")
    print(f"touch handoff: {grab=} {point=} {expected=} {trace=}", flush=True)
    page.wait_for_function(
        """expected => {
            const box = document.querySelector('[data-sidebar-drag-overlay]')
                ?.getBoundingClientRect();
            return box && Object.keys(expected)
                .every(key => Math.abs(box[key] - expected[key]) <= 2);
        }""",
        arg=expected,
        timeout=3000,
    )
    actual = face.bounding_box()
    assert actual
    error = {key: round(actual[key] - value, 2) for key, value in expected.items()}
    print(f"touch: source={grab['rect']} start={(grab['x'], grab['y'])} {point=} {error=}")


@pytest.mark.parametrize(
    ("gesture", "layout"),
    [
        pytest.param(
            "mouse",
            "flat",
            marks=[pytest.mark.only_browser("chromium"), pytest.mark.timeout(30)],
        ),
        pytest.param("mouse", "grouped", marks=pytest.mark.only_browser("chromium")),
        pytest.param("mouse", "empty", marks=pytest.mark.only_browser("chromium")),
        pytest.param(
            "touch",
            "flat",
            id="touch",
            marks=[
                pytest.mark.only_browser("chromium"),
                pytest.mark.browser_context_args(has_touch=True, is_mobile=True),
            ],
        ),
    ],
)
def test_pointer_promotion_and_keyboard_nesting(
    page: Page,
    workspace_journey: WorkspaceJourney,
    browser_contract: BrowserContract,
    gesture: str,
    layout: str,
) -> None:
    touch = gesture == "touch"
    original, destination = workspace_journey.chats
    child_id = "placement-child"
    parent_label = "omnigent.sidebar.parent_id"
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

    def sessions(request):
        roots = [
            {
                **chat.session_snapshot(),
                "has_sidebar_children": parent == chat.session_id,
            }
            for chat in workspace_journey.chats
        ]
        if layout == "empty":
            for index, row in enumerate(roots):
                row["labels"] = {"omnigent.pinned": str(index + 1)}
        if "pinned=true" in request.url:
            return list_payload(roots if layout == "empty" else [])
        return list_payload(roots + ([child()] if parent is None else []))

    if layout == "grouped":
        browser_contract.json(
            "/v1/info", {"single_user": True, "features": {"sidebar_grouping_ui": True}}
        )
        page.add_init_script(
            """localStorage.setItem('omnigent:sidebar-view', '{"grouping":"status"}')"""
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
    if gesture == "mouse" and layout == "flat":
        # At the short viewport below, compact density still fits all primary actions.
        page.add_init_script("localStorage.setItem('omnigent:list-density', 'comfortable')")
    page.set_viewport_size({"width": 390 if touch else 1440, "height": 900})
    page.goto(original.url, wait_until="domcontentloaded")

    sidebar = page.get_by_role("complementary", name="Conversations")
    if touch:
        page.get_by_role("button", name="Open navigation", exact=True).click()
    sidebar.get_by_role("button", name="Expand subchats of Chat A", exact=True).click()
    child_row = sidebar.locator(f'[data-sidebar-session-id="{child_id}"]')
    child_link = child_row.get_by_role("link", name="Movable subchat")
    expect(child_row.locator("[data-sidebar-tree-guide]")).to_have_count(1)

    promotion = sidebar.locator('[data-sidebar-drop="sessions-header"]')
    header = promotion.get_by_role(
        "button", name="Working" if layout == "grouped" else "Sessions", exact=True
    )
    section = sidebar.locator("[data-sidebar-sessions-section]")
    if layout == "grouped":
        assert section.get_by_role("heading").count() > 1
    if layout == "empty":
        expect(section.locator("[data-sidebar-session-id]")).to_have_count(0)
    tail = section.locator("[data-sidebar-sessions-tail]")
    face = page.locator("[data-sidebar-drag-overlay]")
    root_outline = page.locator('[data-sidebar-outline-for="top-level"]')
    expect(header).to_be_visible()
    child_link.hover(trial=True)
    rest = (promotion.bounding_box(), child_row.bounding_box())
    section_box = section.bounding_box()
    tail_box = tail.bounding_box()
    assert section_box and tail_box and tail_box["height"] > 60
    assert section_box["y"] == rest[0]["y"]
    nav_box = sidebar.locator("nav").bounding_box()
    assert (
        nav_box
        and abs(
            sum(tail_box[k] for k in ("y", "height")) - sum(nav_box[k] for k in ("y", "height"))
        )
        <= 1
    )
    tail_point = (
        section_box["x"] + section_box["width"] / 2,
        tail_box["y"] + tail_box["height"] - 4,
    )

    def check_pickup():
        expect(header).to_have_accessible_description("Move to top level")
        expect(face).to_be_visible()
        expect(face.locator("[data-sidebar-tree-guide], [data-drop-feedback]")).to_have_count(0)
        assert (promotion.bounding_box(), child_row.bounding_box()) == rest

    def check_header():
        expect(root_outline).to_have_count(1)
        assert root_outline.bounding_box() == section_box
        expect(promotion).to_have_attribute("data-placement-over", "true")
        expect(root_outline.get_by_text("Move to top level", exact=True)).to_be_visible()
        assert (promotion.bounding_box(), child_row.bounding_box()) == rest
        assert writes == []

    if touch:
        start_x, start_y = _point(child_link)
        _capture_touch_grab(child_row.locator(".sidebar-row-surface"))
        with _contact(page, child_link) as contact:
            grab = page.evaluate("window.touchGrab")
            assert grab["trusted"] and grab["type"] == "touch"
            page.wait_for_timeout(350)
            contact.move(start_x - 24, start_y)
            check_pickup()
            target_x, target_y = _point(header)
            for point in [(target_x, target_y), tail_point]:
                contact.move(*point)
                check_header()
                _expect_touch_face(page, grab, point)
        assert page.evaluate("window.touchDragstarts") == 0
    else:
        for cancel in (True, False):
            _start_mouse_drag(page, child_link)
            check_pickup()
            page.mouse.move(*_point(header), steps=8)
            check_header()
            page.mouse.move(*tail_point, steps=8)
            check_header()
            if cancel:
                page.keyboard.press("Escape")
            page.mouse.up()
            if cancel:
                assert writes == []
                expect(child_row.locator("[data-sidebar-tree-guide]")).to_have_count(1)
    expect(face).to_have_count(0)
    expect(root_outline).to_have_count(0)
    expect(header).to_be_visible()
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
        if layout == "flat":
            page.set_viewport_size({"width": 1440, "height": 260})
            child_link.scroll_into_view_if_needed()
            expect(child_link).to_be_in_viewport(ratio=1)
            expect(sidebar.get_by_test_id("settings-button")).to_be_in_viewport(ratio=1)
            _start_mouse_drag(page, child_link)
            nav = sidebar.locator("nav")
            assert (
                nav.evaluate("el => { el.scrollTop = el.scrollHeight; return el.scrollTop }") > 0
            )
            page.mouse.move(*_point(tail))
            expect(root_outline).to_be_visible()
            assert root_outline.bounding_box() == section.bounding_box()
            page.keyboard.press("Escape")
            page.mouse.up()
            assert writes == [None, destination.session_id]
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
    expect(
        page.locator(
            f'[data-sidebar-destination-outline][data-sidebar-outline-for="{destination.session_id}"]'
        )
    ).to_be_visible()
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


@pytest.mark.parametrize("gesture", ["mouse", "keyboard"])
def test_session_project_preview_cancel_and_drop(
    page: Page,
    workspace_journey: WorkspaceJourney,
    browser_contract: BrowserContract,
    gesture: str,
) -> None:
    source, other = workspace_journey.chats
    if gesture == "mouse":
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
    marker = page.locator(
        '[data-sidebar-destination-outline][data-sidebar-outline-for="Documentation"]'
    )
    for cancel in (True, False):
        if gesture == "keyboard":
            link.press("Space")
            for _ in range(3):
                page.keyboard.press("ArrowUp")
                if marker.is_visible():
                    break
        else:
            _start_mouse_drag(page, link)
            page.mouse.move(*_point(folder), steps=12)
        expect(marker).to_be_visible()
        expect(marker).to_have_text("")
        assert writes == []
        if cancel:
            page.keyboard.press("Escape")
            expect(marker).to_have_count(0)
            if gesture == "mouse":
                page.mouse.up()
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
                    page.mouse.up()
            expect(marker).to_have_count(0)
            assert [write["project_id"] for write in writes] == [project["id"]]
            expect(folder.get_by_role("link", name="Chat A")).to_be_visible()

    page.reload()
    _start_mouse_drag(page, folder.get_by_role("link", name="Chat A"))
    if gesture == "mouse":
        pin = sidebar.get_by_test_id("sidebar-pin-drop-zone")
        page.mouse.move(*_point(pin), steps=12)
        expect(pin.locator('[data-drop-feedback="outline"]')).to_be_visible()
    unfile = sidebar.get_by_test_id("sidebar-chats-drop-zone")
    page.mouse.move(*_point(unfile), steps=12)
    feedback = unfile.locator('[data-drop-feedback="outline"]')
    expect(feedback).to_be_visible()
    expect(page.locator("[data-drop-feedback]")).to_have_count(1)
    assert len(writes) == 1
    with page.expect_response(
        lambda r: r.request.method == "PATCH" and r.url.endswith(f"/sessions/{source.session_id}")
    ):
        page.mouse.up()
    assert [write["project_id"] for write in writes] == [project["id"], ""]


@pytest.mark.only_browser("chromium")
def test_mouse_session_drag_scrolls_sidebar_edge(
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
    expect(page.locator("[data-drop-feedback]")).to_have_count(0)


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


@pytest.mark.only_browser("chromium")
@pytest.mark.parametrize(
    ("fraction", "session_title", "motion"),
    [
        (0.25, "Orion field notes", "no-preference"),
        (0.65, "Orion field notes for the December telescope calibration rehearsal", "reduce"),
        (0.40, None, "no-preference"),
    ],
)
def test_tab_and_sidebar_grab_point_parity(
    page: Page,
    workspace_journey: WorkspaceJourney,
    fraction: float,
    session_title: str | None,
    motion: Literal["reduce", "no-preference"],
) -> None:
    """The source name and grab point survive presentation changes, cancellation and drop."""
    parent, source = workspace_journey.chats
    source.update_session(title=session_title, labels={})
    page.emulate_media(reduced_motion=motion)
    title = session_title or "New session"
    page.set_viewport_size({"width": 1440, "height": 900})
    sidebar = page.get_by_role("complementary", name="Conversations")
    row = sidebar.locator(f'[data-sidebar-session-id="{source.session_id}"]')
    link = row.get_by_role("link", name=title, exact=True)
    target = sidebar.locator(f'[data-sidebar-session-id="{parent.session_id}"]')
    pane = page.locator(".dock-pane:visible").first
    # Both source kinds must paint precisely one copy (not a second ghost on handoff).
    faces = page.locator("[data-sidebar-drag-overlay], .dock-tab-ghost")
    page.add_init_script("""(() => {
        window.nativeDragEvents = [];
        window.crossings = [];
        new MutationObserver(records => {
            for (const {target} of records) {
                if (!target.matches('[data-sidebar-drag-overlay]')) continue;
                const count = target.getAnimations().length;
                window.crossings.push([target.dataset.dragPresentation, count]);
            }
        }).observe(document, {subtree: true, attributeFilter: ['data-drag-presentation']});
        document.addEventListener('dragstart', e => {
            if (e.isTrusted) window.nativeDragEvents.push(e.type);
        }, true);
    })()""")
    page.goto(parent.url)

    measurements = []

    def measure(kind, original, start, point):
        expect(faces).to_have_count(1)
        expect(faces).to_be_visible()
        actual = faces.bounding_box()
        assert actual
        presentation = {"strip": "tab", "dock": "pane", "sidebar-return": "row"}.get(kind)
        if kind != "tab":
            expect(faces.get_by_text(title, exact=True)).to_have_count(1)
        if kind == "dock":
            assert actual["width"] == actual["height"]
        if presentation:
            expect(faces).to_have_attribute("data-drag-presentation", presentation)
            # A stationary pointer must keep the admitted face through subsequent layouts.
            frames = faces.evaluate("""async el => {
                const seen = [];
                for (let frame = 0; frame < 8; frame++) {
                    await new Promise(requestAnimationFrame);
                    seen.push(el.isConnected && el.dataset.dragPresentation);
                }
                return seen;
            }""")
            assert set(frames) == {presentation}
        size = actual if kind in ("strip", "dock") else original
        expected = _expected_drag_face(original, start, point, size)
        error = {key: round(actual[key] - value, 2) for key, value in expected.items()}
        measurements.append((kind, error))
        print(f"{fraction=} {kind}: source={original} start={start} point={point} error={error}")

    def start_drag(activator, surface, grab_fraction):
        expect(activator).to_be_visible()
        hit = activator.bounding_box()
        original = surface.bounding_box()
        assert hit and original
        start = (hit["x"] + hit["width"] * grab_fraction, hit["y"] + hit["height"] * 0.5)
        page.mouse.move(*start)
        hit = activator.bounding_box()
        assert hit
        start = (hit["x"] + hit["width"] * grab_fraction, hit["y"] + hit["height"] * 0.5)
        page.mouse.move(*start)
        # Hover controls can affect the source face. Measure it at pointer-down.
        original = surface.bounding_box()
        assert original
        surface.evaluate("""surface => {
            document.addEventListener('pointerdown', e => {
                const {x, y, width, height} = surface.getBoundingClientRect();
                window.grabPoint = {
                    trusted: e.isTrusted, x: e.clientX, y: e.clientY,
                    rect: {x, y, width, height}
                };
            }, {capture: true, once: true});
        }""")
        page.mouse.down()
        down = page.evaluate("window.grabPoint")
        assert down["trusted"]
        original = down["rect"]
        start = (down["x"], down["y"])
        page.mouse.move(start[0] + 16, start[1] + 8, steps=4)
        expect(faces).to_be_visible()
        return original, start

    tab = page.get_by_role("tab", name="Chat A", exact=True)
    original, start = start_drag(
        tab,
        tab.locator("xpath=ancestor::div[contains(@class,'dock-tab-group')][1]"),
        0.65,
    )
    try:
        for point in [(start[0] + 40, start[1] + 60), (start[0] + 100, start[1] + 100)]:
            page.mouse.move(*point, steps=8)
            page.wait_for_timeout(100)
            measure("tab", original, start, point)
    finally:
        page.keyboard.press("Escape")
        page.mouse.up()
    expect(faces).to_have_count(0)

    outline = page.locator(
        f'body [data-sidebar-destination-outline][data-sidebar-outline-for="{parent.session_id}"]'
    )

    def assert_outline_above_face():
        expect(outline).to_be_visible()
        assert outline.evaluate("el => !el.closest('aside')")
        assert outline.evaluate("""el => {
            const face = document.querySelector('[data-sidebar-drag-overlay]');
            const z = node => {
                for (let current = node; current; current = current.parentElement) {
                    const index = getComputedStyle(current).zIndex;
                    if (index !== 'auto') return Number(index);
                }
                return 0;
            };
            return z(el) > z(face);
        }""")

    def dock_state():
        return page.locator(".dock-pane").evaluate_all("""panes => panes.map(pane => ({
            id: pane.dataset.paneId, focused: pane.dataset.focused,
            tabs: Array.from(pane.querySelectorAll('[role=tab]'),
                tab => [tab.id, tab.getAttribute('aria-selected')])
        }))""")

    for cancel in (True, False):
        before = dock_state()
        original, start = start_drag(link, row.locator(".sidebar-row-surface"), fraction)
        lifted = faces.element_handle()
        assert lifted
        try:
            tx, ty = _point(target)
            for point in [(tx, ty), (tx + 12, ty + 2)]:
                page.mouse.move(*point, steps=8)
                page.wait_for_timeout(100)
                measure("sidebar", original, start, point)
            expect(target).to_have_attribute("data-placement-over", "true")
            assert_outline_above_face()
            strip_point = _point(tab)
            page.mouse.move(*strip_point, steps=8)
            expect(faces).to_have_attribute("data-drag-presentation", "tab")
            measure("strip", original, start, strip_point)
            dx, dy = _point(pane)
            for point in [(dx, dy), (dx + 30, dy + 25)]:
                page.mouse.move(*point, steps=8)
                page.wait_for_timeout(100)
                measure("dock", original, start, point)
            expect(page.locator(".dock-placement-preview")).to_be_visible()
            expect(outline).to_have_count(0)
            assert lifted.evaluate("el => el.isConnected")
            page.mouse.move(tx, ty, steps=12)
            page.wait_for_timeout(100)
            measure("sidebar-return", original, start, (tx, ty))
            expect(target).to_have_attribute("data-placement-over", "true")
            assert_outline_above_face()
            assert lifted.evaluate("el => el.isConnected")
            expect(page.locator(".dock-placement-preview")).to_have_count(0)
            page.mouse.move(dx, dy, steps=12)
            page.mouse.move(dx + 2, dy)
            expect(page.locator(".dock-placement-preview")).to_be_visible()
            if cancel:
                page.mouse.move(*start, steps=10)
                expect(faces).to_have_attribute("data-drag-presentation", "row")
                page.keyboard.press("Escape")
            else:
                slot = tab.locator("xpath=ancestor::div[contains(@class,'dock-tab-slot')][1]")
                bounds = slot.bounding_box()
                assert bounds
                page.mouse.move(bounds["x"] + 3, strip_point[1], steps=10)
                expect(faces).to_have_attribute("data-drag-presentation", "tab")
                moved = slot.locator(".dock-tab-group")
                # Wait until the strip's insertion motion settles.
                page.wait_for_function(
                    """el => !el.getAnimations().some(a => a.playState === 'running')""",
                    arg=moved.element_handle(),
                )
                gap = moved.bounding_box()["x"] - bounds["x"]
                assert gap == faces.bounding_box()["width"]
            page.mouse.up()
        finally:
            page.keyboard.press("Escape")
            page.mouse.up()
        expect(faces).to_have_count(0)
        if cancel:
            expect(page).to_have_url(parent.url)
            assert dock_state() == before
        expect(outline).to_have_count(0)
        expect(target).not_to_have_attribute("data-placement-over", "true")
        expect(page.get_by_role("tab", name=title, exact=True)).to_have_count(int(not cancel))
        if cancel:
            link.click()
            expect(page).to_have_url(source.url)
            page.goto(parent.url)
            expect(tab).to_be_visible()

    result = page.get_by_role("tab", name=title, exact=True).locator("..")
    assert result.bounding_box()["width"] == gap

    native_events = page.evaluate("window.nativeDragEvents")
    crossings = page.evaluate("window.crossings")
    assert {kind for kind, _ in crossings} == {"row", "tab", "pane"}
    assert all(count == int(motion != "reduce") for _, count in crossings), crossings
    assert not native_events, (native_events, measurements)
    assert all(abs(error) <= 2 for _, entry in measurements for error in entry.values()), (
        measurements
    )


@pytest.mark.only_browser("chromium")
@pytest.mark.browser_context_args(has_touch=True, is_mobile=True)
def test_touch_sidebar_face_crosses_exposed_mobile_dock_and_returns(
    page: Page, workspace_journey: WorkspaceJourney
) -> None:
    """A single held contact keeps the original face through the drawer scrim."""
    parent, source = workspace_journey.chats
    page.set_viewport_size({"width": 390, "height": 900})
    page.goto(parent.url)
    page.emulate_media(reduced_motion="no-preference")
    sidebar = page.locator('aside[aria-label="Conversations"]')
    source_row = sidebar.locator(f'[data-sidebar-session-id="{source.session_id}"]')
    source_link = source_row.locator(f'a[href="/c/{source.session_id}"]')
    source_surface = source_row.locator(".sidebar-row-surface")
    target = sidebar.locator(f'[data-sidebar-session-id="{parent.session_id}"]')
    face = page.locator("[data-sidebar-drag-overlay], .dock-tab-ghost")
    pane = page.locator(".dock-pane:visible").first
    source_link.wait_for(state="attached")
    # Leave enough time for a trusted touch-down while the drawer is moving.
    page.add_style_tag(content=".conversations-sidebar { transition-duration: 800ms !important; }")
    _capture_touch_grab(source_surface)
    placement_writes = []

    def record_placement(request: Request) -> None:
        if request.method == "PATCH" and request.url.endswith("/placement"):
            placement_writes.append(request.url)

    page.on("request", record_placement)
    page.get_by_role("button", name="Open navigation", exact=True).click()
    # Start as soon as the moving drawer exposes the link center, not once it settles.
    page.wait_for_function(
        """link => {
            const b = link.getBoundingClientRect();
            const x = b.x + b.width / 2, y = b.y + b.height / 2;
            return x > 8 && link.contains(document.elementFromPoint(x, y));
        }""",
        arg=source_link.element_handle(),
        timeout=2000,
    )
    with _contact(page, source_link) as contact:
        grab = page.evaluate("window.touchGrab")
        assert grab["trusted"] and grab["type"] == "touch"
        page.wait_for_timeout(350)
        settled = source_surface.bounding_box()
        assert settled
        assert abs(settled["x"] - grab["rect"]["x"]) > 5, (grab, settled)
        initial_point = (grab["x"] + 20, grab["y"])
        contact.move(*initial_point)
        expect(face).to_be_visible()
        _expect_touch_face(page, grab, initial_point)
        lifted = face.element_handle()
        assert lifted

        side = sidebar.bounding_box()
        dock = pane.bounding_box()
        assert side and dock
        exposed_left = max(side["x"] + side["width"], dock["x"])
        exposed_right = min(390, dock["x"] + dock["width"])
        assert exposed_right - exposed_left > 10, (side, dock)
        dock_x = (exposed_left + exposed_right) / 2
        dock_y = dock["y"] + dock["height"] / 2
        for point in [(dock_x, dock_y), (dock_x, dock_y + 20)]:
            contact.move(*point)
            expect(page.locator(".dock-placement-preview")).to_be_visible()
            _expect_touch_face(page, grab, point, "pane")
            assert lifted.evaluate("el => el.isConnected")

        point = _point(target)
        contact.move(*point)
        expect(target).to_have_attribute("data-placement-over", "true")
        expect(page.locator(".dock-placement-preview")).to_have_count(0)
        expect(page.locator("[data-sidebar-destination-outline]")).to_be_visible()
        _expect_touch_face(page, grab, point)
        assert lifted.evaluate("el => el.isConnected")

        contact.move(dock_x, dock_y)
        expect(page.locator(".dock-placement-preview")).to_be_visible()
        _expect_touch_face(page, grab, (dock_x, dock_y), "pane")

    expect(face).to_have_count(0)
    expect(page.locator(".dock-placement-preview")).to_have_count(0)
    expect(page.locator("[data-sidebar-destination-outline]")).to_have_count(0)
    expect(page.get_by_role("tab", name="Chat B", exact=True)).to_have_count(1)
    assert page.evaluate("window.touchDragstarts") == 0
    assert placement_writes == []
    page.reload()
    expect(page.get_by_role("tab", name="Chat B", exact=True)).to_have_count(1)
