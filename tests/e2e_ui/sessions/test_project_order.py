"""Personal project ordering through the sidebar and persisted API."""

import json
import re
import uuid

import httpx
import pytest
from playwright.sync_api import Locator, Page, Route, expect

from tests.e2e_ui.conftest import fetch_with_retry


def test_drag_project_order_persists_and_resets(
    page: Page,
    seeded_session: tuple[str, str],
) -> None:
    base_url, session_id = seeded_session
    prefix = f"Order-{uuid.uuid4().hex[:6]}"
    names = [f"{prefix} {suffix}" for suffix in ("BUG", "DOC", "WORK")]
    ids = []
    for name in names:
        response = httpx.post(f"{base_url}/v1/projects", json={"name": name})
        response.raise_for_status()
        ids.append(response.json()["id"])
    try:
        page.goto(f"{base_url}/c/{session_id}")
        group = page.get_by_role("button", name="Projects", exact=True)
        if group.get_attribute("aria-expanded") == "false":
            group.click()
        header = page.locator('button[data-slot="context-menu-trigger"]').filter(has_text=names[2])
        header.hover()
        # A normal click and Enter keep their expand/collapse behavior.
        header.click()
        expect(header).to_have_attribute("aria-expanded", "true")
        header.press("Enter")
        expect(header).to_have_attribute("aria-expanded", "false")
        header.click()
        expect(header).to_have_attribute("aria-expanded", "true")
        expect(page.locator(".lucide-grip-vertical")).to_have_count(0)
        source = page.get_by_role("button", name=names[2], exact=True)
        target = page.get_by_role("button", name=names[0], exact=True)
        start = source.bounding_box()
        end = target.bounding_box()
        assert start and end
        page.mouse.move(start["x"] + start["width"] / 2, start["y"] + start["height"] / 2)
        page.mouse.down()
        page.mouse.move(start["x"] + start["width"] / 2, start["y"] - 8, steps=3)
        page.mouse.move(end["x"] + end["width"] / 2, end["y"] + end["height"] / 2, steps=10)
        expect(page.get_by_test_id("project-order-insertion")).to_be_visible()
        with page.expect_response(
            lambda r: r.url.endswith("/v1/projects/order") and r.request.method == "PUT"
        ) as saved:
            page.mouse.up()
        assert saved.value.ok
        stored = saved.value.json()["ordered_project_ids"]
        assert [id for id in stored if id in ids] == [ids[2], ids[0], ids[1]]
        expect(header).to_have_attribute("aria-expanded", "true")
        page.reload()
        expect(header).to_have_attribute("aria-expanded", "true")
        headers = page.locator(f'button[data-project-order-name^="{prefix}"]')
        expect(headers).to_have_count(3)
        for index, name in enumerate((names[2], names[0], names[1])):
            expect(headers.nth(index)).to_have_attribute("data-project-order-name", name)

        # Keyboard sorting shares the same persistence path.
        keyboard_header = page.get_by_role("button", name=names[2], exact=True)
        keyboard_header.focus()
        keyboard_header.press("Space")
        expect(keyboard_header).to_have_attribute("aria-pressed", "true")
        keyboard_header.press("ArrowDown")
        expect(page.get_by_test_id("project-order-insertion")).to_be_visible()
        with page.expect_response(
            lambda r: r.url.endswith("/v1/projects/order") and r.request.method == "PUT"
        ) as saved:
            keyboard_header.press("Space")
        assert saved.value.ok
        assert [id for id in saved.value.json()["ordered_project_ids"] if id in ids] == ids[
            :1
        ] + ids[2:] + ids[1:2]

        # Reset through the web UI restores alphabetical discovery.
        group.hover()
        page.get_by_test_id("project-list-actions").click()
        page.get_by_role("menuitem", name="Sort projects by", exact=True).hover()
        expect(page.get_by_role("menuitemradio", name="Manual order", exact=True)).to_be_checked()
        with page.expect_response(
            lambda r: r.url.endswith("/v1/projects/order") and r.request.method == "PUT"
        ) as reset:
            page.get_by_role("menuitemradio", name="Alphabetically", exact=True).click()
        assert reset.value.json()["sort_mode"] == "alphabetical"
        assert (
            reset.value.json()["ordered_project_ids"] == saved.value.json()["ordered_project_ids"]
        )
        for index, name in enumerate(names):
            expect(headers.nth(index)).to_have_attribute("data-project-order-name", name)
        # The saved manual order survives alphabetical mode and a full reload.
        page.reload()
        group.hover()
        page.get_by_test_id("project-list-actions").click()
        page.get_by_role("menuitem", name="Sort projects by", exact=True).hover()
        expect(
            page.get_by_role("menuitemradio", name="Alphabetically", exact=True)
        ).to_be_checked()
        with page.expect_response(
            lambda r: r.url.endswith("/v1/projects/order") and r.request.method == "PUT"
        ) as manual:
            page.get_by_role("menuitemradio", name="Manual order", exact=True).click()
        assert manual.value.json() == saved.value.json()
        for index, name in enumerate((names[0], names[2], names[1])):
            expect(headers.nth(index)).to_have_attribute("data-project-order-name", name)
        # A session drag still files the session into a project.
        sessions = page.get_by_role("button", name="Sessions", exact=True)
        if sessions.get_attribute("aria-expanded") == "false":
            sessions.click()
        row = page.locator(f'a[href="/c/{session_id}"]').first
        expect(row).to_be_visible()
        source_box = row.bounding_box()
        destination_box = (
            page.locator('button[data-slot="context-menu-trigger"]')
            .filter(
                has_text=names[1],
            )
            .bounding_box()
        )
        assert source_box and destination_box
        x = source_box["x"] + source_box["width"] / 2
        y = source_box["y"] + source_box["height"] / 2
        page.mouse.move(x, y)
        page.mouse.down()
        page.mouse.move(x + 10, y, steps=3)
        page.mouse.move(
            destination_box["x"] + destination_box["width"] / 2,
            destination_box["y"] + destination_box["height"] / 2,
            steps=10,
        )
        with page.expect_response(
            lambda r: f"/v1/sessions/{session_id}" in r.url and r.request.method == "PATCH",
        ) as filed:
            page.mouse.up()
        assert filed.value.ok
        assert httpx.get(f"{base_url}/v1/sessions/{session_id}").json()["project_id"] == ids[1]
    finally:
        for id in ids:
            httpx.delete(f"{base_url}/v1/projects/{id}")
        httpx.put(f"{base_url}/v1/projects/order", json={"ordered_project_ids": None})


