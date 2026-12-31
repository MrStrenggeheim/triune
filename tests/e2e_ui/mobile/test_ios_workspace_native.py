# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
# Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
"""Exercise the iOS workspace protocol against the built SPA, local runner and mock model."""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

import httpx
import pytest
from playwright.sync_api import Page, expect

from tests.e2e_ui.chat.test_always_steer import _record_message_posts
from tests.e2e_ui.conftest import configure_mock_llm, seed_committed_turn

pytestmark = pytest.mark.browser_context_args(
    viewport={"width": 390, "height": 844}, is_mobile=True, has_touch=True
)

# Only replace the document-start WK transport. Delay each acknowledgement so the
# test can operate the original controls while an offer is still outstanding.
_SHELL = """
mode => {
  if (window !== top) return;
  let listener, serial = 0;
  const keyboardCallbacks = new Set();
  let keyboardViewport = null;
  window.__triuneNativeEmitKeyboardViewport = (width, height) => {
    keyboardViewport = {width, height};
    for (const callback of keyboardCallbacks) callback();
  };
  const ios = window.ios = {
    messages: [], offers: {}, suspended: false,
    send(packet) {
      return listener(JSON.parse(JSON.stringify({v: 1, epoch: ios.epoch, ...packet})));
    },
    action({surface, action, token = ios.offers[surface].token}) {
      return ios.send({kind: "action", surface, token, serial: ++serial, action});
    },
  };
  window.triuneNative = Object.freeze({
    kind: "ios", storeRelease: mode === "store",
    workspaceVersion: mode === "legacy" ? undefined : 1,
    setBadgeCount() {}, async notify() { return false; },
    getKeyboardViewport() { return keyboardViewport; },
    onKeyboardViewportChanged(callback) {
      keyboardCallbacks.add(callback);
      return () => keyboardCallbacks.delete(callback);
    },
    onWorkspaceCommand(fn) {
      listener = fn;
      return () => { if (listener === fn) listener = undefined; };
    },
    postWorkspace(json) {
      const packet = JSON.parse(json);
      const {kind, epoch, surface, token} = packet;
      ios.messages.push(kind);
      if (kind === "ready") ios.epoch = epoch;
      if (epoch !== ios.epoch) return;
      if (kind === "end") {
        ios.epoch = undefined;
        ios.offers = {};
        ios.suspended = false;
      }
      if (kind === "suspend") ios.suspended = packet.suspended;
      if (kind === "offer") ios.offers[surface] = packet;
      if (kind === "remove" && ios.offers[surface]?.token === token) delete ios.offers[surface];
    },
  });
}
"""

_EDITOR = '[data-dock-view][data-focused="true"] textarea[aria-label="Message the agent"]'
_PROMPT = "Review the release notes."
_REPLY = "Check the saved draft after a reload."


def _open(page: Page, url: str, mode: str = "development", *, editor: str = _EDITOR) -> None:
    page.add_init_script(f"({_SHELL})({json.dumps(mode)})")
    page.goto(url)
    if mode == "store":
        return
    expect(page.locator(editor)).to_be_visible(timeout=30_000)
    expect(page.get_by_role("banner", name="Application")).to_be_visible()
    if mode == "development":
        page.wait_for_function("() => !!ios.epoch")
        assert page.evaluate("ios.send({kind: 'ready', epoch: 'expired'})") is False
        assert set(page.evaluate("ios.messages")) <= {"ready", "end"}
        assert page.evaluate("ios.send({kind: 'ready'})") is True


def _offer(page: Page, surface: str) -> dict[str, Any]:
    packet = page.wait_for_function("name => ios.offers[name]", arg=surface).json_value()
    assert packet["v"] == 1 and packet["scope"] and packet["token"]
    return packet


def _accept(page: Page, offer: dict[str, Any]) -> None:
    accepted = page.evaluate(
        """({surface, token}) => ios.send({kind: "accept", surface, token, accepted: true})""",
        offer,
    )
    assert accepted is True


def _action(
    page: Page, surface: str, kind: str, *, token: str | None = None, **fields: Any
) -> bool:
    packet = {"surface": surface, "action": {"type": kind, **fields}}
    if token is not None:
        packet["token"] = token
    return page.evaluate("packet => ios.action(packet)", packet)


def test_legacy_ios_keeps_web_views_and_editor(
    page: Page, seeded_session: tuple[str, str]
) -> None:
    base, chat = seeded_session
    _open(page, f"{base}/c/{chat}", "legacy")
    editor = page.locator(_EDITOR)
    editor.fill(_PROMPT)
    page.locator("[data-views-trigger]").tap()
    views = page.get_by_role("dialog", name="Views", exact=True)
    expect(views).to_be_visible()
    page.keyboard.press("Escape")
    expect(views).to_be_hidden()
    expect(editor).to_have_value(_PROMPT)
    expect(page.get_by_role("button", name="Send", exact=True)).to_be_enabled()
    assert page.evaluate("ios.messages") == []


