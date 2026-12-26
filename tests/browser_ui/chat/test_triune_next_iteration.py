# Triune additions: PolyForm Noncommercial 1.0.0; see LICENSING.md.
"""Shared controls and retained resources for the next Triune iteration."""

import json
import math
import re
from contextlib import ExitStack, contextmanager
from pathlib import Path
from urllib.parse import parse_qs, urlparse

import pytest
from playwright.sync_api import Page, Route, expect

from tests.browser_ui.chat._geometry_helpers import box, right_inset
from tests.browser_ui.chat.session_contract import chat_session_handle, list_payload, message_item
from tests.browser_ui.chat.test_unified_workspace import (
    WorkspaceJourney,
    _capture,
    _command,
    _navigate_chat,
    _open,
    _saved_dock,
    _view,
)
from tests.browser_ui.chat.test_unified_workspace import browser_errors as browser_errors
from tests.browser_ui.chat.test_unified_workspace import workspace_journey as workspace_journey
from tests.browser_ui.conftest import BrowserContract


def test_fifty_layouts_retire_while_preserving_draft_and_editor_undo(
    page: Page,
    workspace_journey: WorkspaceJourney,
    browser_contract: BrowserContract,
    output_path: str,
    browser_errors: list[str],
) -> None:
    """Fifty layouts retire clean history while reader choices and protected owners survive."""
    journey = workspace_journey
    first, reader = journey.chats
    source = "[label](https://example.test/needle)"
    reader_items = []
    for index in range(35):
        reader_items.extend(
            [
                message_item(
                    f"reader-user-{index}",
                    "user",
                    f"Request {index}",
                    response_id=f"reader-turn-{index}",
                ),
                message_item(
                    f"reader-work-{index}",
                    "assistant",
                    source if index == 12 else f"Narration {index}",
                    response_id=f"reader-turn-{index}",
                ),
                message_item(
                    f"reader-answer-{index}",
                    "assistant",
                    "\n\n".join(f"Answer {index}, paragraph {line}." for line in range(12)),
                    response_id=f"reader-turn-{index}",
                ),
            ]
        )
    reader.set_items(
        [
            {**item, "position": position}
            for position, item in reversed(list(enumerate(reader_items)))
        ]
    )

    def reader_page(request):
        query = parse_qs(urlparse(request.url).query)
        limit = int(query.get("limit", ["100"])[0])
        remaining = reader._items
        cursor = query.get("after", [None])[0]
        if cursor:
            position = next(item["position"] for item in remaining if item["id"] == cursor)
            remaining = [item for item in remaining if item["position"] < position]
        selected = remaining[:limit]
        return {**list_payload(selected), "has_more": len(remaining) > len(selected)}

    browser_contract.json(f"/v1/sessions/{reader.session_id}/items", reader_page)
    page.add_init_script("localStorage.setItem('omnigent:fold-assistant-narration', 'true')")
    with ExitStack() as stack:
        for index in range(2, 50):
            chat = stack.enter_context(
                contextmanager(chat_session_handle)(
                    page, browser_contract, session_id=f"retire-{index}"
                )
            )
            chat.update_session(title=f"Cold layout {index}", workspace="/workspace")
            chat.set_items(
                [
                    message_item(
                        f"retire-answer-{index}",
                        "assistant",
                        f"Answer in layout {index}",
                        response_id=f"retire-turn-{index}",
                    )
                ]
            )
            for endpoint in ("peer-messages", "branches"):
                browser_contract.json(
                    f"/v1/sessions/{chat.session_id}/{endpoint}", list_payload([])
                )
            browser_contract.json(f"/v1/sessions/{chat.session_id}/comments", [])
            browser_contract.json(f"/v1/sessions/{chat.session_id}/runtime-notices", {"data": []})
            browser_contract.json(
                f"/v1/sessions/{chat.session_id}/resources/shells", list_payload([])
            )
            journey.chats.append(chat)
        browser_contract.json("/v1/workbench-workspaces/resolve", journey.workspace, method="POST")
        browser_contract.json(
            "/v1/sessions",
            lambda _: list_payload([chat.session_snapshot() for chat in journey.chats]),
        )
        browser_contract.json(
            "/health",
            {
                "sessions": {
                    chat.session_id: {"runner_online": True, "host_online": True}
                    for chat in journey.chats
                }
            },
        )
        page.set_viewport_size({"width": 1440, "height": 1000})
        page.goto(first.url)
        _view(page, "Chat A").get_by_label("Message the agent").fill(
            "Draft retained after fifty layouts"
        )
        _open(page, "Finder")
        _view(page, "Finder").get_by_role("button", name="notes.py", exact=True).click()
        editor = _view(page, "notes.py")
        edit = editor.locator(".monaco-editor").first
        expect(edit).to_be_visible(timeout=30_000)
        journey.reject_writes = True
        edit.click()
        page.keyboard.press("Control+End")
        page.keyboard.press("End")
        page.keyboard.press("Enter")
        page.keyboard.insert_text("retained_delta = 42")
        editor.evaluate("el => { window.__protectedRetiredEditor = el; }")
        # Search opens original Markdown; the reader then explicitly closes its fold.
        start = source.index("needle")
        browser_contract.json(
            "/v1/sessions/search/messages",
            {
                "data": [
                    {
                        "session_id": reader.session_id,
                        "title": "Chat B",
                        "item_id": "reader-work-12",
                        "role": "assistant",
                        "created_at": 1,
                        "text": source,
                        "text_start": 0,
                        "content_hash": "fixture",
                        "snippet": source,
                        "snippet_start": 0,
                        "ranges": [{"start": start, "end": start + 6}],
                        "occurrence_count": 1,
                    }
                ],
                "has_more": False,
                "next_cursor": None,
            },
        )
        _navigate_chat(page, reader)
        reader_view = _view(page, "Chat B")
        page.keyboard.press("ControlOrMeta+f")
        page.get_by_role("region", name="Chat search").get_by_label(
            "Search chats", exact=True
        ).fill("needle")
        page.get_by_role("region", name="Chat search").get_by_role(
            "button", name=re.compile(r"^Chat B: Assistant")
        ).click()
        original = reader_view.locator(
            '[data-search-item-id="reader-work-12"] [data-chat-plain-text]'
        )
        expect(original).to_have_text(source, timeout=15_000)
        fold = reader_view.locator(
            '[data-message-id="reader-turn-12"] [data-testid="turn-worked-fold"]'
        )
        expect(fold).to_have_attribute("data-state", "open")
        page.get_by_test_id("context-search-bar").get_by_role(
            "button", name="Close search", exact=True
        ).click()
        fold.get_by_role("button", name="Worked", exact=True).click()
        expect(fold).to_have_attribute("data-state", "closed")
        _command(page, "Close focused view")
        expect(reader_view).to_have_count(0)
        _command(page, "Reopen closed view")
        expect(fold).to_have_attribute("data-state", "closed")
        fold.get_by_role("button", name="Worked", exact=True).click()
        expect(original).to_have_text(source)
        scroller = reader_view.locator('[role="log"] > div').first
        scroller.dispatch_event("wheel")
        scroller.evaluate("""el => {
            const row = el.querySelector('[data-message-id="reader-turn-12"]');
            el.scrollTop += row.getBoundingClientRect().top - el.getBoundingClientRect().top - 70;
            el.dispatchEvent(new Event('scroll'));
        }""")
        anchor = reader_view.locator('[data-message-id="reader-turn-12"]')
        offset = anchor.bounding_box()["y"] - scroller.bounding_box()["y"]
        observations = []
        busy = journey.chats[2]
        for index, chat in enumerate(journey.chats[2:], 2):
            _navigate_chat(page, chat)
            expect(
                _view(page, chat.session_snapshot()["title"]).get_by_text(
                    f"Answer in layout {index}", exact=True
                )
            ).to_be_visible()
            if chat is busy:
                busy.wait_for_stream()
                busy.emit_busy("cache-busy-turn")
                busy.emit(
                    {
                        "event": "response.output_text.delta",
                        "data": {
                            "message_id": "cache-busy-preview",
                            "index": 0,
                            "delta": "Pending native work must survive cache pressure",
                            "final": False,
                        },
                    }
                )
                expect(
                    _view(page, chat.session_snapshot()["title"]).get_by_text(
                        "Pending native work must survive cache pressure", exact=True
                    )
                ).to_be_visible()
            count = page.locator("[data-dock-view]").count()
            observations.append({"visited": index + 1, "mounted": count})
            if index >= 3:
                assert count <= 4, observations
        final = journey.chats[-1]
        final.wait_for_stream()
        live = message_item(
            "retirement-live",
            "assistant",
            "RETIREMENT_LIVE_UPDATE",
            response_id="live-after-fifty",
        )
        final.emit({"event": "response.output_item.done", "data": {"item": live}})
        expect(
            _view(page, final.session_snapshot()["title"]).get_by_text(
                "RETIREMENT_LIVE_UPDATE", exact=True
            )
        ).to_be_visible()
        assert len(_saved_dock(page)["chats"]) >= 50
        expect(page.get_by_text("Conversation stream capacity", exact=True)).to_have_count(0)
        # A held canonical read distinguishes real model retirement from a hidden warm DOM.
        expect(reader_view).to_have_count(0)
        held: list[Route] = []
        reader_released = False

        def hold_reader(route: Route) -> None:
            if reader_released:
                route.fallback()
            else:
                held.append(route)

        browser_contract.route(
            re.compile(
                rf"^{re.escape(reader.base_url)}/v1/sessions/{reader.session_id}/items(?:\?.*)?$"
            ),
            hold_reader,
        )
        with page.expect_request(re.compile(rf"/v1/sessions/{reader.session_id}/items(?:\?.*)?$")):
            _navigate_chat(page, reader)
        expect(anchor).to_have_count(0)
        assert held, "An evicted reader must fetch canonical history"
        reader_released = True
        for route in held:
            route.fulfill(json=reader_page(route.request))
        expect(original).to_have_text(source, timeout=15_000)
        expect(fold).to_have_attribute("data-state", "open")
        page.wait_for_function(
            """({view, offset}) => {
            const row = view.querySelector('[data-message-id="reader-turn-12"]');
            const scroller = view.querySelector('[role="log"] > div');
            return !!row && Math.abs(row.getBoundingClientRect().top
                - scroller.getBoundingClientRect().top - offset) < 3;
        }""",
            arg={"view": reader_view.element_handle(), "offset": offset},
            timeout=10_000,
        )
        _navigate_chat(page, busy)
        expect(
            _view(page, busy.session_snapshot()["title"]).get_by_text(
                "Pending native work must survive cache pressure", exact=True
            )
        ).to_be_visible()
        _navigate_chat(page, first)
        page.get_by_role("tab", name="Chat A", exact=True).click()
        expect(_view(page, "Chat A").get_by_label("Message the agent")).to_have_value(
            "Draft retained after fifty layouts"
        )
        page.get_by_role("tab", name="notes.py", exact=True).click()
        expect(editor).to_be_visible()
        assert editor.evaluate("el => el === window.__protectedRetiredEditor")
        expect(editor.locator(".view-line").filter(has_text="retained_delta = 42")).to_be_visible()
        edit.click()
        page.keyboard.press("Control+z")
        # Monaco may create semantic undo stops within one text insertion.
        expect(editor.locator(".view-line").filter(has_text="retained_delta = 42")).to_have_count(
            0
        )
        assert "retained_delta" not in journey.files["notes.py"]
        Path(output_path).mkdir(parents=True, exist_ok=True)
        (Path(output_path) / "fifty-layout-observations.json").write_text(
            json.dumps(observations, indent=2)
        )
        _capture(page, output_path, "fifty-layouts-draft-and-undo")
        assert browser_errors == []


