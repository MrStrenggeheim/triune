# Modified for Triune.
"""Approved chat-owned layouts and captured attachment tabs through the built SPA."""

import re
from contextlib import nullcontext
from typing import Any

import pytest
from playwright.sync_api import Locator, Page, Route, expect

from tests.browser_ui.chat._geometry_helpers import assert_same_vertical_center, box
from tests.browser_ui.chat.session_contract import ChatSessionContract, list_payload, message_item
from tests.browser_ui.chat.test_touch_refinement_iteration import _center, _contact
from tests.browser_ui.chat.test_unified_workspace import (
    WorkspaceJourney,
    _capture,
    _drag_view,
    _navigate_chat,
    _open,
    _saved_dock,
    _view,
)
from tests.browser_ui.chat.test_unified_workspace import (
    browser_errors as browser_errors,
)
from tests.browser_ui.chat.test_unified_workspace import (
    workspace_journey as workspace_journey,
)
from tests.browser_ui.conftest import BrowserContract


@pytest.mark.parametrize("density", ["compact", "comfortable"])
@pytest.mark.parametrize(
    "width",
    [1440, pytest.param(390, marks=pytest.mark.browser_context_args(has_touch=True))],
    ids=["desktop", "mobile"],
)
def test_chat_header_controls(
    page: Page, workspace_journey: WorkspaceJourney, output_path: str, width: int, density: str
) -> None:
    chat = workspace_journey.chats[0]
    title = "Chat A with a long title that truncates in a narrow pane"
    chat.update_session(title=title, labels={"omnigent.ui": "terminal"})
    page.set_viewport_size({"width": width, "height": 900})
    page.add_init_script(f"localStorage.setItem('omnigent:list-density', '{density}')")
    page.goto(chat.url)
    panel = _view(page, title)
    draft = panel.get_by_label("Message the agent")
    draft.fill("Keep my draft")
    modes = panel.get_by_role("group", name="Switch between chat and terminal")
    terminal = modes.get_by_role("button", name="Terminal view")
    if width == 390:
        terminal.tap()
    else:
        terminal.click()
    expect(terminal).to_have_attribute("aria-pressed", "true")
    modes.get_by_role("button", name="Chat view").click()
    expect(draft).to_have_value("Keep my draft")

    usage = panel.get_by_role("button", name="Usage", exact=True)
    actions = panel.get_by_role("button", name="Conversation actions")
    usage.press("Enter")
    dialog = page.get_by_role("dialog", name="Conversation usage")
    expect(dialog).to_be_visible()
    expect(page.locator('[aria-label="Conversation usage"]:focus-within')).to_be_visible()
    page.keyboard.press("Escape")
    expect(usage).to_be_focused()
    actions.press("Enter")
    expect(page.get_by_role("menuitem", name="Rename", exact=True)).to_be_visible()
    page.keyboard.press("Escape")
    expect(actions).to_be_focused()
    expect(draft).to_have_value("Keep my draft")
    page.mouse.move(0, 0)
    _capture(page, output_path, f"chat-header-{width}-{density}")
    row = panel.locator(".workspace-control-header")
    height = box(row)["height"]
    touch = width == 390
    assert height == (48 if density == "comfortable" else 44 if touch else 36)
    # Usage paints its own face. Conversation actions has a separate inner surface.
    expect(usage).to_be_in_viewport(ratio=1)
    expect(actions).to_be_in_viewport(ratio=1)
    for face in (usage, actions.locator("[data-header-action-surface]"), terminal):
        bounds = box(face)
        assert (bounds["width"], bounds["height"]) == (28, 28)
        assert_same_vertical_center(bounds, box(row))

    x, y = _center(usage)
    if touch:
        # Tap above the visible gauge, inside its centered 44px target.
        page.touchscreen.tap(x, y - 20)
    else:
        assert usage.evaluate(
            "(el, [x, y]) => !el.contains(document.elementFromPoint(x, y))", [x, y - 15]
        )
        usage.click()
    expect(dialog).to_be_visible()
    page.keyboard.press("Escape")
    expect(dialog).to_be_hidden()
    expect(draft).to_have_value("Keep my draft")
    chat_icon = modes.get_by_role("button", name="Chat view").locator("svg")
    ink = chat_icon.evaluate("icon => getComputedStyle(icon).color")
    _open(page, "Finder")
    finder = _view(page, "Finder")
    finder_row = finder.locator(".workspace-control-header").first
    expect(finder_row).to_be_visible()
    assert box(finder_row)["height"] == height
    search_row = finder.locator("[data-explorer-search-header]")
    finder_action = search_row.get_by_role("button", name="Show hidden files")
    expect(finder_action.locator("svg")).to_have_css("color", ink)
    search = search_row.get_by_role("searchbox", name="Search all files")
    expect(search).to_be_in_viewport(ratio=1)
    if touch:
        # Narrow Finder moves its search field below the actions.
        action = box(finder_action)
        assert box(search)["y"] >= action["y"] + action["height"]
    else:
        assert box(search_row)["height"] == height
        assert_same_vertical_center(box(search), box(finder_action))