def test_store_ios_cannot_negotiate_before_permission(page: Page, live_server: str) -> None:
    # The local single-user fixture does not admit store builds.
    _open(page, live_server, "store")
    expect(page.get_by_role("button", name="Change server")).to_be_visible(timeout=30_000)
    expect(page.locator(_EDITOR)).to_have_count(0)
    assert page.evaluate("ios.messages") == []


def test_ios_landing_navigation_preserves_draft_across_resize_and_chat(
    page: Page, seeded_session: tuple[str, str]
) -> None:
    base, chat = seeded_session
    page.set_viewport_size({"width": 1024, "height": 768})
    landing = '[data-testid="new-chat-landing-input"]'
    _open(page, f"{base}/", editor=landing)
    editor = page.locator(landing)
    editor.fill(_PROMPT)
    banner = page.get_by_role("banner", name="Application")
    navigation = _offer(page, "navigation")
    expect(banner).to_be_visible()
    _accept(page, navigation)
    expect(banner).to_be_hidden()
    page.set_viewport_size({"width": 390, "height": 844})
    expect(editor).to_have_value(_PROMPT)
    assert _action(page, "navigation", "web")
    expect(banner).to_be_visible()
    page.get_by_role("button", name="Return to native navigation").tap()
    page.wait_for_function(
        """id => ios.offers.navigation?.state.sections.some(group =>
          group.rows.some(row => row.id === id))""",
        arg=chat,
    )
    _accept(page, _offer(page, "navigation"))
    expect(banner).to_be_hidden()
    assert _action(page, "navigation", "chat", id=chat)
    expect(page).to_have_url(f"{base}/c/{chat}")
    expect(page.locator(_EDITOR)).to_be_visible()
    _accept(page, _offer(page, "navigation"))
    assert _action(page, "navigation", "newChat")
    expect(page).to_have_url(f"{base}/")
    expect(editor).to_have_value(_PROMPT)
    _accept(page, _offer(page, "navigation"))
    expect(banner).to_be_hidden()
    expect(editor).to_be_visible()


def test_ios_navigation_suspends_for_web_modal_and_rejects_previous_chat(
    page: Page, seeded_session_pair: tuple[str, str, str]
) -> None:
    base, first, second = seeded_session_pair
    titles = {first: "Release checklist", second: "Saved drafts"}
    for chat, title in titles.items():
        httpx.patch(f"{base}/v1/sessions/{chat}", json={"title": title}).raise_for_status()
    _open(page, f"{base}/c/{first}")
    page.wait_for_function(
        """titles => {
          const nav = ios.offers.navigation?.state;
          const rows = nav?.sections.flatMap(group => group.rows);
          return nav && !nav.loading && Object.entries(titles).every(([id, title]) =>
            rows.some(row => row.id === id && row.title === title));
        }""",
        arg=titles,
    )
    navigation = _offer(page, "navigation")
    state = navigation["state"]
    rows = [row for section in state["sections"] for row in section["rows"]]
    assert [row["id"] for row in rows if row["selected"]] == [first]
    views = state["views"]
    pane = next(pane for pane in views["panes"] if pane["id"] == views["focused"])
    [selected] = [view for view in pane["views"] if view["selected"]]
    assert selected["kind"] == "conversation" and selected["id"] == f"conversation:{first}"

    banner = page.get_by_role("banner", name="Application")
    expect(banner).to_be_visible()
    _accept(page, navigation)
    expect(banner).to_be_hidden()
    expect(page.locator("[data-views-trigger]:visible")).to_have_count(0)
    editor = page.locator(_EDITOR)
    expect(editor).to_be_visible()
    composer = _offer(page, "composer")
    _accept(page, composer)
    expect(editor).to_be_hidden()
    _accept(page, _offer(page, "settings"))
    assert _action(page, "settings", "open")
    page.wait_for_function("() => ios.offers.settings?.state.open")
    assert _action(page, "settings", "dismiss")
    page.wait_for_function("() => ios.offers.settings?.state.open === false")
    assert _action(page, "navigation", "palette")
    palette = page.get_by_test_id("command-palette-input")
    expect(palette).to_be_focused()
    page.wait_for_function("() => ios.suspended")
    revision = composer["state"]["id"]
    assert _action(page, "composer", "edit", id=revision, value="late", index=4) is False
    page.get_by_role("button", name="Close search").tap()
    expect(palette).to_be_hidden()
    page.wait_for_function("() => !ios.suspended")
    _accept(page, _offer(page, "navigation"))
    expect(banner).to_be_hidden()
    assert _action(page, "navigation", "chat", id=second)
    expect(page).to_have_url(f"{base}/c/{second}")
    page.wait_for_function(
        """id => ios.offers.navigation?.state.sections.some(group =>
          group.rows.some(row => row.id === id && row.selected))""",
        arg=second,
    )
    current = _offer(page, "composer")
    assert current["scope"] != composer["scope"] and current["token"] != composer["token"]
    expect(editor).to_be_visible()
    _accept(page, current)
    expect(editor).to_be_hidden()
    # Use the current revision so only the stale surface token disqualifies this edit.
    revision = current["state"]["id"]
    late = _action(
        page, "composer", "edit", token=composer["token"], id=revision, value="late", index=4
    )
    assert late is False
    text = "Only in the second chat"
    assert _action(page, "composer", "edit", id=revision, value=text, index=len(text))
    page.wait_for_function("text => ios.offers.composer?.state.text === text", arg=text)
    draft = _offer(page, "composer")["state"]
    assert _action(page, "composer", "web", id=draft["id"], index=len(text))
    expect(editor).to_be_focused()
    expect(editor).to_have_value(text)
    editor.press("Period")
    expect(editor).to_have_value(text + ".")
    expect(page.get_by_role("button", name="Send", exact=True)).to_be_enabled()