@pytest.mark.parametrize(
    "width",
    [
        pytest.param(390, id="narrow-fine"),
        pytest.param(
            375, marks=pytest.mark.browser_context_args(has_touch=True), id="phone-touch"
        ),
        pytest.param(1440, id="desktop"),
        pytest.param(
            1024, marks=pytest.mark.browser_context_args(has_touch=True), id="wide-touch"
        ),
    ],
)
def test_original_composer_shelf_requests_and_counts(
    page: Page,
    workspace_journey: WorkspaceJourney,
    browser_contract: BrowserContract,
    output_path: str,
    browser_errors: list[str],
    width: int,
) -> None:
    """Existing forms sit above the composer without overflow or moving its controls."""
    first = workspace_journey.chats[0]
    first.update_session(
        todos=[{"content": "Verify native controls", "status": "in_progress", "activeForm": ""}],
        background_task_count=1,
        background_tasks=[
            {
                "id": "shell",
                "type": "shell",
                "description": "Focused checks",
                "command": "pnpm test",
                "status": "running",
            }
        ],
    )
    browser_contract.json(
        f"/v1/sessions/{first.session_id}/child_sessions",
        {
            "data": [
                {
                    "id": "helper",
                    "title": "Hilbert",
                    "session_name": "Hilbert",
                    "task_summary": "Inspect child controls",
                    "busy": True,
                    "current_task_status": "in_progress",
                    "pending_elicitations_count": 0,
                    "labels": {},
                }
            ]
        },
    )
    page.set_viewport_size({"width": width, "height": 1000 if width > 500 else 844})
    page.goto(first.url)
    editor = _view(page, "Chat A").get_by_label("Message the agent")
    editor.fill("Keep this draft")
    first.wait_for_stream()
    for key, extra in [
        (
            "question",
            {
                "ask_user_question": {
                    "questions": [
                        {
                            "id": "coverage",
                            "question": "Which checks should run?",
                            "options": [{"label": "Focused", "description": "Changed controls"}],
                            "multiSelect": False,
                        },
                        {
                            "id": "timing",
                            "question": "Run them now?",
                            "options": [{"label": "After review"}],
                            "multiSelect": False,
                        },
                    ]
                }
            },
        ),
        ("permission", {}),
    ]:
        first.emit(
            {
                "event": "response.elicitation_request",
                "data": {
                    "type": "response.elicitation_request",
                    "elicitation_id": key,
                    "params": {
                        "mode": "form",
                        "message": "Allow focused checks",
                        "phase": "tool_call",
                        "policy_name": "native",
                        "requestedSchema": {},
                        **extra,
                    },
                },
            }
        )
    shelf = page.get_by_test_id("composer-attention-shelf")
    expect(shelf.get_by_role("button", name="Questions: 1", exact=True)).to_be_visible()
    expect(shelf.get_by_role("button", name="Approvals: 1", exact=True)).to_be_visible()
    expect(shelf.get_by_test_id("background-task-pill")).to_contain_text("1")
    expect(shelf.get_by_test_id("subagent-task-pill")).to_contain_text("1")
    expect(shelf.get_by_role("button", name="Plan: 0 of 1 completed", exact=True)).to_be_visible()
    assert shelf.locator(".lucide-chevron-down").count() == 0
    assert shelf.evaluate("el => el.scrollWidth <= el.clientWidth + 1")
    presence = shelf.locator("xpath=ancestor::div[contains(@class, 'composer-shelf-presence')]")
    touch = page.evaluate("matchMedia('(any-pointer: coarse)').matches")
    assert touch == (width in (375, 1024))
    for density, desktop_height in (("compact", 30), ("comfortable", 34)):
        enlarged = (width < 768 and density == "comfortable") or (width >= 768 and touch)
        page.locator("html").evaluate("(el, value) => el.dataset.listDensity = value", density)
        expect(presence).to_have_css("height", f"{45 if enlarged else desktop_height}px")
        if width < 768 and density == "compact":
            faces = shelf.locator("[data-composer-shelf-face]")
            edges, first_face, last_face = box(presence), box(faces.first), box(faces.last)
            assert first_face["x"] - edges["x"] == right_inset(edges, last_face) == 3
            assert first_face["y"] - edges["y"] == 3
            assert edges["y"] + edges["height"] - last_face["y"] - last_face["height"] == 3
        for button in shelf.get_by_role("button").all():
            face = button.locator("[data-composer-shelf-face]")
            expect(face).to_have_css("height", "24px")
            expect(button).to_have_css("height", "44px" if enlarged else "24px")
            assert button.evaluate("""el => {
              const b = el.getBoundingClientRect();
              const x = b.left + b.width / 2, y = b.top + b.height / 2;
              const face = el.querySelector('[data-composer-shelf-face]').getBoundingClientRect();
              if (Math.abs(face.top + face.height / 2 - y) > 0.5) return false;
              let hitRows = 0;
              for (let py = Math.floor(b.top) - 1; py <= Math.ceil(b.bottom); py++) {
                if (el.contains(document.elementFromPoint(x, py))) hitRows++;
              }
              if (hitRows < b.height || b.width < b.height) return false;
              return [[x, b.top + 1], [x, b.bottom - 1], [b.left + 1, y], [b.right - 1, y]]
                .every(([px, py]) => el.contains(document.elementFromPoint(px, py)));
            }""")
    for test_id, name, edge in (
        ("subagent-task-pill", "1 sub-agent: 1 active", "top"),
        ("background-task-pill", "1 background task", "bottom"),
    ):
        trigger = shelf.get_by_test_id(test_id)
        bounds = trigger.bounding_box()
        assert bounds and (not enlarged or bounds["width"] >= 44)
        x = bounds["x"] + bounds["width"] / 2
        # A synthesized tap rounds its coordinates; keep it inside the target edge.
        y = (
            math.ceil(bounds["y"]) + 1
            if edge == "top"
            else math.floor(bounds["y"] + bounds["height"]) - 1
        )
        if touch:
            page.touchscreen.tap(x, y)
        else:
            page.mouse.move(x, y)
            page.mouse.down()
            expect(trigger).to_have_css("background-color", "rgba(0, 0, 0, 0)")
            expect(trigger.locator("[data-composer-shelf-face]")).not_to_have_css(
                "background-color", "rgba(0, 0, 0, 0)"
            )
            page.mouse.up()
        expect(page.get_by_role("dialog", name=name, exact=True)).to_be_visible()
        page.keyboard.press("Escape")
        expect(trigger).to_be_focused()
    _capture(page, output_path, f"shelf-focus-{width}")
    shelf.get_by_role("button", name="Questions: 1", exact=True).click()
    panel = page.get_by_role("dialog", name="Questions", exact=True)
    form = panel.get_by_test_id("ask-user-question-form")
    expect(form.locator("legend")).to_have_text("Which checks should run?")
    expect(form.locator("legend")).to_have_css("font-weight", "600")
    expect(panel.get_by_test_id("ask-user-question-progress")).to_have_count(0)
    expect(panel.get_by_role("button", name="Skip (0/2)", exact=True)).to_be_visible()
    panel.get_by_role("radio", name=re.compile(r"^Focused")).check()
    expect(panel.get_by_role("button", name="Next (1/2)", exact=True)).to_be_visible()
    panel.get_by_role("button", name="Next (1/2)", exact=True).click()
    expect(form.locator("legend")).to_have_text("Run them now?")
    expect(panel.get_by_role("button", name="Submit (1/2)", exact=True)).to_be_enabled()
    expect(panel.locator(".activity-message-header")).to_have_count(0)
    panel.get_by_role("button", name="Previous", exact=True).click()
    expect(panel.get_by_role("radio", name=re.compile(r"^Focused"))).to_be_checked()
    _capture(page, output_path, f"shelf-question-{width}")
    page.keyboard.press("Escape")
    expect(editor).to_have_value("Keep this draft")
    shelf.get_by_role("button", name="Plan: 0 of 1 completed", exact=True).click()
    expect(page.get_by_text("Verify native controls", exact=True)).to_be_visible()
    _capture(page, output_path, f"shelf-plan-{width}")
    assert browser_errors == []


