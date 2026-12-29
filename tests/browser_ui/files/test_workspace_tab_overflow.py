# Modified for Triune.
"""Workspace tab navigation in Chromium with a sealed mock backend."""

from __future__ import annotations

import json
import os
from pathlib import Path

import pytest
from playwright.sync_api import Page, expect

from tests.browser_ui.chat.session_contract import list_payload
from tests.browser_ui.files.test_file_line_navigation import (
    BrowserSession,
    _mock_markdown_files,
)
from tests.browser_ui.files.test_file_line_navigation import (
    seeded_session as seeded_session_fixture,
)

seeded_session = seeded_session_fixture


def _legacy_canvas_url(session: BrowserSession) -> str:
    session.features["canvas"] = True
    contract = session.contract
    session_id = session.session_id
    session_api = f"/v1/sessions/{session_id}"
    contract.json(f"{session_api}/runtime-notices", {"data": []})
    contract.json(
        "/v1/workbench-workspaces/resolve",
        {"detail": "Session-only workspace"},
        method="POST",
        status=404,
    )
    contract.json(
        f"{session_api}/resources/environments/default/git",
        {**list_payload([]), "files": [], "repositories": [], "source": "git"},
    )
    return f"{contract.base_url}/canvas/c/{session_id}"


@pytest.mark.parametrize("width", [240, 360, 472, 900])
@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-a09eb6e3c52b4a"
)
def test_workspace_tab_overflow(
    page: Page, seeded_session: BrowserSession, width: int, output_path: str
) -> None:
    url = _legacy_canvas_url(seeded_session)
    files = {f"src/long-panel-name-{index}.md": f"# Panel {index}" for index in range(12)}
    paths = list(files)
    _mock_markdown_files(page, seeded_session, files)
    evidence = Path(output_path)
    evidence.mkdir(parents=True, exist_ok=True)
    state = [
        {
            "id": seeded_session.session_id,
            "state": {
                "open": True,
                "widthPx": width,
                "rightRailTab": "changes",
                "openFiles": paths,
                "selectedFilePath": paths[0],
            },
        }
    ]
    encoded_state = json.dumps(json.dumps(state))
    page.add_init_script(
        f"localStorage.setItem('triune:session-workspace-state', {encoded_state});"
    )
    page.set_viewport_size({"width": 1800, "height": 1000})
    page.goto(url)
    toolbar = page.get_by_role("toolbar", name="Workspace tabs")
    viewport = toolbar.locator("[data-workspace-tabs-viewport]")
    expect(viewport).to_be_visible(timeout=30_000)
    # Overflowing tabs scroll by wheel only; there are no arrow buttons.
    assert viewport.evaluate("el => el.scrollWidth > el.clientWidth")
    expect(toolbar.get_by_role("button", name="Scroll tabs right")).to_have_count(0)
    expect(toolbar.get_by_role("button", name="Scroll tabs left")).to_have_count(0)
    assert viewport.evaluate("el => getComputedStyle(el).scrollbarWidth") == "none"
    assert viewport.evaluate("el => el.offsetHeight === el.clientHeight")
    assert (
        abs(page.get_by_role("complementary", name="Workspace").bounding_box()["width"] - width)
        < 1
    )
    # The tabs stay clear of the trailing controls, including narrow Electron rails.
    assert viewport.evaluate("""el => {
        const slot = el.getBoundingClientRect();
        const next = el.nextElementSibling.getBoundingClientRect();
        return el.clientWidth >= 80 && slot.right <= next.left;
    }""")

    viewport.hover()
    page.keyboard.down("Control")
    page.mouse.wheel(0, 150)
    page.keyboard.up("Control")
    page.wait_for_function(
        "document.querySelector('[data-workspace-tabs-viewport]').scrollLeft > 0"
    )
    offset = viewport.evaluate("el => el.scrollLeft")
    page.mouse.wheel(150, 0)
    page.wait_for_function(
        "offset => document.querySelector('[data-workspace-tabs-viewport]').scrollLeft > offset",
        arg=offset,
    )

    toolbar.get_by_role("button", name="Select panel").click()
    expect(page.get_by_role("menuitem", name=paths[0], exact=True)).to_have_attribute(
        "aria-current", "true"
    )
    page.screenshot(path=str(evidence / "tab-picker.png"))
    page.get_by_role("menuitem", name=paths[-1], exact=True).click()
    expect(page.locator('[data-testid="file-viewer"]:visible')).to_contain_text("Panel 11")
    # Radix refocuses the trigger from a timer queued after the menu unmounts; a
    # mouse pick must skip that or the tooltip re-opens. Give that timer a short,
    # bounded window before asserting that focus and the tooltip stayed away.
    expect(page.get_by_role("menu")).to_have_count(0)
    page.mouse.move(500, 500)
    page.wait_for_timeout(100)
    expect(toolbar.get_by_role("button", name="Select panel")).not_to_be_focused()
    expect(page.get_by_role("tooltip")).to_have_count(0)
    active_tab = viewport.locator('[role="button"][aria-current="true"]')
    assert active_tab.evaluate(
        """el => {
            const a = el.getBoundingClientRect();
            const v = el.closest('[data-workspace-tabs-viewport]').getBoundingClientRect();
            const visibleWidth = Math.min(a.right, v.right) - Math.max(a.left, v.left);
            return visibleWidth >= Math.min(a.width, v.width) - 1;
        }"""
    )
    page.screenshot(path=str(evidence / "tabs.png"))

    # Resize through fullscreen and back with the last tab selected.
    toolbar.get_by_role("button", name="Full screen", exact=True).click()
    toolbar.get_by_role("button", name="Exit full screen", exact=True).click()
    expect(active_tab).to_be_in_viewport()

    # The picker remains keyboard accessible and offers fixed navigation panels.
    toolbar.get_by_role("button", name="Select panel").focus()
    page.keyboard.press("Enter")
    expect(page.get_by_role("menuitem", name="Changes", exact=True)).to_have_count(0)
    page.get_by_role("menuitem", name="Finder", exact=True).focus()
    page.keyboard.press("Enter")
    expect(toolbar.get_by_role("tab", name="Finder", exact=True)).to_have_attribute(
        "aria-selected", "true"
    )
    toggle = page.get_by_role("button", name="Changes", exact=True)
    expect(toggle).to_have_attribute("aria-pressed", "true")
    page.get_by_role("button", name="Find files", exact=True).click()
    expect(toggle).to_have_attribute("aria-pressed", "false")
    for path in paths[2:]:
        viewport.get_by_role("button", name=f"Close {path.split('/')[-1]}", exact=True).click()
    remaining_tab = viewport.get_by_title(paths[1], exact=True)
    remaining_tab.press("Enter")
    expect(remaining_tab).to_have_attribute("aria-current", "true")
    viewport.get_by_role("button", name=f"Close {paths[1].split('/')[-1]}", exact=True).click()
    first_close = f"Close {paths[0].split('/')[-1]}"
    expect(viewport.get_by_role("button", name=first_close, exact=True)).to_be_in_viewport()
    if width == 900:
        expect(toolbar.get_by_role("button", name="Select panel")).to_have_count(0)


