# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
# Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
"""Iteration 6 journeys through the built SPA and sealed browser contracts.

Native insets are synthetic CSS emulation; gallery touches use Chromium CDP.
Run only after the parent freezes and builds the integrated candidate.
"""

from __future__ import annotations

import io
import json
import re
from itertools import pairwise
from pathlib import Path
from typing import Any
from urllib.parse import parse_qs, urlparse

import pytest
from PIL import Image
from playwright.sync_api import Locator, Page, Route, expect

from tests.browser_ui.chat._geometry_helpers import (
    TOLERANCE,
    assert_no_overlap,
    assert_same_vertical_center,
    assert_within_viewport,
    box,
)
from tests.browser_ui.chat.session_contract import list_payload, message_item
from tests.browser_ui.chat.test_unified_workspace import (
    WorkspaceJourney,
    _capture,
    _navigate_chat,
    _open,
    _saved_dock,
    _view,
)
from tests.browser_ui.chat.test_unified_workspace import browser_errors as browser_errors
from tests.browser_ui.chat.test_unified_workspace import workspace_journey as workspace_journey
from tests.browser_ui.conftest import BrowserContract

DESKTOP = ("desktop", "light", "comfortable")
PHONE = ("phone", "dark", "compact")
AGENT_NAME = "Geometry helper with a deliberately long display name"
pytestmark = pytest.mark.timeout(90)


@pytest.fixture(
    params=[
        pytest.param(DESKTOP, id="desktop-light-comfortable"),
        pytest.param(
            PHONE,
            id="phone-dark-compact",
            marks=pytest.mark.browser_context_args(has_touch=True, is_mobile=True),
        ),
    ]
)
def appearance(page: Page, request: pytest.FixtureRequest) -> tuple[str, str, str]:
    device, theme, density = request.param
    page.set_default_timeout(8_000)
    page.set_viewport_size(
        {"width": 390 if device == "phone" else 1440, "height": 844 if device == "phone" else 1000}
    )
    page.emulate_media(color_scheme=theme, reduced_motion="reduce")
    # Seed once, so cold navigations cannot undo the settings changed by a journey.
    page.add_init_script(
        f"""if (!sessionStorage.getItem('iteration6:appearance-seeded')) {{
          localStorage.setItem('web-theme', {json.dumps(theme)});
          localStorage.setItem('omnigent:list-density', {json.dumps(density)});
          sessionStorage.setItem('iteration6:appearance-seeded', 'true');
        }}"""
    )
    return device, theme, density


def _evidence(output_path: str, name: str, value: Any) -> None:
    root = Path(output_path)
    root.mkdir(parents=True, exist_ok=True)
    (root / f"{name}.json").write_text(json.dumps(value, indent=2) + "\n")


def _navigation(page: Page) -> Locator:
    toggle = page.get_by_role("button", name="Open navigation", exact=True)
    if toggle.is_visible():
        toggle.click()
    return page.locator("aside.conversations-sidebar:visible")


def _close_phone_navigation(page: Page) -> None:
    scrim = page.get_by_test_id("sidebar-scrim")
    if scrim.is_visible() and scrim.get_attribute("tabindex") == "0":
        scrim.click(position={"x": page.viewport_size["width"] - 4, "y": 180})


def _landing_routes(contract: BrowserContract, journey: WorkspaceJourney) -> None:
    host_id = journey.chats[0].host_id
    for suffix in ("", "/workspace"):
        contract.json(
            f"/v1/hosts/{host_id}/filesystem{suffix}", {"available": True, **list_payload([])}
        )


def _chat_layout(page: Page, conversation_id: str) -> dict:
    return next(
        entry["layout"]
        for entry in _saved_dock(page)["chats"]
        if entry["conversationId"] == conversation_id
    )


def _assert_new_destination(page: Page, base_url: str) -> None:
    expect(page).to_have_url(base_url + "/")
    expect(page.get_by_test_id("new-chat-landing-input")).to_be_visible()
    navigation = _navigation(page)
    expect(navigation.locator('[data-sidebar-session-id] [aria-current="page"]')).to_have_count(0)
    new_session = navigation.get_by_test_id("new-chat-button")
    # This nav link exposes selection through the shared paint rather than aria-current.
    assert new_session.evaluate("""element => {
      const probe = document.createElement('span');
      probe.style.backgroundColor = 'var(--sidebar-active)';
      element.append(probe);
      const selected = getComputedStyle(probe).backgroundColor;
      probe.remove();
      return getComputedStyle(element).backgroundColor === selected;
    }""")
    _close_phone_navigation(page)