def test_ios_split_keeps_native_draft_when_file_has_focus_and_keyboard_collapses_chat(
    page: Page, seeded_session: tuple[str, str]
) -> None:
    base, chat = seeded_session
    seed_committed_turn(chat, prompt="Anything else before we publish?", reply=_REPLY)
    name = "release-notes.md"
    body = "Verify the phone layout before publishing."
    httpx.post(
        f"{base}/v1/sessions/{chat}/attachments",
        files={"file": (name, body.encode(), "text/markdown")},
    ).raise_for_status()
    _open(page, f"{base}/c/{chat}")
    chat_panel = page.locator(f'[data-dock-view="conversation:{chat}"]')
    editor = chat_panel.locator('textarea[aria-label="Message the agent"]')
    chat_panel.get_by_role("button", name=name, exact=True).tap()
    viewer = page.get_by_test_id("file-viewer")
    file_text = viewer.get_by_text(body, exact=True)
    expect(file_text).to_be_visible(timeout=20_000)
    page.wait_for_function(
        """name => ios.offers.navigation?.state.views.panes.some(pane =>
          pane.views.some(view => view.selected && view.title === name))""",
        arg=name,
    )
    navigation = _offer(page, "navigation")
    [pane] = navigation["state"]["views"]["panes"]
    [preview] = [view for view in pane["views"] if view["selected"]]
    assert pane["edges"] == ["bottom"]
    _accept(page, navigation)
    assert _action(
        page, "navigation", "split", id=preview["id"], value=pane["id"], detail="bottom"
    )

    def accept_split_navigation(view_id: str) -> None:
        page.wait_for_function(
            """id => {
              const views = ios.offers.navigation?.state.views;
              const pane = views?.panes.find(pane => pane.id === views.focused);
              return pane?.views.some(view => view.selected && view.id === id);
            }""",
            arg=view_id,
        )
        _accept(page, _offer(page, "navigation"))
        expect(page.get_by_role("banner", name="Application")).to_be_hidden()

    expect(page.get_by_role("separator", name="Resize panes")).to_be_visible()
    chat_panel.get_by_text(_REPLY, exact=True).tap()
    expect(chat_panel).to_have_attribute("data-focused", "true")
    accept_split_navigation(f"conversation:{chat}")
    composer = _offer(page, "composer")
    expect(editor).to_be_visible()
    _accept(page, composer)
    expect(editor).to_be_hidden()
    revision = composer["state"]["id"]
    assert _action(page, "composer", "edit", id=revision, value=_PROMPT, index=len(_PROMPT))
    expect(editor).to_have_value(_PROMPT)

    # The only visible chat still owns the native editor when the file takes focus.
    file_text.tap()
    expect(chat_panel).to_have_attribute("data-focused", "false")
    accept_split_navigation(preview["id"])
    expect(chat_panel).to_be_visible()
    expect(editor).to_be_hidden()
    current = _offer(page, "composer")
    assert current["token"] == composer["token"]
    assert current["state"]["text"] == _PROMPT

    page.evaluate("window.__triuneNativeEmitKeyboardViewport(390, 508)")
    page.wait_for_function("() => ios.offers.navigation?.state.views.collapsed")
    expect(chat_panel).to_be_hidden()
    expect(file_text).to_be_in_viewport()
    page.wait_for_function("() => !ios.offers.composer")

    page.evaluate("window.__triuneNativeEmitKeyboardViewport(390, 844)")
    page.wait_for_function("() => ios.offers.navigation?.state.views.collapsed === false")
    expect(chat_panel).to_be_visible()
    expect(file_text).to_be_in_viewport()
    restored = _offer(page, "composer")
    assert restored["state"]["text"] == _PROMPT
    assert restored["state"]["paneFocused"] is False
    expect(editor).to_have_value(_PROMPT)
    _accept(page, restored)
    expect(editor).to_be_hidden()
    card = restored["frame"]
    file_box = viewer.bounding_box()
    assert file_box and card["y"] + card["height"] <= file_box["y"] + 1

    assert _action(page, "composer", "focus", id=restored["state"]["id"])
    expect(chat_panel).to_have_attribute("data-focused", "true")
    accept_split_navigation(f"conversation:{chat}")
    page.wait_for_function("() => ios.offers.composer?.state.paneFocused")
    revision = _offer(page, "composer")["state"]["id"]
    assert _action(page, "composer", "web", id=revision, index=len(_PROMPT))
    expect(editor).to_be_focused()
    expect(editor).to_have_value(_PROMPT)
    expect(file_text).to_be_in_viewport()