@pytest.mark.parametrize(
    "width",
    [
        1440,
        pytest.param(390, marks=pytest.mark.browser_context_args(has_touch=True, is_mobile=True)),
    ],
    ids=["desktop", "mobile"],
)
def test_session_layout_presets(
    page: Page, workspace_journey: WorkspaceJourney, output_path: str, width: int
) -> None:
    first = workspace_journey.chats[0]
    first.contract.json(f"/v1/hosts/{first.host_id}/filesystem", list_payload([]))
    page.set_viewport_size({"width": width, "height": 844 if width == 390 else 900})
    page.goto(first.url)
    composer = _view(page, "Chat A").get_by_label("Message the agent")
    composer.fill("Keep this draft through layout changes")
    header = page.get_by_role("banner", name="Application")
    presets = header.get_by_role("button", name="Layout presets")
    bell = header.get_by_role("button", name="Notifications")
    assert box(presets)["x"] + box(presets)["width"] <= box(bell)["x"]
    if width == 390:
        _open(page, "Finder")
        expect(page.locator(".dock-pane:visible")).to_have_count(1)
        presets.tap()
        expect(page.get_by_role("menuitem", name=re.compile("columns|grid"))).to_have_count(0)
        page.get_by_role("menuitem", name="Split down", exact=True).tap()
    else:
        presets.click()
        page.get_by_role("menuitem", name="Three columns").click()
    expect(composer).to_have_value("Keep this draft through layout changes")
    if width > 640:
        empty = page.locator(".dock-pane").filter(has_text="Open a chat or tool to get started.")
        expect(empty).to_have_count(2)
        empty.first.get_by_role("button", name="Open view", exact=True).click()
        page.get_by_role("menuitem", name="New Session", exact=True).click()
        expect(empty).to_have_count(1)
        dividers = page.get_by_role("separator", name="Resize panes")
        before = [box(divider)["x"] for divider in dividers.all()]
        divider = box(dividers.first)
        x = divider["x"] + divider["width"] / 2
        y = divider["y"] + divider["height"] / 2
        page.mouse.move(x, y)
        page.mouse.down()
        page.mouse.move(x + 40, y, steps=8)
        page.mouse.up()
        assert box(dividers.first)["x"] == pytest.approx(before[0] + 40, abs=2)
        assert box(dividers.last)["x"] == pytest.approx(before[1], abs=1)
        dividers.last.press("ArrowRight")
        assert box(dividers.first)["x"] == pytest.approx(before[0] + 40, abs=2)
        assert box(dividers.last)["x"] > before[1]
    else:
        panes = page.locator(".dock-pane:visible")
        expect(panes).to_have_count(2)
        finder = _view(page, "Finder")
        expect(finder).to_be_visible()
        expect(composer).to_be_in_viewport()
        expect(
            _view(page, "Chat A").get_by_text("Answer from Chat A", exact=True)
        ).to_be_in_viewport()
        assert box(finder)["y"] > box(composer)["y"] + box(composer)["height"]
        divider = page.get_by_role("separator", name="Resize panes")
        before_y = box(divider)["y"]
        device = page.context.new_cdp_session(page)
        try:
            for gesture, delta in (("touchStart", 3), ("touchMove", 38), ("touchEnd", None)):
                points = [] if delta is None else [{"x": width / 2, "y": before_y + delta}]
                device.send("Input.dispatchTouchEvent", {"type": gesture, "touchPoints": points})
        finally:
            device.detach()
        assert box(divider)["y"] > before_y + 20
        divider.press("ArrowDown")
        assert box(divider)["y"] > before_y
        assert min(box(pane)["height"] for pane in panes.all()) >= 280
        _capture(page, output_path, "portrait-chat-finder")
        for _ in range(7):
            divider.press("ArrowUp")
        assert box(panes.first)["height"] == pytest.approx(280, abs=1)
        expect(composer).to_be_in_viewport()
        workspace = _view(page, "Chat A").get_by_test_id("composer-workspace-dir")
        for density, height in (("comfortable", 44), ("compact", 32)):
            page.locator("html").evaluate("(el, mode) => el.dataset.listDensity = mode", density)
            expect(workspace).to_have_css("height", f"{height}px")
            expect(workspace).to_be_in_viewport(ratio=1)
            assert box(workspace)["y"] + height <= box(divider)["y"]
            expect(finder).to_be_in_viewport()
        assert (
            box(composer)["y"]
            > box(_view(page, "Chat A").locator(".workspace-control-header"))["y"]
        )
        _capture(page, output_path, "portrait-minimum")
        for _ in range(4):
            divider.press("ArrowDown")
        page.set_viewport_size({"width": 390, "height": 495})
        expect(panes).to_have_count(1)
        expect(divider).to_have_count(0)
        presets.tap()
        expect(page.get_by_role("menuitem", name="Single panel")).to_be_visible()
        expect(page.get_by_role("menuitem", name="Split down")).to_have_count(0)
        page.keyboard.press("Escape")
        page.get_by_role("tab", name="Chat A", exact=True).tap()
        expect(composer).to_have_value("Keep this draft through layout changes")
        page.set_viewport_size({"width": 844, "height": 390})
        expect(panes).to_have_count(1)
        page.set_viewport_size({"width": 390, "height": 844})
        expect(panes).to_have_count(2)
        assert box(divider)["y"] > before_y
    saved = _saved_dock(page)
    layout = next(
        chat["layout"] for chat in saved["chats"] if chat["conversationId"] == first.session_id
    )
    assert len(layout["panes"]) == (3 if width > 640 else 2)
    if width > 640:
        _capture(page, output_path, "three-column-layout")
    page.reload()
    expect(composer).to_have_value("Keep this draft through layout changes")
    restored = _saved_dock(page)
    assert (
        next(
            chat["layout"]
            for chat in restored["chats"]
            if chat["conversationId"] == first.session_id
        )
        == layout
    )
    if width == 390:
        expect(panes).to_have_count(2)
        presets.tap()
        page.get_by_role("menuitem", name="Single panel").tap()
        expect(panes).to_have_count(1)
        tab = page.get_by_role("tab", name="Finder", exact=True)
        tab.press("Shift+F10")
        expect(
            page.get_by_role("menuitem", name=re.compile("Split (right|left|top)"))
        ).to_have_count(0)
        page.get_by_role("menuitem", name="Split down", exact=True).tap()
        expect(panes).to_have_count(2)
        expect(composer).to_have_value("Keep this draft through layout changes")
        presets.tap()
        page.get_by_role("menuitem", name="Single panel").tap()
        page.set_viewport_size({"width": 390, "height": 495})
        expect(presets).to_have_count(0)
        expect(tab).to_be_visible()