def test_startup_restores_owner_and_respects_explicit_destinations(
    page: Page,
    workspace_journey: WorkspaceJourney,
    browser_contract: BrowserContract,
    appearance: tuple[str, str, str],
    output_path: str,
    browser_errors: list[str],
) -> None:
    first, second = workspace_journey.chats
    _landing_routes(browser_contract, workspace_journey)
    page.goto(first.url)
    composer = _view(page, "Chat A").get_by_label("Message the agent", exact=True)
    composer.fill("Iteration 6 retained owner draft")
    _open(page, "Finder")
    page.get_by_role("tab", name="Chat A", exact=True).click()
    composer.click()
    saved_layout = _chat_layout(page, first.session_id)
    assert _saved_dock(page)["activeConversationId"] == first.session_id
    assert page.evaluate("localStorage.getItem('triune:startup-destination')") is None

    with page.expect_request(
        lambda request: (
            urlparse(request.url).path == f"/v1/sessions/{first.session_id}"
            and parse_qs(urlparse(request.url).query).get("include_items") == ["false"]
        )
    ):
        page.goto(browser_contract.base_url + "/")
    expect(page).to_have_url(first.url)
    expect(composer).to_have_value("Iteration 6 retained owner draft")
    assert _chat_layout(page, first.session_id) == saved_layout
    navigation = _navigation(page)
    expect(
        navigation.locator(f'[data-sidebar-session-id="{first.session_id}"] [aria-current="page"]')
    ).to_have_count(1)
    _capture(page, output_path, "startup-restored-owner-and-selection")

    navigation.get_by_test_id("new-chat-button").click()
    _assert_new_destination(page, browser_contract.base_url)
    assert _saved_dock(page)["activeConversationId"] == first.session_id
    assert _chat_layout(page, first.session_id) == saved_layout
    _capture(page, output_path, "startup-deliberate-new-session")

    _navigate_chat(page, first)
    expect(composer).to_have_value("Iteration 6 retained owner draft")
    _navigation(page).get_by_test_id("settings-button").click()
    page.get_by_test_id("settings-nav-appearance").click()
    layout = page.get_by_test_id("settings-group-density")
    continue_card = layout.get_by_test_id("startup-continue")
    new_card = layout.get_by_test_id("startup-new")
    expect(continue_card).to_have_attribute("role", "radio")
    expect(continue_card).to_have_attribute("aria-checked", "true")
    new_card.click()
    expect(new_card).to_have_attribute("aria-checked", "true")
    assert page.evaluate("localStorage.getItem('triune:startup-destination')") == "new"
    _capture(page, output_path, "startup-settings-new-chat")

    if appearance == DESKTOP:
        with page.expect_download() as download:
            page.get_by_test_id("export-settings-button").click()
        exported = json.loads(Path(download.value.path()).read_text())
        assert exported["settings"]["triune:startup-destination"] == "new"
        _evidence(output_path, "startup-export", exported)

    page.goto(browser_contract.base_url + "/")
    _assert_new_destination(page, browser_contract.base_url)
    assert _chat_layout(page, first.session_id) == saved_layout
    # A cold explicit /c link wins even when the saved owner and preference differ.
    page.goto(second.url)
    expect(page).to_have_url(second.url)
    expect(_view(page, "Chat B").get_by_label("Message the agent")).to_be_visible()
    _navigate_chat(page, first)
    expect(composer).to_have_value("Iteration 6 retained owner draft")
    assert _chat_layout(page, first.session_id) == saved_layout

    if appearance == DESKTOP:
        page.goto(browser_contract.base_url + "/settings/appearance")
        page.get_by_test_id("reset-appearance-button").click()
        reset = page.get_by_role("dialog", name="Reset appearance?", exact=True)
        reset.get_by_test_id("reset-appearance-confirm").click()
        expect(reset).to_be_hidden()
        expect(page.get_by_test_id("startup-continue")).to_have_attribute("aria-checked", "true")
        page.goto(browser_contract.base_url + "/")
        expect(page).to_have_url(first.url)
        expect(composer).to_have_value("Iteration 6 retained owner draft")
    _evidence(output_path, "startup-layout-retained", _chat_layout(page, first.session_id))
    assert browser_errors == []


@pytest.mark.parametrize("appearance", [DESKTOP], ids=["desktop-light-comfortable"], indirect=True)
def test_startup_missing_owner_falls_back_without_erasing_layout(
    page: Page,
    workspace_journey: WorkspaceJourney,
    browser_contract: BrowserContract,
    appearance: tuple[str, str, str],
    output_path: str,
    browser_errors: list[str],
) -> None:
    first = workspace_journey.chats[0]
    _landing_routes(browser_contract, workspace_journey)
    page.goto(first.url)
    _view(page, "Chat A").get_by_label("Message the agent").fill("Retain inaccessible draft")
    _open(page, "Finder")
    saved_layout = _chat_layout(page, first.session_id)
    requests: list[str] = []

    def missing_owner(route: Route) -> None:
        requests.append(route.request.url)
        route.fulfill(status=404, json={"detail": "Session no longer available"})

    browser_contract.route(
        browser_contract._matcher(f"/v1/sessions/{first.session_id}"), missing_owner
    )
    page.goto(browser_contract.base_url + "/")
    _assert_new_destination(page, browser_contract.base_url)
    expect(page.get_by_role("status").filter(has_text="Restoring session…")).to_have_count(0)
    assert requests
    assert _chat_layout(page, first.session_id) == saved_layout
    _capture(page, output_path, "startup-missing-owner-fallback")
    browser_contract.json(f"/v1/sessions/{first.session_id}", first.session_snapshot())
    _navigate_chat(page, first)
    expect(_view(page, "Chat A").get_by_label("Message the agent")).to_have_value(
        "Retain inaccessible draft"
    )
    assert browser_errors == []