def test_ios_draft_reaches_runner_once_and_transcript_returns_to_web(
    page: Page,
    seeded_session: tuple[str, str],
    mock_llm_server_url: str,
    output_path: str,
) -> None:
    base, chat = seeded_session
    api = f"{base}/v1/sessions/{chat}"
    posts = _record_message_posts(page, chat)
    configure_mock_llm(mock_llm_server_url, [{"text": _REPLY}], key="ios-workspace", match=_PROMPT)
    _open(page, f"{base}/c/{chat}")
    composer = _offer(page, "composer")
    editor = page.locator(_EDITOR)
    expect(editor).to_be_visible()
    _accept(page, composer)
    expect(editor).to_be_hidden()
    revision = composer["state"]["id"]
    assert _action(page, "composer", "edit", id=revision, value=_PROMPT, index=len(_PROMPT))
    page.wait_for_function(
        "text => ios.offers.composer?.state.text === text && ios.offers.composer.state.canSend",
        arg=_PROMPT,
    )
    draft = _offer(page, "composer")["state"]
    assert draft["id"] != revision
    assert _action(page, "composer", "send", id=revision, index=0) is False
    expect(editor).to_have_value(_PROMPT)
    expect(page.get_by_role("button", name="Send", exact=True)).to_have_count(0)
    with page.expect_response(
        lambda r: r.url == f"{api}/events" and r.request.method == "POST"
    ) as delivery:
        assert _action(page, "composer", "send", id=draft["id"], index=len(_PROMPT))
    assert delivery.value.ok
    sent = delivery.value.request.post_data_json["data"]
    assert sent["content"][0]["text"] == _PROMPT
    page.wait_for_function(
        """reply => ios.offers.transcript?.state.rows.some(row =>
          row.kind === 'assistant' && row.text === reply)""",
        arg=_REPLY,
        timeout=30_000,
    )
    transcript = _offer(page, "transcript")
    rows = [row for row in transcript["state"]["rows"] if row["kind"] in ("user", "assistant")]
    assert [(row["kind"], row["text"]) for row in rows] == [
        ("user", _PROMPT),
        ("assistant", _REPLY),
    ]
    items = httpx.get(f"{api}/items", timeout=10).raise_for_status().json()["data"]
    assert [item["id"] for item in items if item.get("role") == "user"] == [sent["stable_id"]]
    expect(editor).to_have_value("")

    reply = page.get_by_test_id("message-bubble").filter(has_text=_REPLY)
    expect(reply).to_be_visible()
    _accept(page, transcript)
    expect(reply).to_be_hidden()
    expect(editor).to_be_hidden()
    reader = _offer(page, "transcript")["frame"]
    card = _offer(page, "composer")["frame"]
    for frame in (reader, card):
        assert frame["viewportWidth"] == 390 and frame["width"] > 0 and frame["height"] > 0
    assert reader["y"] + reader["height"] <= card["y"] + 1
    assert _action(page, "transcript", "web", id=rows[-1]["id"])
    expect(reply).to_be_visible()
    expect(editor).to_be_hidden()
    current = _offer(page, "composer")["state"]
    assert _action(page, "composer", "web", id=current["id"], index=0)
    expect(editor).to_be_focused()
    expect(editor).to_have_value("")
    assert posts == [_PROMPT]
    page.screenshot(path=Path(output_path) / "web-handoff.png", animations="disabled")