@pytest.mark.parametrize(
    "width",
    [
        pytest.param(1600, id="desktop-side"),
        pytest.param(1440, id="desktop-below"),
        pytest.param(
            390,
            id="phone-below",
            marks=[
                pytest.mark.only_browser("chromium"),
                pytest.mark.browser_context_args(has_touch=True, is_mobile=True),
            ],
        ),
    ],
)
def test_sidebar_drop_and_open_to_side_keep_chat_layout_ownership(
    page: Page,
    workspace_journey: WorkspaceJourney,
    output_path: str,
    browser_errors: list[str],
    width: int,
) -> None:
    first, second = workspace_journey.chats
    phone = width == 390
    beside = width == 1600
    page.set_viewport_size({"width": width, "height": 844 if phone else 1000})
    page.goto(first.url)
    _open(page, "Finder")
    finder = page.get_by_role("tab", name="Finder", exact=True)
    expect(_view(page, "Finder")).to_be_visible()
    if phone:
        page.get_by_role("tab", name="Chat A", exact=True).tap()
    draft = _view(page, "Chat A").get_by_label("Message the agent")
    draft.fill("Retained A draft")
    navigation = page.get_by_role("button", name="Open navigation", exact=True)
    row = page.locator(f'aside [data-sidebar-session-id="{second.session_id}"]')
    if phone:
        navigation.tap()
        row.get_by_role("button", name="Conversation actions", exact=True).tap()
    else:
        row.click(button="right")
    # Finder leaves a 560px chat pane at 1440px, too narrow for two 300px columns.
    side = page.get_by_role("menuitem", name="Open to side", exact=True)
    below = page.get_by_role("menuitem", name="Open below", exact=True)
    expect(below if beside else side).to_have_count(0)
    if phone:
        below.tap()
    else:
        (side if beside else below).click()

    def check_first_layout() -> None:
        expect(page.locator(".dock-pane:visible")).to_have_count(2 if phone else 3)
        expect(finder).to_be_visible()
        if not phone:
            expect(_view(page, "Finder")).to_be_visible()
        expect(draft).to_have_value("Retained A draft")
        expect(_view(page, "Chat B")).to_be_in_viewport()
        original = box(_view(page, "Chat A"))
        opened = box(_view(page, "Chat B"))
        if beside:
            assert opened["x"] >= original["x"] + original["width"] - 1
        else:
            assert opened["y"] >= original["y"] + original["height"] - 1
        assert _saved_dock(page)["activeConversationId"] == first.session_id

    check_first_layout()
    first_layout = _tab_order(page)
    _navigate_chat(page, second)
    expect(finder).to_have_count(0)
    expect(page.get_by_role("tab", name="Chat A", exact=True)).to_have_count(0)
    _navigate_chat(page, first)
    check_first_layout()
    assert _tab_order(page) == first_layout
    page.reload()
    check_first_layout()
    assert _tab_order(page) == first_layout
    _capture(page, output_path, "chat-owned-layout-after-reload")
    _navigate_chat(page, second)
    if phone:
        navigation.tap()
    source = page.locator(f'aside [data-sidebar-session-id="{first.session_id}"]').get_by_role(
        "link", name="Chat A", exact=True
    )
    expect(source).to_have_attribute("draggable", "false")
    if phone:
        source.tap(trial=True)
        pane = box(page.locator(".dock-pane:visible"))
        with _contact(page, source) as contact:
            page.wait_for_timeout(350)
            contact.move(contact.point["x"] + 16, contact.point["y"])
            expect(page.locator("[data-sidebar-drag-overlay]")).to_be_visible()
            contact.move(pane["x"] + pane["width"] - 10, pane["y"] + pane["height"] / 2)
            expect(page.locator(".dock-placement-preview")).to_have_attribute(
                "data-edge", "center"
            )
    else:
        _drag_sidebar_chat_to_tabs(page, source)
    expect(page.locator("[data-sidebar-drag-overlay], .dock-placement-preview")).to_have_count(0)
    tab = page.get_by_role("tab", name="Chat A", exact=True)
    expect(tab).to_be_visible()
    assert _saved_dock(page)["activeConversationId"] == second.session_id
    assert len(_saved_dock(page)["chats"]) == 2
    second_layout = _tab_order(page)
    page.reload()
    expect(tab).to_be_visible()
    assert _tab_order(page) == second_layout
    assert len(_saved_dock(page)["chats"]) == 2
    _capture(page, output_path, "sidebar-chat-drop-retained-after-reload")
    assert browser_errors == []


