# Modified for Triune.
"""Mobile Workbench journeys with an isolated server, host and mock model."""

from __future__ import annotations

import re
from collections.abc import Iterator
from pathlib import Path

import httpx
import pytest
from playwright.sync_api import Locator, Page, ViewportSize, expect

from tests.e2e_ui.conftest import configure_mock_llm
from tests.e2e_ui.files.test_explorer_file_operations import _entry
from tests.e2e_ui.files.test_workbench_ownership import Ownership
from tests.e2e_ui.files.test_workbench_ownership import ownership as ownership

pytestmark = [
    pytest.mark.workspace_panel_product_default,
    pytest.mark.browser_context_args(has_touch=True),
]
_MOBILE_VIEWPORT: ViewportSize = {"width": 390, "height": 844}


def _open_view(page: Page, name: str) -> None:
    page.get_by_role("banner", name="Application").get_by_role(
        "button", name="Open view", exact=True
    ).tap()
    page.get_by_role("menuitem", name=name, exact=True).tap()


def _panel(page: Page, title: str) -> Locator:
    return page.get_by_role("tabpanel", name=title, exact=True)


def test_mobile_chat_uses_docked_workspace(page: Page, seeded_session: tuple[str, str]) -> None:
    """The chat occupies one pane with application and conversation actions."""
    base_url, session_id = seeded_session
    page.set_viewport_size(_MOBILE_VIEWPORT)
    page.goto(f"{base_url}/c/{session_id}")
    expect(page.get_by_label("Message the agent", exact=True)).to_be_in_viewport()
    expect(page.locator(".dock-pane:visible")).to_have_count(1)
    expect(page.get_by_role("tablist", name="Views in main")).to_be_visible()
    expect(page.get_by_role("button", name="Conversation actions", exact=True)).to_be_visible()
    expect(page.get_by_role("button", name="Open view", exact=True)).to_be_in_viewport()
    expect(page.get_by_role("button", name="Open workspace", exact=True)).to_have_count(0)
    expect(page.locator('aside[aria-label="Workspace"]')).not_to_be_visible()
    expect(page.get_by_role("button", name="Open session menu")).to_have_count(0)
    expect(
        page.locator(
            'button[aria-label="Collapse right panel"], button[aria-label="Expand right panel"]'
        )
    ).not_to_be_visible()


@pytest.fixture
def mobile_session_with_child_agent(
    seeded_session: tuple[str, str],
) -> Iterator[tuple[str, str]]:
    """Seed a real child for the current chat's Orchestration view."""
    base_url, session_id = seeded_session
    parent = httpx.get(
        f"{base_url}/v1/sessions/{session_id}",
        timeout=10.0,
    )
    parent.raise_for_status()
    agent_id = parent.json()["agent_id"]

    child = httpx.post(
        f"{base_url}/v1/sessions",
        json={
            "agent_id": agent_id,
            "parent_session_id": session_id,
            "sub_agent_name": "researcher",
            "title": "researcher:auth",
        },
        timeout=30.0,
    )
    child.raise_for_status()
    # JSON POST /v1/sessions returns a SessionResponse (id), unlike the
    # multipart bundled create used by seeded_session (session_id).
    child_id = child.json()["id"]
    try:
        yield (base_url, session_id)
    finally:
        httpx.delete(
            f"{base_url}/v1/sessions/{child_id}",
            timeout=10.0,
        )


@pytest.mark.parametrize(
    "width,dark", [(320, False), (390, True), (700, False)], ids=["small", "phone-dark", "tablet"]
)
def test_mobile_workspace_keeps_chat_actions_separate(
    page: Page, ownership: Ownership, output_path: str, width: int, dark: bool
) -> None:
    """Keep the selected view and its state through sidebar and tab navigation."""
    page.set_viewport_size({"width": width, "height": 844})
    if dark:
        page.emulate_media(color_scheme="dark")
    page.goto(f"{ownership.base}/c/{ownership.chats[0]}")
    chat = _panel(page, "ownership-a")
    actions = chat.get_by_role("button", name="Conversation actions", exact=True)
    bar = page.get_by_role("banner", name="Application")
    opener = bar.get_by_role("button", name="Open view", exact=True)
    bell = bar.get_by_role("button", name="Notifications", exact=True)
    expect(actions).to_be_in_viewport()
    expect(opener).to_be_in_viewport()
    expect(bell).to_be_in_viewport()
    actions.tap()
    expect(page.get_by_role("menuitem", name="Rename", exact=True)).to_be_visible()
    expect(
        page.get_by_role(
            "menuitem", name=re.compile("^(Finder|Changes|Orchestration|Terminal|Pull Requests)$")
        )
    ).to_have_count(0)
    page.keyboard.press("Escape")
    output = Path(output_path)
    output.mkdir(parents=True, exist_ok=True)
    page.screenshot(path=str(output / f"mobile-header-{width}.png"), animations="disabled")
    _open_view(page, "Finder")
    finder = _panel(page, "Finder")
    expect(finder).to_be_visible()
    tab = page.get_by_role("tab", name="Finder", exact=True)
    expect(tab).to_have_attribute("aria-selected", "true")
    expect(page.get_by_role("tab", name="Shells", exact=True)).to_have_count(0)
    navigation = bar.get_by_role("button", name="Open navigation", exact=True)
    navigation.tap()
    conversations = page.get_by_role("complementary", name="Conversations", exact=True)
    expect(conversations).to_be_in_viewport()
    scrim = page.get_by_test_id("sidebar-scrim")
    scrim.tap(position={"x": width - 10, "y": 420})
    expect(navigation).to_be_visible()
    expect(tab).to_have_attribute("aria-selected", "true")
    finder.get_by_role("button", name="Changes", exact=True).tap()
    changed = finder.get_by_role("tree", name="Changed files")
    expect(changed).to_contain_text("same.txt")
    expect(page.get_by_role("tab", name="Search", exact=True)).to_have_count(0)
    finder.get_by_role("button", name="Search content", exact=True).tap()
    search = finder.get_by_role("searchbox", name="Search file contents")
    expect(search).to_be_visible()
    _open_view(page, "Orchestration")
    activity = _panel(page, "Orchestration")
    expect(activity.get_by_role("button", name="Choose orchestration source")).to_be_visible()
    selected = page.get_by_role("tab", name="Orchestration", exact=True)
    expect(selected).to_have_attribute("aria-selected", "true")
    expect(selected).to_be_in_viewport()
    page.screenshot(path=str(output / f"mobile-workspace-{width}.png"), animations="disabled")
    page.reload()
    expect(selected).to_have_attribute("aria-selected", "true")
    expect(activity).to_be_visible()
    _open_view(page, "Pull Requests")
    expect(page.get_by_role("tabpanel", name=re.compile("Pull requests", re.I))).to_be_visible()
    tab.tap()
    expect(tab).to_have_attribute("aria-selected", "true")
    expect(search).to_be_visible()
    assert page.evaluate("document.documentElement.scrollWidth <= innerWidth")