def test_sidebar_rollup_uses_revealable_children_only_while_collapsed(
    page: Page,
    workspace_journey: WorkspaceJourney,
    browser_contract: BrowserContract,
    appearance: tuple[str, str, str],
    output_path: str,
    browser_errors: list[str],
) -> None:
    first, second = workspace_journey.chats
    second.update_session(
        branch={"source_conversation_id": first.session_id, "reference_only": True},
        labels={"omnigent.subchat.conversation_id": second.session_id},
        status="running",
        pending_elicitations_count=2,
        activity={
            "own_status": "running",
            "descendant_running": False,
            "descendants_complete": True,
            "descendants": [],
        },
    )
    # Match the current server projection: unknown error coverage is explicit.
    visible_child = {
        "id": second.session_id,
        "status": "running",
        "updated_at": 1_704_067_200,
        "pending_elicitations_count": 2,
        "viewer_last_seen": 1_704_067_200,
        "viewer_unread": False,
        "latest_error": "unknown",
        "branch_source_id": first.session_id,
        "parent_session_id": None,
        "archived": False,
        "project_id": None,
        "labels": {},
        "permission_level": 4,
        "owner": "local",
    }
    excluded = [
        {
            **visible_child,
            "id": "archived-branch",
            "archived": True,
            "status": "failed",
            "pending_elicitations_count": 9,
        },
        {
            **visible_child,
            "id": "filtered-branch",
            "status": "failed",
            "project_id": "hidden-project",
            "pending_elicitations_count": 7,
        },
        {
            **visible_child,
            "id": "delegation-only",
            "branch_source_id": None,
            "parent_session_id": first.session_id,
            "status": "failed",
        },
    ]
    first.update_session(
        status="idle",
        sidebar_tree_working=True,
        activity={
            "own_status": "idle",
            "descendant_running": True,
            "descendants_complete": True,
            "descendants": [visible_child, *excluded],
        },
    )

    ordinary_fork = {
        **first.session_snapshot(),
        "id": "ordinary-fork",
        "sidebar_tree_working": False,
        "title": "Ordinary fork",
        "branch": {"source_conversation_id": first.session_id, "reference_only": True},
        "labels": {"omnigent.subchat.sidebar_parent_id": first.session_id},
        "activity": {"own_status": "idle", "descendant_running": False},
    }

    def sessions(request: Any) -> dict:
        query = parse_qs(urlparse(request.url).query)
        if query.get("pinned") == ["true"]:
            return list_payload([])
        return list_payload(
            [
                {**first.session_snapshot(), "has_sidebar_children": True},
                ordinary_fork,
            ]
        )

    browser_contract.json("/v1/sessions", sessions)
    browser_contract.json(
        f"/v1/sessions/{first.session_id}/branch-children",
        list_payload([second.session_snapshot()]),
    )
    browser_contract.json("/v1/sessions/ordinary-fork/items", list_payload([]))
    page.goto(first.url)
    expect(_view(page, "Chat A").get_by_label("Message the agent")).to_be_enabled()
    sidebar = _navigation(page)
    root = sidebar.locator(f'[data-sidebar-session-id="{first.session_id}"]')
    child = sidebar.locator(f'[data-sidebar-session-id="{second.session_id}"]')
    peer = sidebar.locator('[data-sidebar-session-id="ordinary-fork"]')
    expect(peer).to_be_visible()
    expect(child).to_have_count(0)
    assert (
        peer.evaluate("row => row.closest('li').style.getPropertyValue('--sidebar-row-inset')")
        == "0px"
    )
    expand = root.get_by_role("button", name=re.compile("^Expand subchats of Chat A"))
    expect(expand).to_be_visible()
    badges = root.get_by_test_id("session-state-badge")
    expect(badges).to_have_attribute("data-state", "running")
    expect(peer.get_by_test_id("running-dot")).to_have_count(0)
    if appearance[0] == "phone":
        actions = root.get_by_test_id("conversation-actions")
        expect(actions).to_be_visible()
        assert box(expand)["x"] > box(actions)["x"]
    primary = sidebar.get_by_test_id("sidebar-primary-nav")
    expect(primary).to_have_css("padding-top", "0px" if appearance[0] == "phone" else "8px")
    expect(primary).to_have_css("padding-bottom", "8px")
    footer = sidebar.get_by_test_id("sidebar-settings-footer")
    expect(footer).to_have_css("padding-top", "8px")
    expect(footer).to_have_css("padding-bottom", "8px")
    expect(root).to_have_attribute("data-status-coverage", "partial")
    _capture(page, output_path, "sidebar-collapsed-partial-status")
    expand.click()
    expect(child).to_be_visible()
    expect(peer).to_have_count(1)
    expect(badges).to_have_attribute("data-state", "running")
    expect(root).not_to_have_attribute("data-status-coverage", "partial")
    expect(child.get_by_test_id("session-state-badge")).to_have_count(2)
    _capture(page, output_path, "sidebar-expanded-tree-working")
    collapse = root.get_by_role("button", name="Collapse subchats of Chat A", exact=True)
    if appearance[0] == "desktop":
        page.mouse.move(0, 0)
        expect(collapse).to_have_css("background-color", "rgba(0, 0, 0, 0)")
        collapse.hover()
        expect(collapse).not_to_have_css("background-color", "rgba(0, 0, 0, 0)")
    collapse.click()
    expect(badges).to_have_attribute("data-state", "running")

    # A new authorized projection may revoke a member while branch metadata is retained.
    first.update_session(
        sidebar_tree_working=False,
        activity={
            "own_status": "idle",
            "descendant_running": True,
            "descendants_complete": True,
            "descendants": excluded,
        },
    )
    page.reload()
    expect(_view(page, "Chat A").get_by_label("Message the agent")).to_be_enabled()
    sidebar = _navigation(page)
    root = sidebar.locator(f'[data-sidebar-session-id="{first.session_id}"]')
    expect(
        root.get_by_role("button", name="Expand subchats of Chat A", exact=True)
    ).to_be_visible()
    expect(root.get_by_test_id("session-state-badge")).to_have_count(0)
    expect(root).to_have_attribute("data-status-coverage", "partial")
    _capture(page, output_path, "sidebar-revoked-member-not-restored-from-tree")
    _evidence(output_path, "sidebar-projection", first.session_snapshot()["activity"])
    assert browser_errors == []


def _settle_popup(popup: Locator) -> None:
    expect(popup).to_be_visible()
    popup.evaluate("""async element => {
      for (const animation of element.getAnimations({subtree: true})) {
        if (animation.effect?.getTiming().iterations !== Infinity) animation.finish();
      }
      await new Promise(requestAnimationFrame);
      await new Promise(requestAnimationFrame);
    }""")


def _popup_gap(popup: Locator, trigger: Any) -> dict:
    _settle_popup(popup)
    geometry = popup.evaluate(
        """(popup, trigger) => {
      const surface = trigger.querySelector(
        '[data-header-action-surface], [data-composer-shelf-face]') || trigger;
      const nearest = trigger.closest('.workbench-app-bar, .workspace-control-header, ' +
        '.chat-header, .composer-shelf-content, .composer-shelf-surface');
      const row = nearest.closest('.composer-shelf-content') || nearest;
      const rect = row.getBoundingClientRect();
      const overlap = Math.min(0, parseFloat(getComputedStyle(row).marginBottom) || 0);
      const bottom = rect.bottom + overlap;
      const paint = surface.getBoundingClientRect(), panel = popup.getBoundingClientRect();
      const side = popup.dataset.side;
      return {side, row:rect.toJSON(), paint:paint.toJSON(), popup:panel.toJSON(),
        inset:side === 'top' ? paint.top - rect.top : bottom - paint.bottom,
        gap:side === 'top' ? rect.top - panel.bottom : panel.top - bottom,
        height:innerHeight, width:innerWidth};
    }""",
        trigger,
    )
    assert geometry["side"] in {"top", "bottom"}, geometry
    assert geometry["inset"] >= -TOLERANCE, geometry
    assert geometry["gap"] == pytest.approx(geometry["inset"], abs=TOLERANCE), geometry
    assert geometry["popup"]["top"] >= -TOLERANCE, geometry
    assert geometry["popup"]["bottom"] <= geometry["height"] + TOLERANCE, geometry
    assert_within_viewport(box(popup), geometry["width"])
    return geometry