def _drag_sidebar_chat_to_tabs(page: Page, source: Locator) -> None:
    source.evaluate("""source => {
        window.sidebarPickupTrace = [];
        for (const kind of ['pointerdown', 'pointermove']) {
            document.addEventListener(kind, e => {
                window.sidebarPickupTrace.push({
                    kind, trusted: e.isTrusted, point: [e.clientX, e.clientY],
                    onSource: source.contains(e.target)
                });
            }, true);
        }
    }""")
    source.hover()
    hover = page.evaluate("window.sidebarPickupTrace.at(-1)")
    start = source.bounding_box()
    assert start
    x, y = start["x"] + start["width"] / 2, start["y"] + start["height"] / 2
    assert source.evaluate("(el, [x,y]) => el.contains(document.elementFromPoint(x,y))", [x, y])
    print(f"source hover {hover=} post-hover center={(x, y)}", flush=True)
    page.mouse.move(x, y)
    page.mouse.down()
    page.mouse.move(x + 45, y + 5, steps=4)
    trace = page.evaluate("window.sidebarPickupTrace")
    print("sidebar pickup", trace, flush=True)
    down = next(event for event in trace if event["kind"] == "pointerdown")
    assert down["trusted"] and down["onSource"]
    moves = trace[trace.index(down) + 1 :]
    assert len(moves) >= 2 and moves[0]["point"][0] - down["point"][0] > 6
    face = page.locator("[data-sidebar-drag-overlay]")
    expect(face).to_be_visible()
    page.locator(".dock-pane:not([hidden]) .dock-tabs").hover()
    page.mouse.up()
    expect(face).to_have_count(0)


def _tab_order(page: Page) -> dict[str, Any]:
    """Compare placement and visible tab IDs independently of tab-strip scrolling."""
    dock = _saved_dock(page)
    layout = next(
        chat["layout"]
        for chat in dock["chats"]
        if chat["conversationId"] == dock["activeConversationId"]
    )
    return {
        "owner": dock["activeConversationId"],
        "tree": layout["tree"],
        "panes": [(pane["id"], pane["viewIds"]) for pane in layout["panes"]],
        "tabs": page.locator(".dock-pane:visible .dock-tab").evaluate_all(
            "tabs => tabs.map(tab => tab.id)"
        ),
    }


@pytest.mark.parametrize(
    ("placement", "link"),
    [
        ("same", "breadcrumb"),
        ("same", "quote"),
        ("beside", "breadcrumb"),
        ("beside", "quote"),
        ("compact", "quote"),
    ],
)
def test_chat_link_focuses_inactive_tab(
    page: Page, workspace_journey: WorkspaceJourney, output_path: str, placement: str, link: str
) -> None:
    parent, child = workspace_journey.chats
    child.update_session(parent_session_id=parent.session_id)
    anchor = f"{parent.session_id}-answer"
    child.set_items(
        [
            message_item(
                "reply",
                "user",
                f"> [Chat A](</c/{parent.session_id}?message={anchor}&quote=1>)\n> \n"
                "> Answer from Chat A\n\nWhy?",
                response_id="follow-up",
            )
        ]
    )
    page.set_viewport_size({"width": 1600, "height": 1000})
    page.goto(child.url)
    source = page.get_by_role("tab", name="Chat B", exact=True)
    child_view = _view(page, "Chat B")
    ancestry = child_view.get_by_role("navigation", name="Conversation ancestry")
    breadcrumb = ancestry.get_by_role("button", name="Chat A", exact=True)
    add = page.get_by_role("button", name="Add view to pane", exact=True)
    add.click()
    page.get_by_role("menuitem", name="Orchestration", exact=True).click()
    expect(_view(page, "Orchestration")).to_be_visible()
    source.click()
    breadcrumb.click()
    target = page.get_by_role("tab", name="Chat A", exact=True)
    expect(target).to_have_attribute("aria-selected", "true")
    add.click()
    page.get_by_role("menuitem", name="Finder", exact=True).click()
    expect(_view(page, "Finder")).to_be_visible()
    if placement != "same":
        _drag_view(page, "Chat B", "Chat A", "right")
    source.click()
    if placement == "compact":
        page.get_by_role("button", name="Close navigation", exact=True).click()
        page.set_viewport_size({"width": 390, "height": 844})
        expect(page.locator(".dock-pane:visible")).to_have_count(1)
    expect(source).to_have_attribute("aria-selected", "true")
    expect(target).to_have_attribute("aria-selected", "false")
    before = _tab_order(page)
    assert len(before["panes"]) == (1 if placement == "same" else 2)
    labels = (
        ["Chat B", "Orchestration", "Chat A", "Finder"]
        if placement == "same"
        else ["Orchestration", "Chat A", "Finder", "Chat B"]
    )
    expect(page.locator(".dock-tab")).to_have_text(labels)
    _capture(page, output_path, f"{link}-before")
    if link == "breadcrumb":
        breadcrumb.click()
    else:
        page.evaluate("localStorage.setItem('triune:file-opening', 'split')")
        child_view.get_by_role("link", name="Chat A", exact=True).click()
        expect(page).to_have_url(f"{parent.url}?message={anchor}")
    expect(target).to_have_attribute("aria-selected", "true")
    expect(_view(page, "Chat A")).to_be_visible()
    _capture(page, output_path, f"{link}-after")
    expect(target.locator("xpath=ancestor::*[@data-pane-id]")).to_have_attribute(
        "data-focused", "true"
    )
    assert _tab_order(page) == before
    expect(source).to_have_attribute("aria-selected", "true" if placement == "beside" else "false")
    if link == "breadcrumb":
        page.reload()
        expect(page.locator(".dock-tab")).to_have_text(labels)
        assert _tab_order(page)["panes"] == before["panes"]