def _open_drag_sidebar(
    page: Page, base_url: str, session_id: str, other_id: str, peek: bool
) -> None:
    page.set_viewport_size({"width": 1280, "height": 1000})
    if not peek:
        page.goto(f"{base_url}/c/{session_id}")
        return

    # The workbench has no hover-peek. Exercise the retained legacy grid shell.
    grid = [
        {"id": "drag-preview", "layout": {"axis": "columns", "children": [session_id, other_id]}}
    ]
    page.add_init_script(
        "localStorage.setItem('omnigent:session-grids:'+location.origin+':local',"
        + json.dumps(json.dumps(grid))
        + ")"
    )

    def enable_grid(route: Route) -> None:
        response = fetch_with_retry(route)
        info = response.json()
        info.setdefault("features", {})["grid_sessions_display_ui"] = True
        route.fulfill(response=response, json=info)

    page.route("**/v1/info", enable_grid)
    page.goto(f"{base_url}/grid/drag-preview")
    expect(page.get_by_test_id("grid-workspace")).to_be_visible(timeout=30_000)


def _peek_sidebar(page: Page) -> None:
    # The legacy grid retains the toggle shortcut, but no close button.
    page.keyboard.press("Control+Alt+BracketLeft")
    aside = page.locator("aside.conversations-sidebar")
    expect(aside).to_have_attribute("data-collapsed", "true")
    page.get_by_role("button", name="Open sidebar", exact=True).hover()
    expect(aside).to_have_class(re.compile("is-peek"))
    expect(aside).to_have_css("pointer-events", "auto")