def test_pane_add_empty_state_and_mobile_search(
    page: Page, workspace_journey: WorkspaceJourney, output_path: str, browser_errors: list[str]
) -> None:
    first = workspace_journey.chats[0]
    page.set_viewport_size({"width": 1440, "height": 1000})
    page.goto(first.url)
    chat = _view(page, "Chat A")
    chat.get_by_label("Message the agent").fill("Keep this draft")
    add_view = page.get_by_role("button", name="Add view to pane", exact=True)
    for density, size in (("compact", 32), ("comfortable", 44)):
        page.evaluate("value => document.documentElement.dataset.listDensity = value", density)
        page.wait_for_function(
            """expected => {
          const control = document.querySelector('[aria-label="Add view to pane"]');
          const box = control.getBoundingClientRect();
          return Math.abs(box.width - expected) <= 1 && Math.abs(box.height - expected) <= 1;
        }""",
            arg=size,
        )
        bounds = add_view.bounding_box()
        assert bounds and abs(bounds["width"] - size) <= 1 and abs(bounds["height"] - size) <= 1
    page.get_by_role("button", name="Add view to pane", exact=True).click()
    page.get_by_role("menuitem", name="Finder", exact=True).click()
    expect(page.get_by_role("tab", name="Finder", exact=True)).to_be_visible()
    expect(page.locator(".dock-pane:not([hidden])")).to_have_count(1)
    page.get_by_role("button", name="Close Finder", exact=True).click()
    expect(chat.get_by_label("Message the agent")).to_have_value("Keep this draft")
    page.set_viewport_size({"width": 390, "height": 844})
    if page.get_by_role("button", name="Close navigation", exact=True).is_visible():
        page.keyboard.press("Control+b")
    search = page.get_by_role("button", name="Search or run a command", exact=True)
    bounds = search.bounding_box()
    assert bounds and bounds["width"] > 44
    expect(search).to_contain_text("Search or run a command")
    _capture(page, output_path, "phone-expanded-search-and-pane-plus")
    page.get_by_role("button", name="Close Chat A", exact=True).click()
    expect(page.get_by_text("Open a chat or tool to get started.", exact=True)).to_be_visible()
    open_button = page.locator("main").get_by_role("button", name="Open view", exact=True)
    expect(open_button).to_be_visible()
    open_button.click()
    expect(page.get_by_role("menuitem", name="Finder", exact=True)).to_be_visible()
    _capture(page, output_path, "phone-empty-workspace-open")
    assert browser_errors == []