@pytest.mark.parametrize("mode", ["reuse", "beside"])
def test_queue_markdown_links_reuse_source_or_neighbor_without_repeated_split(
    page: Page,
    workspace_journey: WorkspaceJourney,
    output_path: str,
    browser_errors: list[str],
    mode: str,
) -> None:
    first = workspace_journey.chats[0]
    files = {
        "queue.md": "# Queue\n\n[First file](notes.py) and [Second file](next.py).\n",
        "next.py": "second_link_target = 2\n",
    }
    environment = "/v1/workbench-workspaces/workspace-files/resources/environments/default"
    for path, content in files.items():
        first.contract.json(
            f"{environment}/filesystem/{path}",
            {
                "object": "session.environment.filesystem.file_content",
                "path": path,
                "content": content,
                "encoding": "utf-8",
                "bytes": len(content),
                "content_type": "text/markdown" if path.endswith(".md") else "text/x-python",
            },
        )
    page.add_init_script("""localStorage.setItem('omnigent:file-view-preferences',
      JSON.stringify({diffActive: false, previewableViewMode: 'preview'}));
      if (!localStorage.getItem('triune:file-opening'))
        localStorage.setItem('triune:file-opening', 'beside');""")
    page.set_viewport_size({"width": 1600, "height": 1000})
    page.goto(f"{first.url}?file=queue.md&workspace=workspace-files")
    queue = _view(page, "queue.md")
    expect(queue.get_by_role("button", name="First file", exact=True)).to_be_visible()
    expect(_view(page, "Chat A").get_by_label("Message the agent")).to_be_visible()
    layout = next(
        c["layout"] for c in _saved_dock(page)["chats"] if c["conversationId"] == first.session_id
    )
    assert len(layout["panes"]) == 2
    queue_view = next(v for v in layout["views"] if v["resource"].get("path") == "queue.md")
    source = next(p for p in layout["panes"] if queue_view["id"] in p["viewIds"])
    destination = source if mode == "reuse" else next(p for p in layout["panes"] if p != source)
    _view(page, "Chat A").get_by_label("Message the agent").fill("Keep the chat beside queue.md")
    page.evaluate(
        """mode => {
      localStorage.setItem('triune:file-opening', mode);
      window.dispatchEvent(new Event('triune:file-opening-change'));
    }""",
        mode,
    )
    opened = []
    before = None
    for label, path, text in (
        ("First file", "notes.py", "selection_target"),
        ("Second file", "next.py", "second_link_target"),
        ("First file", "notes.py", "selection_target"),
    ):
        page.get_by_role("tab", name="queue.md", exact=True).click()
        if len(opened) == 2:
            page.evaluate("localStorage.setItem('triune:file-opening', 'split')")
            expect(page.get_by_role("tab", name="notes.py", exact=True)).to_have_attribute(
                "aria-selected", "false"
            )
            before = _tab_order(page)
        queue.get_by_role("button", name=label, exact=True).click()
        expect(_view(page, path).locator(".view-lines")).to_contain_text(text, timeout=30_000)
        tab = page.get_by_role("tab", name=path, exact=True)
        expect(tab).to_have_count(1)
        expect(tab).to_have_attribute("aria-selected", "true")
        expect(tab.locator("xpath=ancestor::*[@data-pane-id]")).to_have_attribute(
            "data-focused", "true"
        )
        layout = next(
            c["layout"]
            for c in _saved_dock(page)["chats"]
            if c["conversationId"] == first.session_id
        )
        assert len(layout["panes"]) == 2
        view = next(v for v in layout["views"] if v["resource"].get("path") == path)
        target = next(p for p in layout["panes"] if view["id"] in p["viewIds"])
        assert target["id"] == destination["id"]
        assert view["resource"]["workspace"]["id"] == "workspace-files"
        assert view["resource"]["conversationId"] == first.session_id
        opened.append(view["id"])
    assert opened[0] == opened[2]
    assert before is not None
    assert _tab_order(page) == before
    assert _saved_dock(page)["activeConversationId"] == first.session_id
    page.get_by_role("tab", name="Chat A", exact=True).click()
    expect(_view(page, "Chat A").get_by_label("Message the agent")).to_have_value(
        "Keep the chat beside queue.md"
    )
    page.get_by_role("tab", name="notes.py", exact=True).click()
    _capture(page, output_path, f"queue-links-{mode}-two-panes")
    page.reload()
    page.get_by_role("tab", name="notes.py", exact=True).click()
    expect(_view(page, "notes.py").locator(".view-lines")).to_contain_text(
        "selection_target", timeout=30_000
    )
    assert _tab_order(page)["panes"] == before["panes"]
    assert workspace_journey.writes == []
    assert browser_errors == []