@pytest.mark.browser_context_args(has_touch=True)
@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-de397d5c6ff495"
)
def test_legacy_phone_explorer_has_one_entry_and_restores_scope(
    page: Page, seeded_session: BrowserSession
) -> None:
    url = _legacy_canvas_url(seeded_session)
    page.set_viewport_size({"width": 390, "height": 844})
    page.emulate_media(reduced_motion="reduce")
    page.goto(url)

    drawer = page.get_by_test_id("files-panel-drawer")
    page.get_by_role("button", name="Open workspace", exact=True).tap()
    tabs = drawer.get_by_role("tablist", name="Workspace", exact=True)
    explorer = tabs.get_by_role("tab", name="Finder", exact=True)
    expect(explorer).to_have_attribute("aria-selected", "true")
    expect(tabs.get_by_role("tab", name="Files", exact=True)).to_have_count(0)
    expect(tabs.get_by_role("tab", name="Changes", exact=True)).to_have_count(0)

    drawer.get_by_role("button", name="Open workspace panel", exact=True).tap()
    menu = page.get_by_role("menu")
    expect(menu.get_by_role("menuitem", name="Finder", exact=True)).to_have_count(1)
    expect(menu.get_by_role("menuitem", name="Changes", exact=True)).to_have_count(0)
    menu.get_by_role("menuitem", name="Finder", exact=True).tap()

    toggle = drawer.get_by_role("button", name="Changes", exact=True)
    expect(toggle).to_have_attribute("aria-pressed", "false")
    toggle.tap()
    expect(toggle).to_have_attribute("aria-pressed", "true")
    expect(explorer).to_have_attribute("aria-selected", "true")
    page.get_by_role("button", name="Close workspace", exact=True).tap()
    expect(drawer).to_have_attribute("data-state", "closed")

    page.reload()
    page.get_by_role("button", name="Open workspace", exact=True).tap()
    expect(toggle).to_have_attribute("aria-pressed", "true")
    drawer.get_by_role("button", name="Find files", exact=True).tap()
    expect(toggle).to_have_attribute("aria-pressed", "false")