def test_mobile_first_terminal(page: Page, ownership: Ownership) -> None:
    """A fresh workspace can create and display its first manual terminal."""
    collection = f"/v1/workbench-workspaces/{ownership.workspaces[0]}/terminals"
    listing = ownership.client.get(collection)
    listing.raise_for_status()
    assert listing.json()["data"] == []
    page.set_viewport_size(_MOBILE_VIEWPORT)
    page.goto(f"{ownership.base}/c/{ownership.chats[0]}")
    expect(_panel(page, "ownership-a")).to_be_visible()
    with page.expect_response(
        lambda response: response.request.method == "POST" and response.url.endswith(collection)
    ) as created:
        _open_view(page, "Terminal")
    assert created.value.ok, created.value.text()
    terminal = created.value.json()
    try:
        label = terminal["name"] + " · " + terminal["session"]
        expect(_panel(page, label).locator(".xterm-screen")).to_be_visible(timeout=30_000)
        expect(page.get_by_role("tab", name=label, exact=True)).to_have_attribute(
            "aria-selected", "true"
        )
    finally:
        ownership.client.delete(collection + "/" + terminal["id"]).raise_for_status()


def test_mobile_orchestration_lists_child_agent(
    page: Page, mobile_session_with_child_agent: tuple[str, str]
) -> None:
    """Orchestration opens from the parent and includes the seeded child."""
    base_url, session_id = mobile_session_with_child_agent
    page.set_viewport_size(_MOBILE_VIEWPORT)
    page.goto(f"{base_url}/c/{session_id}")
    expect(page.get_by_label("Message the agent", exact=True)).to_be_visible()
    _open_view(page, "Orchestration")
    expect(_panel(page, "Orchestration")).to_contain_text("researcher")


def test_mobile_finder_opens_seeded_file(page: Page, ownership: Ownership) -> None:
    """A seeded workspace file stays reachable when switching tools."""
    name = "mobile_workflow.txt"
    content = "File body opened from mobile Finder."
    (ownership.roots[0] / name).write_text(content)
    page.set_viewport_size(_MOBILE_VIEWPORT)
    page.goto(f"{ownership.base}/c/{ownership.chats[0]}")
    expect(_panel(page, "ownership-a")).to_be_visible()
    _open_view(page, "Finder")
    entry = _entry(_panel(page, "Finder"), name)
    expect(entry).to_be_visible(timeout=30_000)
    entry.tap()
    viewer = page.get_by_test_id("file-viewer").filter(visible=True)
    expect(page.get_by_role("tab", name=name, exact=True)).to_have_attribute(
        "aria-selected", "true"
    )
    expect(viewer).to_contain_text(content, timeout=20_000)
    _open_view(page, "Orchestration")
    expect(_panel(page, "Orchestration")).to_be_in_viewport()
    page.get_by_role("tab", name="Finder", exact=True).tap()
    expect(entry).to_be_visible()


# The agent turn is dispatched to the in-process harness, which
# occasionally produces no assistant output on the first turn (the
# runner goes idle after dispatch — a nondeterministic harness
# scheduling stall, not a real-LLM artifact since this drives the mock
# LLM). Rerun on failure rather than widen the already-generous 60s
# wait, which a stalled turn would never satisfy.
@pytest.mark.flaky(reruns=2, reruns_delay=5)
def test_mobile_chat_send_and_response(
    page: Page,
    seeded_session: tuple[str, str],
    mock_llm_server_url: str,
) -> None:
    """The composer streams an assistant reply at a phone viewport.

    Mirrors ``test_smoke`` but at 390px wide, confirming the composer
    and message list stay usable on a phone (no rail stealing layout).
    """
    base_url, session_id = seeded_session
    prompt = "Say 'mobile-pong-e2e' in one word."
    configure_mock_llm(
        mock_llm_server_url,
        [{"text": "mobile-pong-e2e"}],
        key="mobile-chat-send-and-response",
        match=prompt,
    )
    page.set_viewport_size(_MOBILE_VIEWPORT)
    page.goto(f"{base_url}/c/{session_id}")

    composer = page.get_by_label("Message the agent", exact=True)
    expect(composer).to_be_visible()
    composer.fill(prompt)
    page.get_by_role("button", name="Send", exact=True).tap()

    assistant = page.locator('[data-testid="message-bubble"][data-role="assistant"]').first
    expect(assistant).to_be_visible(timeout=60_000)
    expect(assistant).to_contain_text("mobile-pong-e2e", timeout=60_000)