def _queue_geometry(chat: Locator) -> dict:
    strip = chat.get_by_test_id("composer-queued-strip")
    rows = strip.get_by_role("listitem")
    expect(rows).to_have_count(2)
    first, second = box(rows.nth(0)), box(rows.nth(1))
    assert first["height"] == pytest.approx(second["height"], abs=TOLERANCE)
    controls = rows.nth(0).get_by_role("button")
    expect(controls).to_have_count(4)
    bounds = [box(control) for control in controls.all()]
    for left, right in pairwise(bounds):
        assert_no_overlap(left, right)
        assert_same_vertical_center(left, right)
    return {
        "row": first,
        "gap": second["y"] - first["y"] - first["height"],
        "controls": bounds,
        "slotHeight": strip.evaluate(
            "el => el.closest('.composer-shelf-presence').getBoundingClientRect().height"
        ),
        "gutter": chat.locator(".chat-composer-form").evaluate("""element =>
          element.getBoundingClientRect().bottom -
          element.querySelector('[data-composer-card]').getBoundingClientRect().bottom"""),
    }


def _seed_agent_popup(journey: WorkspaceJourney, contract: BrowserContract) -> dict:
    first, second = journey.chats
    name = AGENT_NAME
    task = "Inspect narrow resource controls and preserve readable task summaries"
    labels = {"omnigent.subagent.card_summary": task}
    second.update_session(title=name, labels=labels, parent_session_id=first.session_id)
    child = {
        "id": second.session_id,
        "title": name,
        "agent_name": name,
        "tool": None,
        "session_name": name,
        "task_summary": task,
        "busy": True,
        "current_task_status": "in_progress",
        "pending_elicitations_count": 0,
        "last_message_preview": "Reply: Kept on the second line",
        "labels": labels,
    }
    contract.json(
        f"/v1/sessions/{first.session_id}/child_sessions", lambda _request: list_payload([child])
    )
    return child


def test_shelf_navigation_focuses_the_requested_resource(
    page: Page,
    workspace_journey: WorkspaceJourney,
    browser_contract: BrowserContract,
    appearance: tuple[str, str, str],
    browser_errors: list[str],
) -> None:
    first = workspace_journey.chats[0]
    child = _seed_agent_popup(workspace_journey, browser_contract)
    shells = f"/v1/sessions/{first.session_id}/resources/shells"
    shell = {
        "id": "checks",
        "source": "codex_native",
        "resource_id": "checks",
        "command": "pnpm test",
        "status": "running",
        "can_open": True,
        "resource_url": f"{shells}/codex_native/checks",
    }
    first.update_session(background_task_count=1, background_tasks=[shell])
    browser_contract.json(shells, list_payload([shell]))
    page.goto(first.url)
    first.wait_for_stream()
    chat = _view(page, "Chat A")
    editor = chat.get_by_label("Message the agent", exact=True)
    draft = "Keep this draft through both shelf shortcuts"
    editor.fill(draft)
    for trigger, label, selector in (
        ("subagent-task-pill", child["title"], f'[data-agent-id="{child["id"]}"]'),
        ("background-task-pill", shell["command"], '[data-shell-id="codex_native:checks"]'),
    ):
        pill = chat.get_by_test_id(trigger)
        touch = appearance[0] == "phone"
        if touch:
            pill.tap()
        else:
            pill.click()
        popup = page.locator(".resource-popup[role=dialog]")
        action = popup.get_by_role("button", name=f"Show {label} in Orchestration", exact=True)
        if touch:
            action.tap()
        else:
            action.press("Enter")
        destination = _view(page, "Orchestration").locator(selector)
        expect(popup).to_have_count(0)
        expect(destination).to_be_in_viewport()
        expect(destination).to_be_focused()
        expect(destination).to_contain_text(label)
        expect(page.get_by_role("tab", name="Orchestration", exact=True)).to_have_count(1)
        page.get_by_role("tab", name="Chat A", exact=True).click()
        expect(editor).to_have_value(draft)
    assert browser_errors == []


def _agent_popup_geometry(
    page: Page, journey: WorkspaceJourney, contract: BrowserContract, output_path: str
) -> dict:
    first = journey.chats[0]
    _evidence(output_path, "fixture-progress", {"action": "seed agent popup"})
    child = _seed_agent_popup(journey, contract)
    # Phone layout hides the old pane; desktop can retain its live membership.
    before_generation = first.stream.connection_generation
    if page.viewport_size["width"] < 768 or not first.stream.connected:
        first.wait_for_stream(timeout=8)
    _evidence(
        output_path,
        "agents-stream-ready",
        {
            "connected": first.stream.connected,
            "beforeGeneration": before_generation,
            "generation": first.stream.connection_generation,
        },
    )
    _evidence(output_path, "fixture-progress", {"action": "emit connected child delta"})
    first.emit(
        {
            "event": "session.child_session.updated",
            "data": {
                "type": "session.child_session.updated",
                "conversation_id": first.session_id,
                "child_session_id": child["id"],
                "child": child,
            },
        }
    )
    name = child["title"]
    trigger = _view(page, "Chat A").get_by_test_id("subagent-task-pill")
    _evidence(output_path, "fixture-progress", {"action": "click Agents trigger"})
    trigger.click()
    popup = page.get_by_role("dialog", name="1 sub-agent: 1 active", exact=True)
    _settle_popup(popup)
    row = popup.locator("[data-resource-row]")
    expect(row).to_have_count(1)
    expect(row.get_by_text(name, exact=True)).to_be_visible()
    # Finder can leave the desktop chat too narrow for two 300px columns.
    pane = box(page.locator('.dock-pane[data-focused="true"]'))
    beside = pane["width"] >= 600
    if not beside:
        assert pane["height"] >= 560
    direction = "beside" if beside else "below"
    open_chat = row.get_by_role("link", name=f"Open chat {direction} · {name}", exact=True)
    expect(open_chat).to_be_visible()
    expect(open_chat).to_have_attribute("href", f"/c/{child['id']}")
    expect(
        row.get_by_role("button", name=f"Show {name} in Orchestration", exact=True)
    ).to_be_visible()
    detail = row.locator(".resource-title-detail")
    description = row.locator(".resource-description")
    expect(description).to_contain_text(child["last_message_preview"])
    geometry = detail.evaluate("""element => {
      const header = element.parentElement, next = header.nextElementSibling;
      const style = getComputedStyle(element);
      const rect = node => node.getBoundingClientRect().toJSON();
      const lines = [], walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
      while (walker.nextNode()) {
        if (!walker.currentNode.textContent.trim()) continue;
        const range = document.createRange(); range.selectNodeContents(walker.currentNode);
        for (const rect of range.getClientRects())
          if (rect.width && rect.height) lines.push(Math.round(rect.top));
      }
      return {header:rect(header), task:rect(element), preview:rect(next),
        lineTops:[...new Set(lines)], textOverflow:style.textOverflow,
        whiteSpace:style.whiteSpace, scrollWidth:element.scrollWidth,
        clientWidth:element.clientWidth};
    }""")
    _capture(page, output_path, "narrow-agent-popup-single-line-task")
    assert len(geometry["lineTops"]) <= 1, geometry
    assert geometry["textOverflow"] == "ellipsis" and geometry["whiteSpace"] == "nowrap"
    assert geometry["scrollWidth"] > geometry["clientWidth"] > 0, geometry
    assert geometry["preview"]["top"] >= geometry["header"]["bottom"] - TOLERANCE, geometry
    assert geometry["preview"]["height"] <= 17, geometry
    expect(row.get_by_role("status", name="Running", exact=True)).to_be_visible()
    expect(row.locator(".resource-status-text")).to_be_hidden()
    bounds = box(row)
    controls = row.locator(".resource-actions :is(a, button)")
    expect(controls).to_have_count(2)
    control_boxes = [box(control) for control in controls.all()]
    for left, right in pairwise(control_boxes):
        assert_no_overlap(left, right)
    for control in control_boxes:
        assert_no_overlap(geometry["header"], control)
        assert control["x"] + control["width"] <= bounds["x"] + bounds["width"] + TOLERANCE
    open_chat.click()
    expect(popup).to_be_hidden()
    expect(_view(page, name).get_by_label("Message the agent")).to_be_visible()
    original, opened = box(_view(page, "Chat A")), box(_view(page, name))
    if beside:
        assert opened["x"] >= original["x"] + original["width"] - TOLERANCE
    else:
        assert opened["y"] >= original["y"] + original["height"] - TOLERANCE
    page.get_by_role("tab", name="Chat A", exact=True).click()
    return geometry