@pytest.mark.parametrize("mode", ["same", "beside"])
def test_attachment_link_focuses_inactive_tab(
    page: Page, workspace_journey: WorkspaceJourney, mode: str
) -> None:
    chat = workspace_journey.chats[0]
    filenames = ["first.txt", "original.txt", "other.txt"]
    message = message_item(
        "file-focus-source", "user", "These are the originals.", response_id="file-focus-turn"
    )
    for filename in filenames:
        file_id = chat.session_id + "-" + filename.split(".")[0]
        message["content"].append({"type": "input_file", "file_id": file_id, "filename": filename})
        endpoint = f"/v1/sessions/{chat.session_id}/resources/files/{file_id}"
        chat.contract.json(
            endpoint,
            {
                "id": file_id,
                "name": filename,
                "metadata": {"bytes": len(filename), "content_type": "text/plain"},
            },
        )
        chat.contract.response(f"{endpoint}/content", status=200, body=filename)
    chat.set_items([message])
    page.add_init_script(f"localStorage.setItem('triune:file-opening', '{mode}')")
    page.set_viewport_size({"width": 1600, "height": 1000})
    page.goto(chat.url)
    conversation = page.get_by_role("tab", name="Chat A", exact=True)

    for filename in filenames:
        conversation.click()
        _view(page, "Chat A").get_by_role("button", name=filename, exact=True).click()
        expect(_view(page, filename)).to_be_visible()
    original = page.get_by_role("tab", name="original.txt", exact=True)
    original_id = original.get_attribute("id")
    pane = original.locator("xpath=ancestor::*[@data-pane-id]")
    pane_id = pane.get_attribute("data-pane-id")
    conversation.click()
    expect(original).to_have_attribute("aria-selected", "false")
    if mode == "beside":
        expect(pane).to_have_attribute("data-focused", "false")
    page.evaluate("localStorage.setItem('triune:file-opening', 'split')")
    before = _tab_order(page)
    _view(page, "Chat A").get_by_role("button", name="original.txt", exact=True).click()
    expect(original).to_have_count(1)
    expect(original).to_have_attribute("id", original_id)
    expect(original).to_have_attribute("aria-selected", "true")
    expect(pane).to_have_attribute("data-pane-id", pane_id)
    expect(pane).to_have_attribute("data-focused", "true")
    expect(_view(page, "original.txt")).to_be_visible()
    assert _tab_order(page) == before


def test_selected_quote_menu_reuses_app_controls_and_retains_destination_draft(
    page: Page,
    workspace_journey: WorkspaceJourney,
    browser_contract: BrowserContract,
    output_path: str,
    browser_errors: list[str],
) -> None:
    first, second = workspace_journey.chats
    browser_contract.json(
        "/v1/context-references/chats",
        {
            "data": [{"id": second.session_id, "title": "Chat B", "parent_id": None}],
            "has_more": False,
            "next_cursor": None,
        },
    )
    browser_contract.json(
        f"/v1/sessions/{first.session_id}/context-reference",
        {
            "version": 1,
            "snapshot_id": "selection-snapshot",
            "source_id": first.session_id,
            "source_title": "Chat A",
            "destination_id": None,
            "scope": "quote",
            "boundary_id": first.session_id + "-answer",
            "captured_at": 1704067200,
            "items": [],
            "quote": "Answer from Chat A",
            "audience": "owner",
            "representation": "Answer from Chat A",
        },
        method="POST",
    )
    browser_contract.json(
        f"/v1/sessions/{first.session_id}/context-reference/check",
        {"allowed": True},
        method="POST",
    )
    page.set_viewport_size({"width": 1440, "height": 1000})
    page.goto(second.url)
    _view(page, "Chat B").get_by_label("Message the agent").fill("Existing B draft")
    _navigate_chat(page, first)
    _view(page, "Chat A").get_by_text("Answer from Chat A", exact=True).evaluate("""element => {
      const range = document.createRange(); range.selectNodeContents(element);
      const selection = window.getSelection();
      selection.removeAllRanges();
      selection.addRange(range);
      document.dispatchEvent(new Event('selectionchange'));
    }""")
    menu = page.get_by_role("menu", name="Selected text", exact=True)
    expect(menu.get_by_role("menuitem", name="Reply", exact=True)).to_be_visible()
    expect(menu.get_by_role("menuitem", name="Reply", exact=True).locator("svg")).to_have_count(1)
    expect(menu.get_by_role("menuitem", name="Ask subchat…", exact=True)).to_be_visible()
    _capture(page, output_path, "selection-menu-approved-actions")
    menu.get_by_role("menuitem", name="Send to…", exact=True).click()
    picker = page.get_by_role("dialog", name="Send to", exact=True)
    expect(picker).to_be_visible()
    picker.get_by_role("button", name="Chat B", exact=True).click()
    draft = _view(page, "Chat B").get_by_label("Message the agent")
    expect(_view(page, "Chat B").get_by_label("Reply text before quote 1")).to_have_value(
        "Existing B draft"
    )
    expect(draft).to_have_value("")
    expect(_view(page, "Chat B").get_by_test_id("composer-reply-quote")).to_contain_text(
        "Answer from Chat A"
    )
    expect(draft).not_to_have_value(re.compile("Chat context snapshot|snapshot_id"))
    assert first.event_posts == []
    assert second.event_posts == []
    _capture(page, output_path, "quote-in-existing-unsent-draft")
    assert browser_errors == []


