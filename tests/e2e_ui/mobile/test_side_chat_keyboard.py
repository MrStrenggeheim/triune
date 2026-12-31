# Modified for Triune.
"""Verify the iOS side-chat tab keeps its composer above the soft keyboard.

A bridge stub stands in for the iOS shell and its keyboard viewport API.
"""

from __future__ import annotations

import httpx
from playwright.sync_api import Browser, Page, expect

from tests.e2e_ui.conftest import configure_mock_llm, seed_committed_turn

_VIEWPORT = {"width": 390, "height": 844}

# Representative iPhone portrait soft-keyboard height in CSS px.
_KEYBOARD_HEIGHT = 336

_ASSISTANT = '[data-testid="message-bubble"][data-role="assistant"]'

# Minimal stand-in for the iOS WKWebView bridge, including its keyboard
# viewport API. ``__setKeyboardHeight`` plays UIKit's keyboard-frame updates.
_IOS_SHELL_INIT_SCRIPT = """
(() => {
  const listeners = new Set();
  let keyboardHeight = 0;
  window.triuneNative = {
    kind: "ios",
    setBadgeCount: function () {},
    notify: function () { return Promise.resolve(false); },
    onNotificationActivated: function () { return function () {}; },
    onOpenPath: function () { return function () {}; },
    onSidebarDrag: function () { return function () {}; },
    setServerSwitcherHidden: function () {},
    setViewMode: function () {},
    onViewModeChanged: function () { return function () {}; },
    setDocumentScrollEnabled: function () {},
    getKeyboardViewport: function () {
      return { width: window.innerWidth, height: window.innerHeight - keyboardHeight };
    },
    onKeyboardViewportChanged: function (callback) {
      listeners.add(callback);
      return function () { listeners.delete(callback); };
    },
  };
  window.__setKeyboardHeight = (height) => {
    keyboardHeight = height;
    for (const callback of [...listeners]) callback();
  };
})();
"""


def _set_keyboard_height(page: Page, height: int) -> None:
    """Wait for the shell to apply the keyboard viewport callback."""
    page.evaluate("height => window.__setKeyboardHeight(height)", height)
    expect(page.locator(".app-shell")).to_have_css("height", f"{_VIEWPORT['height'] - height}px")


def test_side_chat_input_stays_above_ios_keyboard(
    browser: Browser,
    seeded_session: tuple[str, str],
    mock_llm_server_url: str,
) -> None:
    """With the keyboard up, the focused side-chat input and Send stay visible above it."""
    base_url, session_id = seeded_session
    parent_reply = "The change is ready for review."
    seed_committed_turn(session_id, prompt="Prepare a review.", reply=parent_reply)
    question = f"kb-side-{session_id}: what changed?"
    reply = "The side chat answered above the keyboard."
    configure_mock_llm(mock_llm_server_url, [{"text": reply}], match=f"kb-side-{session_id}")

    child_id = None
    context = browser.new_context(viewport=_VIEWPORT, has_touch=True, is_mobile=True)
    try:
        page = context.new_page()
        page.add_init_script(_IOS_SHELL_INIT_SCRIPT)
        page.goto(f"{base_url}/c/{session_id}")
        composer = page.get_by_role("textbox", name="Message the agent", exact=True)
        expect(composer).to_be_visible(timeout=60_000)
        expect(page.locator(".app-shell")).to_have_attribute("data-ios-native", "true")

        # A durable subchat needs a loaded parent history boundary.
        expect(page.locator(_ASSISTANT).get_by_text(parent_reply, exact=True)).to_be_visible()
        composer.fill(f"/side {question}")
        with page.expect_response(f"**/v1/sessions/{session_id}/fork") as fork:
            page.get_by_role("button", name="Send", exact=True).tap()
        assert fork.value.ok, fork.value.text()
        child_id = fork.value.json()["id"]
        panel = page.get_by_role("tabpanel").filter(has_text=question)
        expect(panel.locator(_ASSISTANT).filter(has_text=reply)).to_be_visible(timeout=30_000)
        expect(panel).to_have_attribute("data-dock-view", f"conversation:{child_id}")

        side_input = panel.get_by_role("textbox", name="Message the agent", exact=True)
        side_input.tap()
        expect(side_input).to_be_focused()
        _set_keyboard_height(page, _KEYBOARD_HEIGHT)
        expect(side_input).to_be_focused()
        keyboard_top = _VIEWPORT["height"] - _KEYBOARD_HEIGHT

        side_input.press_sequentially("typed")
        expect(side_input).to_have_value("typed")
        send = panel.get_by_role("button", name="Send", exact=True)
        expect(send).to_be_enabled()
        input_box = side_input.bounding_box()
        send_box = send.bounding_box()
        # The active phone chat renders its ancestry in the shared application bar.
        header = page.get_by_role("banner", name="Application").get_by_role(
            "navigation", name="Conversation ancestry"
        )
        expect(header).to_be_in_viewport()
        header_box = header.bounding_box()
        assert input_box is not None and send_box is not None and header_box is not None
        print(f"[side-chat-kb] keyboard top {keyboard_top}; input {input_box}; send {send_box}")
        assert input_box["y"] + input_box["height"] <= keyboard_top, (
            f"side-chat input extends under the keyboard (top {keyboard_top}): {input_box}"
        )
        assert send_box["y"] + send_box["height"] <= keyboard_top, (
            f"side-chat Send extends under the keyboard (top {keyboard_top}): {send_box}"
        )
        assert header_box["y"] >= 0, f"subchat header moved off-screen: {header_box}"

        # Dismissing the keyboard returns the composer to the bottom edge.
        _set_keyboard_height(page, 0)
        expect(side_input).to_have_value("typed")
        lowered = side_input.bounding_box()
        assert lowered is not None
        assert lowered["y"] > input_box["y"] + _KEYBOARD_HEIGHT / 2, (
            f"composer did not return to the bottom after the keyboard closed: {lowered}"
        )
    finally:
        context.close()
        if child_id is not None:
            httpx.delete(f"{base_url}/v1/sessions/{child_id}", timeout=10.0).raise_for_status()