def test_queue_plan_popup_and_synthetic_safe_top_follow_density(
    page: Page,
    workspace_journey: WorkspaceJourney,
    browser_contract: BrowserContract,
    appearance: tuple[str, str, str],
    output_path: str,
    browser_errors: list[str],
) -> None:
    first = workspace_journey.chats[0]
    todos = [
        {
            "content": "Active integration task",
            "status": "in_progress",
            "activeForm": "Inspecting",
        },
        {"content": "Pending integration task", "status": "pending", "activeForm": ""},
    ]
    first.update_session(todos=todos)
    # Conversation-list titles outrank child summaries in the canonical presentation cache.
    workspace_journey.chats[1].update_session(title=AGENT_NAME)
    page.goto(first.url)
    first.wait_for_stream()
    chat = _view(page, "Chat A")
    composer = chat.get_by_label("Message the agent", exact=True)
    first.emit_busy("iteration6-queue")
    expect(chat.get_by_role("button", name="Interrupt", exact=True)).to_be_visible()
    for message in ("Iteration 6 queue one", "Iteration 6 queue two"):
        composer.fill(message)
        chat.get_by_role("button", name="Send", exact=True).click()
    composer.fill("Draft retained through plan and resize")
    measurements = {}
    for density in ("comfortable", "compact"):
        page.locator("html").evaluate(
            "(element, value) => element.dataset.listDensity = value", density
        )
        geometry = _queue_geometry(chat)
        measurements[density] = geometry
        expected_action = 44 if appearance[0] == "phone" and density == "comfortable" else 24
        assert geometry["row"]["height"] == pytest.approx(expected_action, abs=TOLERANCE)
        assert geometry["gap"] == pytest.approx(
            4 if density == "comfortable" else 2, abs=TOLERANCE
        )
        for control in geometry["controls"]:
            assert control["height"] == pytest.approx(expected_action, abs=TOLERANCE)
            assert control["width"] == pytest.approx(expected_action, abs=TOLERANCE)
        inset = 4 if density == "comfortable" else 2
        assert geometry["slotHeight"] == pytest.approx(
            expected_action * 2 + geometry["gap"] + 2 * (inset + 1), abs=TOLERANCE
        )
        if appearance[0] == "phone":
            assert geometry["gutter"] == pytest.approx(inset * 2, abs=TOLERANCE)
        _capture(page, output_path, f"queue-{density}")
    page.locator("html").evaluate(
        "(element, value) => element.dataset.listDensity = value", appearance[2]
    )

    shelf = chat.get_by_test_id("composer-attention-shelf")
    plan_trigger = shelf.get_by_role("button", name="Plan: 0 of 2 completed", exact=True)
    trigger_handle = plan_trigger.element_handle()
    assert trigger_handle
    plan_trigger.click()
    plan = page.get_by_role("dialog", name="Plan", exact=True)
    active = plan.get_by_role("listitem").filter(has_text="Active integration task")
    pending = plan.get_by_role("listitem").filter(has_text="Pending integration task")
    active_marker = active.locator('[data-slot="checkbox-visual"]')
    pending_marker = pending.locator('[data-slot="checkbox-visual"]')
    expect(active).to_contain_text("In progress")
    expect(active_marker).to_have_attribute("data-state", "unchecked")
    expect(pending_marker).to_have_attribute("data-state", "unchecked")
    expect(active_marker).to_have_attribute("aria-hidden", "true")
    expect(active_marker.locator("svg, input")).to_have_count(0)
    for property_name in ("width", "height", "border-radius", "background-color"):
        assert active_marker.evaluate(
            "(el, name) => getComputedStyle(el).getPropertyValue(name)", property_name
        ) == pending_marker.evaluate(
            "(el, name) => getComputedStyle(el).getPropertyValue(name)", property_name
        )
    assert active_marker.evaluate(
        "el => getComputedStyle(el).borderColor"
    ) != pending_marker.evaluate("el => getComputedStyle(el).borderColor")
    measurements["planPopup"] = _popup_gap(plan, trigger_handle)
    _capture(page, output_path, "active-plan-unchecked-box")
    page.set_viewport_size({"width": page.viewport_size["width"], "height": 420})
    measurements["resizedShelfPopup"] = _popup_gap(plan, trigger_handle)
    page.set_viewport_size(
        {"width": page.viewport_size["width"], "height": 844 if appearance[0] == "phone" else 1000}
    )
    page.keyboard.press("Escape")

    completed = [{**todo, "status": "completed"} for todo in todos]
    first.update_session(todos=completed)
    first.emit(
        {
            "event": "session.todos",
            "data": {
                "type": "session.todos",
                "conversation_id": first.session_id,
                "todos": completed,
            },
        }
    )
    expect(shelf).to_be_hidden()
    actions = chat.get_by_test_id("header-conversation-actions")
    actions.click()
    page.get_by_role("menuitem", name="Open plan", exact=True).click()
    expect(plan).to_contain_text("Active integration task")
    expect(plan.locator('[data-slot="checkbox-visual"][data-state="checked"]')).to_have_count(2)
    _capture(page, output_path, "settled-plan-manually-opened")
    page.keyboard.press("Escape")

    app = page.get_by_role("banner", name="Application")
    open_button = app.get_by_role("button", name="Open view", exact=True)
    open_handle = open_button.element_handle()
    assert open_handle
    if appearance[0] == "phone":
        open_bounds = box(open_button)
        assert open_bounds["width"] == pytest.approx(28, abs=TOLERANCE)
        assert open_bounds["height"] == pytest.approx(28, abs=TOLERANCE)
        hit = open_button.evaluate("""element => {
          const rect = element.getBoundingClientRect();
          const style = getComputedStyle(element, '::after');
          return {x:rect.left + parseFloat(style.left), y:rect.top + parseFloat(style.top),
            width:rect.width - parseFloat(style.left) - parseFloat(style.right),
            height:rect.height - parseFloat(style.top) - parseFloat(style.bottom)};
        }""")
        assert hit["width"] > open_bounds["width"]
        assert_no_overlap(hit, box(app.locator("[data-workbench-search]")))
        assert_no_overlap(hit, box(app.locator("[data-notification-bell]")))
        assert hit["y"] >= box(app)["y"]
        assert hit["y"] + hit["height"] <= box(app)["y"] + box(app)["height"]
        measurements["mobileOpen"] = {"face": open_bounds, "hit": hit}
        page.touchscreen.tap(open_bounds["x"] - 1, open_bounds["y"] + open_bounds["height"] / 2)
    else:
        open_button.click()
    menu = page.locator('[data-slot="dropdown-menu-content"][data-state="open"]')
    measurements["headerPopup"] = _popup_gap(menu, open_handle)
    page.set_viewport_size({"width": page.viewport_size["width"], "height": 560})
    measurements["resizedHeaderPopup"] = _popup_gap(menu, open_handle)
    _capture(page, output_path, "header-popup-resize-collision")
    _evidence(output_path, "fixture-progress", {"action": "select Explorer in resized Open menu"})
    menu.get_by_role("menuitem", name="Finder", exact=True).click()
    _evidence(output_path, "fixture-progress", {"action": "return to Chat A tab"})
    page.get_by_role("tab", name="Chat A", exact=True).click()
    page.set_viewport_size(
        {
            "width": 390 if appearance[0] == "phone" else 1440,
            "height": 844 if appearance[0] == "phone" else 1000,
        }
    )
    expect(composer).to_have_value("Draft retained through plan and resize")

    if appearance[0] == "phone":
        # Emulate the wrapper-owned inset in CSS, without claiming a native-shell run.
        page.locator(".unified-workbench").evaluate("""element => {
          element.dataset.iosNative = 'true';
          element.style.setProperty('--omnigent-safe-top', '24px');
        }""")
        assert box(app)["y"] == pytest.approx(24, abs=TOLERANCE)
        assert box(app)["height"] == pytest.approx(36, abs=TOLERANCE)
        pixels = Image.open(io.BytesIO(page.screenshot(animations="disabled"))).convert("RGB")
        inset_pixel, appbar_pixel = pixels.getpixel((2, 12)), pixels.getpixel((2, 30))
        assert inset_pixel == appbar_pixel, (inset_pixel, appbar_pixel)
        content_pixel = page.locator(".unified-workbench").evaluate("""element => {
          const canvas = document.createElement('canvas'); canvas.width = canvas.height = 1;
          const context = canvas.getContext('2d');
          context.fillStyle = getComputedStyle(element).backgroundColor;
          context.fillRect(0, 0, 1, 1);
          return [...context.getImageData(0, 0, 1, 1).data].slice(0, 3);
        }""")
        assert inset_pixel != tuple(content_pixel), (inset_pixel, content_pixel)
        measurements["syntheticSafeTop"] = {
            "inset": 24,
            "insetPixel": inset_pixel,
            "appbarPixel": appbar_pixel,
        }
        _capture(page, output_path, "synthetic-native-safe-top-paint")
    measurements["agents"] = _agent_popup_geometry(
        page, workspace_journey, browser_contract, output_path
    )
    expect(composer).to_have_value("Draft retained through plan and resize")
    _evidence(output_path, "density-plan-popup-geometry", measurements)
    assert browser_errors == []