@pytest.mark.parametrize("entry", ["Ask subchat…", "Send to…"])
@pytest.mark.parametrize("width", [390, 1440], ids=["phone", "desktop"])
def test_quote_subchat_opens_before_launch_and_hides_inherited_history(
    page: Page,
    workspace_journey: WorkspaceJourney,
    browser_contract: BrowserContract,
    output_path: str,
    browser_errors: list[str],
    entry: str,
    width: int,
) -> None:
    """Create once, seed a clean quote, open before host readiness, and fold inherited history."""
    source, child = workspace_journey.chats
    source_item = source.session_id + "-answer"
    branch = {
        "source_conversation_id": source.session_id,
        "source_item_id": source_item,
        "inherited_last_item_id": "copied-source",
        "inherited_item_count": 1,
        "reference_only": False,
        "recovery": "replay",
    }
    child.update_session(title="Subchat", branch=branch)
    child.set_items(
        [
            message_item(
                "copied-source", "assistant", "Inherited source history", response_id="source-turn"
            )
        ]
    )
    created: list[dict] = []
    launches: list[Route] = []
    browser_contract.json(
        "/v1/sessions",
        lambda _: list_payload(
            [source.session_snapshot(), *([child.session_snapshot()] if created else [])]
        ),
    )

    def fork(route: Route) -> None:
        created.append(route.request.post_data_json)
        route.fulfill(json=child.session_snapshot())

    def labels(route: Route) -> None:
        child.update_session(
            labels={
                **child.session_snapshot().get("labels", {}),
                **route.request.post_data_json.get("labels", {}),
            }
        )
        route.fulfill(json=child.session_snapshot())

    browser_contract.route(
        browser_contract._matcher(f"/v1/sessions/{source.session_id}/fork"), fork
    )
    browser_contract.route(
        browser_contract._matcher(f"/v1/sessions/{child.session_id}"),
        lambda route: labels(route) if route.request.method == "PATCH" else route.fallback(),
    )
    browser_contract.route(
        browser_contract._matcher(f"/v1/hosts/{source.host_id}/runners"),
        lambda route: launches.append(route),
    )
    browser_contract.json(
        f"/v1/sessions/{source.session_id}/context-reference",
        {
            "version": 1,
            "snapshot_id": "quote-snapshot",
            "source_id": source.session_id,
            "source_title": "Chat A",
            "destination_id": None,
            "scope": "quote",
            "boundary_id": source_item,
            "captured_at": 1704067200,
            "items": [],
            "quote": "Answer from Chat A",
            "audience": "owner",
            "representation": "Selected text",
        },
        method="POST",
    )
    browser_contract.json(
        f"/v1/sessions/{source.session_id}/context-reference/check",
        {"allowed": True},
        method="POST",
    )
    browser_contract.json(
        "/v1/context-references/chats", {"data": [], "has_more": False, "next_cursor": None}
    )
    page.set_viewport_size({"width": width, "height": 1000 if width > 500 else 844})
    page.goto(source.url)
    if page.get_by_role("button", name="Close navigation", exact=True).is_visible():
        page.keyboard.press("Control+b")
    _view(page, "Chat A").get_by_text("Answer from Chat A", exact=True).evaluate("""element => {
      const range = document.createRange(); range.selectNodeContents(element);
      const selection = window.getSelection();
      selection.removeAllRanges();
      selection.addRange(range);
      document.dispatchEvent(new Event('selectionchange'));
    }""")
    page.get_by_role("menu", name="Selected text", exact=True).get_by_role(
        "menuitem", name=entry, exact=True
    ).click()
    if entry == "Send to…":
        page.get_by_role("dialog", name="Send to", exact=True).get_by_role(
            "button", name="New subchat", exact=True
        ).click()
    view = _view(page, "Subchat")
    expect(view.get_by_test_id("composer-reply-quote")).to_contain_text("Answer from Chat A")
    page.wait_for_function(
        "() => !!document.querySelector('[data-testid=\"composer-reply-quote\"]')"
    )
    assert created == [{"durable_subchat": True, "up_to_item_id": source_item}]
    assert len(launches) == 1, "The child must be shown before host launch has completed"
    expect(page.get_by_role("dialog", name="Ask subchat", exact=True)).to_have_count(0)
    expect(view.get_by_label("Message the agent")).not_to_have_value(
        re.compile("Chat context snapshot|snapshot_id|Open source")
    )
    expect(view.get_by_text("Inherited source history", exact=True)).to_have_count(0)
    view.get_by_role("button", name="Show history", exact=True).click()
    expect(view.get_by_text("Inherited source history", exact=True)).to_be_visible()
    view.get_by_role("button", name="Hide history", exact=True).click()
    expect(view.get_by_text("Inherited source history", exact=True)).to_have_count(0)
    _capture(page, output_path, f"direct-subchat-{width}-{entry[:3]}")
    for route in launches:
        route.fulfill(json={"runner_id": "quote-runner"})
    assert source.event_posts == [] and child.event_posts == []
    assert browser_errors == []


