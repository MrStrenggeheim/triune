# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
# Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
"""New Session owns its views before and after the first message."""

import re

import pytest
from playwright.sync_api import Page, Route, expect

from tests._helpers.picker_routes import OWN_AGENTS
from tests.browser_ui.chat._geometry_helpers import box
from tests.browser_ui.chat.session_contract import list_payload
from tests.browser_ui.chat.test_iteration6 import _chat_layout, _landing_routes, _navigation
from tests.browser_ui.chat.test_iteration6 import appearance as appearance
from tests.browser_ui.chat.test_unified_workspace import (
    WorkspaceJourney,
    _admission_payload,
    _capture,
    _navigate_chat,
    _open,
    _saved_dock,
    _view,
)
from tests.browser_ui.chat.test_unified_workspace import browser_errors as browser_errors
from tests.browser_ui.chat.test_unified_workspace import workspace_journey as workspace_journey


@pytest.mark.timeout(60)
def test_new_session_layout(
    page: Page,
    workspace_journey: WorkspaceJourney,
    appearance: tuple[str, str, str],
    output_path: str,
    browser_errors: list[str],
) -> None:
    desktop = appearance[0] == "desktop"
    old, created = workspace_journey.chats
    contract = old.contract
    _landing_routes(contract, workspace_journey)
    contract.json(OWN_AGENTS, list_payload([]))
    contract.json("/v1/skills", {"skills": []})
    contract.json(
        "/v1/info",
        {
            "single_user": True,
            "accounts_enabled": False,
            "needs_setup": False,
            "features": {"canvas": True},
            "durable_host_initial_input": True,
        },
    )
    created.set_items([])
    sessions = [old]
    contract.json("/v1/sessions", lambda _: list_payload([s.session_snapshot() for s in sessions]))
    messages = []

    def create(route: Route) -> None:
        if route.request.method != "POST":
            route.fallback()
            return
        content = _admission_payload(route)["initial_input"]["data"]["content"]
        messages.append(content[0]["text"])
        sessions.append(created)
        created.update_session(
            pending_inputs=[
                {
                    "pending_id": "queued",
                    "item_id": "first-input",
                    "position": 0,
                    "content": content,
                }
            ]
        )
        route.fulfill(json={"id": created.session_id, "initial_input_id": "first-input"})

    contract.route(contract._matcher("/v1/sessions"), create)
    page.add_init_script("""localStorage.setItem('omnigent:recent-workspaces',
      JSON.stringify({'browser-chat-host': ['/workspace']}));""")
    page.goto(old.url)
    original = _view(page, "Chat A").get_by_label("Message the agent")
    original.fill("Keep in Chat A")
    _open(page, "Finder")
    old_tab = page.get_by_role("tab", name="Chat A", exact=True)
    old_tab.click()
    expect(original).to_have_value("Keep in Chat A")
    saved = _chat_layout(page, old.session_id)
    finder = page.get_by_role("tab", name="Finder", exact=True)
    canvas = page.get_by_role("tab", name="Canvas", exact=True)
    landing = page.locator('[data-testid="new-chat-landing-input"]:visible')
    panes = page.locator(".dock-pane:visible")
    divider = page.get_by_role("separator", name="Resize panes")

    def new_session() -> None:
        _navigation(page).get_by_test_id("new-chat-button").click()
        expect(page).to_have_url(contract.base_url + "/")
        expect(landing).to_have_value("")
        for tab in (old_tab, finder, canvas, page.get_by_role("tab", name="Chat B", exact=True)):
            expect(tab).to_have_count(0)
        expect(divider).to_have_count(0)
        expect(panes.nth(1)).to_have_count(0)

    new_session()
    landing.fill("Start with Canvas")
    _open(page, "Canvas")
    expect(_view(page, "Canvas")).to_be_visible()
    _capture(page, output_path, "open-canvas")
    expect(old_tab).to_have_count(0)
    expect(finder).to_have_count(0)
    assert _chat_layout(page, old.session_id) == saved
    split_x = None
    if desktop:
        page.get_by_role("button", name="Layout presets").click()
        page.get_by_role("menuitem", name="Two columns").click()
        expect(panes).to_have_count(2)
        before = box(divider)["x"]
        divider.press("ArrowRight")
        split_x = box(divider)["x"]
        assert split_x > before
    else:
        page.get_by_role("tab", name=re.compile(r"^New (chat|session)$", re.I)).click()
    expect(landing).to_have_value("Start with Canvas")
    expect(canvas).to_be_visible()
    _capture(page, output_path, "draft")
    page.locator('[data-testid="new-chat-landing-submit"]:visible').click()
    expect(page).to_have_url(created.url)
    initial = (
        _view(page, "Chat B").locator('[data-role="user"]').filter(has_text="Start with Canvas")
    )
    expect(initial).to_have_count(1)
    assert messages == ["Start with Canvas"]
    assert _saved_dock(page)["activeConversationId"] == created.session_id

    def check_created_layout() -> None:
        expect(canvas).to_be_visible()
        expect(old_tab).to_have_count(0)
        expect(finder).to_have_count(0)
        expect(panes).to_have_count(2 if desktop else 1)
        if split_x is not None:
            expect(_view(page, "Canvas")).to_be_visible()
            assert box(divider)["x"] == pytest.approx(split_x, abs=1)
        assert box(page.get_by_role("tab", name="Chat B", exact=True))["x"] < box(canvas)["x"]

    check_created_layout()
    _capture(page, output_path, "created")
    new_session()
    _capture(page, output_path, "reset")
    _navigate_chat(page, old)
    expect(original).to_have_value("Keep in Chat A")
    expect(finder).to_be_visible()
    expect(canvas).to_have_count(0)
    assert _chat_layout(page, old.session_id) == saved
    _capture(page, output_path, "restored")
    _navigate_chat(page, created)
    check_created_layout()
    assert old.event_posts == created.event_posts == []
    assert browser_errors == []