def _assert_preview_follows_in_neutral_space(
    page: Page, overlay: Locator, grab_offset: tuple[float, float]
) -> tuple[float, float]:
    sidebar = page.get_by_label("Conversations", exact=True).bounding_box()
    assert sidebar
    # A blank part of the sidebar stays inside the floating peek card without
    # activating a folder or session destination.
    x = sidebar["x"] + sidebar["width"] / 2
    y = sidebar["y"] + sidebar["height"] - 120
    points = [(x, y), (x + 30, y - 25), (x - 20, y + 25)]
    for point_x, point_y in points:
        assert page.evaluate(
            """([x,y]) => !document.elementFromPoint(x,y)
                ?.closest('[data-sidebar-drop], [data-sidebar-session-id]')""",
            [point_x, point_y],
        ), "drag movement check must use neutral space"
    page.mouse.move(*points[0], steps=10)
    page.wait_for_timeout(150)
    first = overlay.bounding_box()
    assert first
    # Both docked and legacy peek layouts preserve the pointer-down hotspot.
    assert abs(x - first["x"] - grab_offset[0]) < 2
    assert abs(y - first["y"] - grab_offset[1]) < 2
    for point_x, point_y in points[1:]:
        page.mouse.move(point_x, point_y, steps=10)
        page.wait_for_function(
            """({x, y}) => {
                const rect = document.querySelector('[data-sidebar-drag-overlay]')
                    ?.getBoundingClientRect();
                return rect && Math.abs(rect.x - x) < 3 && Math.abs(rect.y - y) < 3;
            }""",
            arg={"x": first["x"] + point_x - x, "y": first["y"] + point_y - y},
            timeout=3000,
        )
    return x - first["x"], y - first["y"]


@pytest.mark.parametrize("peek", [False, True])
def test_project_drag_preview_keeps_grab_offset(
    page: Page,
    seeded_session_pair: tuple[str, str, str],
    peek: bool,
) -> None:
    """Dragging preserves open folders and anchors the preview at the grab point."""
    base_url, session_id, other_id = seeded_session_pair
    prefix = f"Follow-{uuid.uuid4().hex[:6]}"
    names = [f"{prefix} {suffix}" for suffix in ("A", "B", "C", "Z")]
    ids = []
    for name in names:
        response = httpx.post(f"{base_url}/v1/projects", json={"name": name})
        response.raise_for_status()
        ids.append(response.json()["id"])
    try:
        _open_drag_sidebar(page, base_url, session_id, other_id, peek)
        group = page.get_by_role("button", name="Projects", exact=True)
        if group.get_attribute("aria-expanded") == "false":
            group.click()
        expanded_names = [names[0], names[2], names[3]]
        for name in expanded_names:
            header = page.get_by_role("button", name=name, exact=True)
            header.click()
            expect(header).to_have_attribute("aria-expanded", "true")
            # Folder loading placeholders have a different height from empty rows.
            expect(
                header.locator("xpath=ancestor::section[1]").get_by_text(
                    "No sessions. Start a", exact=False
                )
            ).to_be_visible()
        if peek:
            _peek_sidebar(page)
        source = page.get_by_role("button", name=names[-1], exact=True)
        source.click(trial=True)
        box = source.locator(
            "xpath=ancestor::*[contains(@class, 'sidebar-row-surface')][1]"
        ).bounding_box()
        assert box is not None
        grab_x = box["x"] + box["width"] - 70
        grab_y = box["y"] + box["height"] / 2
        page.mouse.move(grab_x, grab_y)
        page.mouse.down()
        page.mouse.move(grab_x + 12, grab_y + 12, steps=3)
        overlay = page.locator("[data-sidebar-drag-overlay]")
        expect(overlay).to_be_visible()
        for name in names:
            header = page.get_by_role("button", name=name, exact=True)
            expect(header).to_have_attribute(
                "aria-expanded",
                "true" if name in expanded_names else "false",
            )
            if name in expanded_names:
                expect(
                    header.locator("xpath=ancestor::section[1]").get_by_text(
                        "No sessions. Start a",
                        exact=False,
                    )
                ).to_be_visible()
        expect(overlay).to_contain_text(names[-1])
        _assert_preview_follows_in_neutral_space(
            page, overlay, (grab_x - box["x"], grab_y - box["y"])
        )
        preview = overlay.bounding_box()
        assert preview is not None
        assert abs(preview["width"] - box["width"]) < 3
        page.keyboard.press("Escape")
        page.mouse.up()
        expect(overlay).to_have_count(0)
        if peek:
            page.mouse.move(900, 500)
            expect(page.locator("aside.conversations-sidebar")).not_to_have_class(
                re.compile("is-peek")
            )
            page.get_by_role("button", name="Open sidebar", exact=True).click()
        for name in names:
            expect(page.get_by_role("button", name=name, exact=True)).to_have_attribute(
                "aria-expanded",
                "true" if name in expanded_names else "false",
            )
    finally:
        page.keyboard.press("Escape")
        page.mouse.up()
        for id in ids:
            httpx.delete(f"{base_url}/v1/projects/{id}")