@pytest.mark.parametrize(
    ("first_message", "empty_parent"),
    [("", True), ("", False), ("Explain the change", False)],
    ids=["empty-parent", "bare", "send"],
)
@pytest.mark.parametrize(
    "width",
    [pytest.param(390, marks=pytest.mark.browser_context_args(has_touch=True)), 1440],
    ids=["phone", "desktop"],
)
def test_slash_side_opens_a_durable_subchat_and_sends_only_to_it(
    page: Page,
    workspace_journey: WorkspaceJourney,
    browser_contract: BrowserContract,
    first_message: str,
    empty_parent: bool,
    width: int,
) -> None:
    source, child = workspace_journey.chats
    if empty_parent:
        source.set_items([])
    child.set_items([])
    child.update_session(title="Follow-up notes")
    browser_contract.json("/v1/sessions", list_payload([source.session_snapshot()]))
    fork_path = f"/v1/sessions/{source.session_id}/fork"
    launch_path = f"/v1/hosts/{source.host_id}/runners"
    browser_contract.json(fork_path, child.session_snapshot(), method="POST")
    browser_contract.json(launch_path, {"runner_id": "subchat-runner"}, method="POST")
    page.set_viewport_size({"width": width, "height": 844})
    page.goto(source.url)
    source.wait_for_stream()
    source_view = _view(page, "Chat A")
    expect(source_view.get_by_test_id("composer-workspace-dir")).to_be_visible()
    ready = "Send a message to get started." if empty_parent else "Answer from Chat A"
    expect(source_view.get_by_text(ready, exact=True)).to_be_visible()
    composer = source_view.get_by_label("Message the agent")
    composer.fill(f"/side {first_message}".rstrip())
    child_ack = (
        page.expect_response(
            lambda response: (
                response.request.method == "POST"
                and response.url.endswith(f"/v1/sessions/{child.session_id}/events")
            )
        )
        if first_message
        else nullcontext()
    )
    with (
        child_ack,
        page.expect_request(lambda request: request.url.endswith(fork_path), timeout=8000) as fork,
    ):
        if width < 500:
            source_view.get_by_role("button", name="Send", exact=True).tap()
        else:
            composer.press("Enter")
    boundary = (
        {"empty_history": True}
        if empty_parent
        else {"up_to_item_id": f"{source.session_id}-answer"}
    )
    assert fork.value.post_data_json == {"durable_subchat": True, **boundary}
    view = _view(page, "Follow-up notes")
    expect(view.get_by_label("Message the agent")).to_have_value("")
    view_id = f"conversation:{child.session_id}"
    expect(view).to_have_attribute("data-dock-view", view_id)
    child.emit(
        {
            "event": "session.title",
            "data": {"conversation_id": child.session_id, "title": "Revised follow-up"},
        }
    )
    renamed = _view(page, "Revised follow-up")
    expect(renamed).to_have_attribute("data-dock-view", view_id)
    expect(renamed.get_by_role("navigation", name="Conversation ancestry")).to_contain_text(
        "Revised follow-up"
    )
    assert source.event_posts == []
    assert len(child.event_posts) == bool(first_message)
    if first_message:
        assert child.event_posts[0]["body"]["data"]["content"] == [
            {"type": "input_text", "text": first_message},
        ]


_ITERATION5_PROFILES = [
    pytest.param(
        {"phone": False, "density": "comfortable", "theme": "light"},
        marks=pytest.mark.browser_context_args(
            viewport={"width": 1440, "height": 1000}, has_touch=False, is_mobile=False
        ),
        id="desktop-light-comfortable",
    ),
    pytest.param(
        {"phone": True, "density": "compact", "theme": "dark"},
        marks=[
            pytest.mark.only_browser("chromium"),
            pytest.mark.browser_context_args(
                viewport={"width": 390, "height": 844}, has_touch=True, is_mobile=True
            ),
        ],
        id="phone-dark-compact",
    ),
]


def _iteration5_activate(target: Locator, profile: dict[str, Any]) -> None:
    target.tap() if profile["phone"] else target.click()


def _iteration5_start(page: Page, chat: ChatSessionContract, profile: dict[str, Any]) -> None:
    page.emulate_media(reduced_motion="reduce")
    page.goto(chat.url)
    expect(
        _view(page, chat.session_snapshot()["title"]).get_by_label("Message the agent")
    ).to_be_visible()
    page.evaluate(
        """profile => {
          document.documentElement.dataset.listDensity = profile.density;
          document.documentElement.classList.toggle('dark', profile.theme === 'dark');
        }""",
        profile,
    )
    assert page.evaluate("matchMedia('(pointer: coarse)').matches") == profile["phone"]


def _iteration5_sidebar(page: Page, profile: dict[str, Any]) -> Locator:
    opener = page.get_by_role("button", name="Open navigation", exact=True)
    if opener.is_visible():
        _iteration5_activate(opener, profile)
    sidebar = page.get_by_role("complementary", name="Conversations", include_hidden=True)
    expect(sidebar).to_have_attribute("aria-hidden", "false")
    return sidebar