def test_explorer_retains_rows_and_scroll_across_hidden_layouts(
    page: Page,
    workspace_journey: WorkspaceJourney,
    browser_contract: BrowserContract,
    output_path: str,
    browser_errors: list[str],
) -> None:
    first, second = workspace_journey.chats
    base = "/v1/workbench-workspaces/workspace-files/resources/environments/default/filesystem"
    listing = list_payload(
        [
            {
                "path": f"file-{index:04d}.txt",
                "name": f"file-{index:04d}.txt",
                "type": "file",
                "bytes": 17,
            }
            for index in range(220)
        ]
    )
    for suffix in ("", "/", "/workspace"):
        browser_contract.json(base + suffix, listing)
    page.set_viewport_size({"width": 1440, "height": 1000})
    page.goto(first.url)
    page.get_by_role("button", name="Open view", exact=True).click()
    page.get_by_role("menuitem", name="Finder", exact=True).click()
    tree = _view(page, "Finder").get_by_role("tree", name="Workspace files")
    expect(tree.get_by_text("file-0000.txt", exact=True)).to_be_visible()
    snapshots = []
    for offset in (0, 1200, 3400, 0):
        tree.evaluate(
            """(el,offset) => {
              el.dispatchEvent(new WheelEvent('wheel', {bubbles:true}));
              el.scrollTop=offset;
              el.dispatchEvent(new Event('scroll'));
            }""",
            offset,
        )
        page.wait_for_timeout(100)
        before = tree.evaluate("el => ({top:el.scrollTop,height:el.scrollHeight})")
        # Newly measured virtual rows can adjust the requested offset slightly.
        assert abs(before["top"] - offset) <= 100, before
        _navigate_chat(page, second)
        _navigate_chat(page, first)
        expect(tree).to_be_visible()
        page.wait_for_timeout(200)
        after = tree.evaluate("el => ({top:el.scrollTop,height:el.scrollHeight})")
        assert abs(before["top"] - after["top"]) <= 1, (before, after)
        assert abs(before["height"] - after["height"]) <= 1, (before, after)
        snapshots.append({"offset": offset, "before": before, "after": after})
    Path(output_path).mkdir(parents=True, exist_ok=True)
    Path(output_path, "retained-explorer-geometry.json").write_text(
        json.dumps(snapshots, indent=2)
    )
    _capture(page, output_path, "retained-explorer-stable-after-switches")
    assert browser_errors == []