@pytest.mark.parametrize("peek", [False, True])
def test_filed_session_drag_preview_keeps_grab_offset(
    page: Page,
    seeded_session_pair: tuple[str, str, str],
    peek: bool,
) -> None:
    """A session inside an expanded project follows the cursor and can be refiled."""
    base_url, session_id, other_id = seeded_session_pair
    prefix = f"Session-follow-{uuid.uuid4().hex[:6]}"
    names = [f"{prefix} A", f"{prefix} Z"]
    title = f"{prefix} session"
    ids = []
    for name in names:
        response = httpx.post(f"{base_url}/v1/projects", json={"name": name})
        response.raise_for_status()
        ids.append(response.json()["id"])
    try:
        httpx.patch(
            f"{base_url}/v1/sessions/{session_id}",
            json={"title": title, "project_id": ids[-1]},
        ).raise_for_status()
        _open_drag_sidebar(page, base_url, session_id, other_id, peek)
        projects = page.get_by_role("button", name="Projects", exact=True)
        if projects.get_attribute("aria-expanded") == "false":
            projects.click()
        for name in names:
            header = page.get_by_role("button", name=name, exact=True)
            if header.get_attribute("aria-expanded") == "false":
                header.click()
        source = page.get_by_role("link", name=title, exact=True)
        expect(source).to_be_visible()
        if peek:
            _peek_sidebar(page)
        box = source.locator(
            "xpath=ancestor::*[contains(@class, 'sidebar-row-surface')][1]"
        ).bounding_box()
        assert box is not None
        grab_x = box["x"] + box["width"] - 80
        grab_y = box["y"] + box["height"] / 2
        page.evaluate("""() => {
            window.nativeSessionDrags = [];
            document.addEventListener('dragstart', e => {
                if (e.isTrusted) window.nativeSessionDrags.push(e.type);
            }, true);
        }""")
        page.mouse.move(grab_x, grab_y)
        page.mouse.down()
        page.mouse.move(grab_x + 12, grab_y + 12, steps=3)
        overlay = page.locator("[data-sidebar-drag-overlay]")
        expect(overlay).to_be_visible()
        expect(overlay).to_contain_text(title)
        offset = _assert_preview_follows_in_neutral_space(
            page, overlay, (grab_x - box["x"], grab_y - box["y"])
        )
        preview = overlay.bounding_box()
        assert preview is not None
        assert abs(preview["width"] - box["width"]) < 3
        for name in names:
            expect(page.get_by_role("button", name=name, exact=True)).to_have_attribute(
                "aria-expanded", "true"
            )
        destination_header = page.locator(f'[data-project-order-name="{names[0]}"]')
        destination = destination_header.bounding_box()
        assert destination is not None
        target_x = destination["x"] + destination["width"] / 2
        target_y = destination["y"] + destination["height"] / 2
        page.mouse.move(target_x, target_y, steps=10)
        # A second move inside the destination settles the sensor preview before drop.
        page.mouse.move(target_x + 2, target_y)
        outline = page.locator(
            f'[data-sidebar-destination-outline][data-sidebar-outline-for="{names[0]}"]'
        )
        expect(outline).to_be_visible()
        expect(overlay).to_have_count(1)
        assert outline.evaluate("el => !el.closest('aside')")
        # The destination stroke is painted above the source; the face itself
        # continues to follow the original cursor hotspot over the target.
        page.wait_for_function(
            """({x, y}) => {
                const rect = document.querySelector('[data-sidebar-drag-overlay]')
                    ?.getBoundingClientRect();
                return rect && Math.abs(rect.x - x) < 3 && Math.abs(rect.y - y) < 3;
            }""",
            arg={"x": target_x + 2 - offset[0], "y": target_y - offset[1]},
            timeout=3000,
        )
        with page.expect_response(
            lambda r: f"/v1/sessions/{session_id}" in r.url and r.request.method == "PATCH"
        ) as filed:
            page.mouse.up()
        assert filed.value.ok
        assert page.evaluate("window.nativeSessionDrags") == []
        expect(overlay).to_have_count(0)
        expect(outline).to_have_count(0)
        assert httpx.get(f"{base_url}/v1/sessions/{session_id}").json()["project_id"] == ids[0]
    finally:
        page.keyboard.press("Escape")
        page.mouse.up()
        for project_id in ids:
            httpx.delete(f"{base_url}/v1/projects/{project_id}")