def _gallery_state(stage: Locator) -> dict:
    return stage.evaluate("""element => {
      const image = element.querySelector('img');
      const matrix = new DOMMatrixReadOnly(getComputedStyle(image).transform);
      const dialog = element.closest('[role=dialog]');
      const rect = label =>
        dialog.querySelector('[aria-label="'+label+'"]').getBoundingClientRect();
      const top = Math.max(...['Zoom in','Close','Download image'].map(label=>rect(label).bottom));
      const bottom = dialog.querySelector('[aria-label="Chat images"]').parentElement
          .getBoundingClientRect().top;
      const left = rect('Previous image').right, right = rect('Next image').left;
      const frame = element.getBoundingClientRect(), paint = image.getBoundingClientRect();
      const cx = frame.x + frame.width/2, cy = frame.y + frame.height/2;
      return {zoom:matrix.a, x:matrix.e, y:matrix.f,
        minX:Math.min(0,right-8-cx-paint.width/2), maxX:Math.max(0,left+8-cx+paint.width/2),
        minY:Math.min(0,bottom-8-cy-paint.height/2), maxY:Math.max(0,top+8-cy+paint.height/2),
        leftGap:paint.left-left, rightGap:right-paint.right,
        topGap:paint.top-top, bottomGap:bottom-paint.bottom};
    }""")


def _assert_gallery_bounds(stage: Locator) -> dict:
    state = _gallery_state(stage)
    for axis in ("x", "y"):
        assert (
            state["min" + axis.upper()] - TOLERANCE
            <= state[axis]
            <= state["max" + axis.upper()] + TOLERANCE
        ), state
    return state


def _wait_for_gallery_pan(page: Page, stage: Locator, y: float) -> dict:
    # CDP acknowledges pointer dispatch before React commits the image transform.
    page.wait_for_function(
        """({stage, y, tolerance}) => {
            const image = stage.querySelector('img');
            const matrix = new DOMMatrixReadOnly(getComputedStyle(image).transform);
            return Math.abs(matrix.f - y) <= tolerance;
        }""",
        arg={"stage": stage.element_handle(), "y": y, "tolerance": TOLERANCE},
        timeout=2000,
    )
    return _assert_gallery_bounds(stage)


def test_gallery_native_pinch_pan_and_fit_navigation(
    page: Page,
    workspace_journey: WorkspaceJourney,
    browser_contract: BrowserContract,
    appearance: tuple[str, str, str],
    output_path: str,
    browser_errors: list[str],
) -> None:
    first = workspace_journey.chats[0]
    attachment = message_item(
        "iteration6-images", "user", "Two captured gallery images", response_id="iteration6-images"
    )
    originals = {}
    viewport = page.viewport_size
    assert viewport
    fitted_size = (round(viewport["width"] / 1.5), viewport["height"])
    for name, (width, height) in (("portrait", fitted_size), ("tiny", (1, 1))):
        buffer = io.BytesIO()
        Image.new("RGB", (width, height), (104, 81, 139)).save(buffer, format="PNG")
        png = buffer.getvalue()
        originals[name] = png
        resource = f"/v1/sessions/{first.session_id}/resources/files/{name}"
        browser_contract.json(
            resource,
            {"name": f"{name}.png", "metadata": {"bytes": len(png), "content_type": "image/png"}},
        )
        browser_contract.route(
            browser_contract._matcher(resource + "/content"),
            lambda route, _request, content=png: route.fulfill(
                body=content, content_type="image/png"
            ),
        )
        attachment["content"].append(
            {"type": "input_image", "file_id": name, "filename": f"{name}.png"}
        )
    first.set_items([attachment])
    page.goto(first.url)
    chat = _view(page, "Chat A")
    transcript = chat.locator('[role="log"] > div').first.element_handle()
    assert transcript
    scroll_before = transcript.evaluate("element => element.scrollTop")
    chat.get_by_role("button", name="Zoom image: portrait.png", exact=True).click()
    gallery = page.get_by_role("dialog")
    stage = gallery.get_by_test_id("lightbox-stage")
    expect(stage.get_by_role("img", name="portrait.png", exact=True)).to_have_js_property(
        "naturalHeight", fitted_size[1]
    )
    expect(gallery.get_by_text("1 / 2", exact=True)).to_be_visible()
    initial_stage = box(stage)
    controls = gallery.get_by_role("button", name="Close", exact=True)
    reset = gallery.get_by_role("button", name="Reset zoom", exact=True)
    measurements: dict[str, Any] = {"fit": _assert_gallery_bounds(stage)}
    cx, cy = viewport["width"] // 2, viewport["height"] // 2
    cdp_pan = page.context.new_cdp_session(page) if appearance[0] == "phone" else None
    try:

        def drag(dx: int, dy: int) -> None:
            if cdp_pan:
                for kind, points in (
                    ("touchStart", [{"x": cx, "y": cy}]),
                    ("touchMove", [{"x": cx + dx, "y": cy + dy}]),
                    ("touchEnd", []),
                ):
                    cdp_pan.send("Input.dispatchTouchEvent", {"type": kind, "touchPoints": points})
            else:
                page.mouse.move(cx, cy)
                page.mouse.down()
                page.mouse.move(cx + dx, cy + dy, steps=4)
                page.mouse.up()
            page.evaluate("() => new Promise(requestAnimationFrame)")

        for zoom in (100, 150):
            if zoom == 150:
                gallery.get_by_role("button", name="Zoom in").click()
            for direction, edges in ((1, ("leftGap", "topGap")), (-1, ("rightGap", "bottomGap"))):
                dx = direction * (cx - 10) if zoom == 150 else 0
                for _ in range(2):
                    drag(dx, direction * (cy - 10))
                state = _assert_gallery_bounds(stage)
                for edge in edges if zoom == 150 else edges[1:]:
                    assert state[edge] == pytest.approx(8, abs=TOLERANCE), state
                measurements[f"{zoom}-{edges[1]}"] = state
    finally:
        if cdp_pan:
            cdp_pan.detach()
    reset.click()

    if appearance[0] == "phone":
        page.evaluate("""() => {
          window.__iteration6Touches = [];
          const types = ['pointerdown', 'pointermove', 'pointerup',
            'pointercancel', 'lostpointercapture'];
          for (const type of types)
            document.addEventListener(type, event => {
              if (event.target instanceof Element &&
                event.target.closest('[data-testid="lightbox-stage"]'))
                window.__iteration6Touches.push({type, id:event.pointerId,
                  primary:event.isPrimary, pointerType:event.pointerType,
                  x:event.clientX, y:event.clientY});
            }, true);
        }""")
        cdp = page.context.new_cdp_session(page)
        cdp.send("Emulation.setTouchEmulationEnabled", {"enabled": True, "maxTouchPoints": 2})
        cx = round(initial_stage["x"] + initial_stage["width"] / 2)
        cy = round(initial_stage["y"] + initial_stage["height"] / 2)

        def touch(kind: str, *points: tuple[int, int, int]) -> None:
            cdp.send(
                "Input.dispatchTouchEvent",
                {
                    "type": kind,
                    "touchPoints": [
                        {"id": identity, "x": x, "y": y, "radiusX": 2, "radiusY": 2, "force": 1}
                        for identity, x, y in points
                    ],
                },
            )
            page.evaluate("() => new Promise(requestAnimationFrame)")

        def swipe(dx: int, dy: int = 0) -> None:
            touch("touchStart", (1, cx, cy))
            touch("touchMove", (1, cx + dx // 2, cy + dy // 2))
            touch("touchMove", (1, cx + dx, cy + dy))
            touch("touchEnd")

        try:
            touch("touchStart", (1, cx - 40, cy))
            touch("touchStart", (1, cx - 40, cy), (2, cx + 40, cy))
            touch("touchMove", (1, cx - 80, cy), (2, cx + 80, cy))
            expect(reset).to_have_text("200%")
            page.wait_for_function(
                """image => Math.abs(
                    new DOMMatrixReadOnly(getComputedStyle(image).transform).a - 2
                ) <= 0.01""",
                arg=stage.locator("img").element_handle(),
                timeout=2000,
            )
            pinched = _assert_gallery_bounds(stage)
            assert pinched["zoom"] == pytest.approx(2, abs=0.01)
            touch("touchEnd")
            # Survivor continuity stays in component pointer-up tests; use a fresh native drag.
            touch("touchStart", (1, cx, cy))
            touch("touchMove", (1, cx, cy + 40))
            continued = _wait_for_gallery_pan(page, stage, pinched["y"] + 40)
            _evidence(
                output_path,
                "gallery-native-fresh-pan",
                {
                    "pinched": pinched,
                    "continued": continued,
                    "nativePartialLiftProof": False,
                    "events": page.evaluate("window.__iteration6Touches"),
                },
            )
            assert continued["y"] - pinched["y"] == pytest.approx(40, abs=TOLERANCE)
            touch("touchEnd")
            # Reach a real pan bound using a captured contact, then reverse immediately.
            touch("touchStart", (1, cx, cy - 220))
            touch("touchMove", (1, cx, cy + 320))
            at_edge = _wait_for_gallery_pan(page, stage, pinched["maxY"])
            assert at_edge["y"] == pytest.approx(at_edge["maxY"], abs=TOLERANCE)
            touch("touchMove", (1, cx, cy + 310))
            reversed_pan = _wait_for_gallery_pan(page, stage, at_edge["y"] - 10)
            assert reversed_pan["y"] == pytest.approx(at_edge["y"] - 10, abs=TOLERANCE)
            touch("touchEnd")
            expect(gallery.get_by_text("1 / 2", exact=True)).to_be_visible()
            swipe(-120)
            expect(gallery.get_by_text("1 / 2", exact=True)).to_be_visible()
            expect(controls).to_be_visible()
            measurements["pinch"] = pinched
            measurements["freshSingleTouchPan"] = continued
            measurements["nativePartialLiftProof"] = False
            measurements["reversedPan"] = reversed_pan
            _capture(page, output_path, "gallery-native-pinch-and-pan")

            reset.click()
            touch("touchStart", (1, cx - 40, cy))
            touch("touchStart", (1, cx - 40, cy), (2, cx + 40, cy))
            touch("touchCancel")
            expect(controls).to_be_visible()
            touch("touchStart", (1, cx, cy))
            touch("touchEnd")
            expect(controls).to_have_count(0)
            gallery.press("Tab")
            expect(controls).to_be_visible()

            for dx, counter in ((-120, "2 / 2"), (-120, "2 / 2"), (120, "1 / 2")):
                swipe(dx)
                expect(gallery.get_by_text(counter, exact=True)).to_be_visible()
                expect(reset).to_have_text("100%")
                expect(controls).to_be_visible()
                assert box(stage) == pytest.approx(initial_stage, abs=TOLERANCE)
                roll = gallery.get_by_role("group", name="Chat images", exact=True)
                selected = roll.locator('[aria-current="true"]')
                expect(selected).to_be_visible()
                page.wait_for_function(
                    """element => {
                  const selected = element.querySelector('[aria-current="true"]')
                    .getBoundingClientRect();
                  const frame = element.getBoundingClientRect();
                  const delta = selected.x + selected.width / 2 - frame.x - frame.width / 2;
                  return Math.abs(delta) <= 1;
                }""",
                    arg=roll.element_handle(),
                )

            touch("touchStart", (1, cx, cy))
            page.set_viewport_size({"width": 390, "height": 740})
            touch("touchEnd")
            expect(gallery.get_by_text("1 / 2", exact=True)).to_be_visible()
            measurements["resized"] = _assert_gallery_bounds(stage)
            page.set_viewport_size({"width": 390, "height": 844})
            events = page.evaluate("window.__iteration6Touches")
            assert any(
                event["pointerType"] == "touch" and not event["primary"] for event in events
            )
            assert any(event["type"] == "pointerup" and event["primary"] for event in events)
            assert any(event["type"] == "pointercancel" for event in events)
            measurements["nativePointerEvents"] = events
            _capture(page, output_path, "gallery-fit-swipe-endpoints")
            assert transcript.evaluate("element => element.scrollTop") == scroll_before
            with page.expect_download() as download:
                gallery.get_by_role("button", name="Download image", exact=True).click()
            assert Path(download.value.path()).read_bytes() == originals["portrait"]
            swipe(-120)
            expect(gallery.get_by_text("2 / 2", exact=True)).to_be_visible()
            swipe(0, 120)
            expect(gallery).to_be_hidden()
        finally:
            _evidence(
                output_path,
                "gallery-native-pointer-events",
                page.evaluate("window.__iteration6Touches"),
            )
            cdp.detach()
    else:
        stage.hover()
        page.mouse.wheel(0, -240)
        expect(reset).not_to_have_text("100%")
        measurements["desktopWheel"] = _assert_gallery_bounds(stage)
        reset.click()
        gallery.get_by_role("button", name="Next image", exact=True).click()
        expect(gallery.get_by_text("2 / 2", exact=True)).to_be_visible()
        expect(reset).to_have_text("100%")
        expect(gallery.get_by_role("button", name="Next image", exact=True)).to_be_disabled()
        _capture(page, output_path, "gallery-desktop-next-image")
        controls.click()
        expect(gallery).to_be_hidden()
    _evidence(output_path, "gallery-gesture-state", measurements)
    assert browser_errors == []
