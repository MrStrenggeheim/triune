# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
# Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
"""Exercise keyboard handoffs between the workspace, chat and composer."""

from typing import Literal

import pytest
from playwright.sync_api import Locator, Page, expect

from tests.browser_ui.chat._geometry_helpers import box
from tests.browser_ui.chat.session_contract import ChatSessionContract, message_item
from tests.browser_ui.chat.test_color_theme import _surface_paint


def _tab_back(control: Locator, *, reverse: bool = False) -> tuple[dict, dict]:
    control.press("Tab" if reverse else "Shift+Tab")
    expect(control).not_to_be_focused()
    rest = _surface_paint(control)
    bounds = box(control)
    radius = control.evaluate("el => getComputedStyle(el).borderRadius")
    control.page.keyboard.press("Shift+Tab" if reverse else "Tab")
    expect(control).to_be_focused()
    focused = _surface_paint(control)
    assert box(control) == bounds
    expect(control).to_have_css("border-radius", radius)
    assert focused["border"] == rest["border"]
    return rest, focused


def test_workspace_keyboard_focus(page: Page, chat_session_contract: ChatSessionContract) -> None:
    chat = chat_session_contract
    chat.set_items(
        [message_item("reply", "assistant", "[Guide](https://example.org/)", response_id="turn")]
    )
    page.emulate_media(reduced_motion="reduce")
    page.goto(chat.url)
    link = page.get_by_role("link", name="Guide")
    expect(link).to_be_visible()
    tab = page.get_by_role("tab", name="Browser chat session")
    tab.click()
    assert not _surface_paint(tab)["outline"]
    header = page.get_by_role("tabpanel").get_by_role("button", name="Conversation actions")
    layout = page.get_by_role("button", name="Layout presets")
    sidebar = page.get_by_role("link", name="Browser chat session")
    for control in (sidebar, tab, header, link, layout):
        # Return from Archive so the sidebar row actions stay revealed in both states.
        rest, focused = _tab_back(control, reverse=control is sidebar)
        ring = focused["outline"]
        assert ring and ring["solid"] and (ring["width"], ring["offset"]) == (2, -2)
        assert ring["color"] == pytest.approx([*rest["focusColor"][:3], 204], abs=1)
        assert focused["layers"] == rest["layers"]
    expect(tab).to_have_attribute("aria-selected", "true")
    expect(sidebar).to_have_attribute("aria-current", "page")
    page.keyboard.press("Enter")
    item = page.get_by_role("menuitem", name="Single panel")
    expect(item).to_be_focused()
    assert _surface_paint(item)["outline"] == ring
    page.keyboard.press("Escape")
    expect(layout).to_be_focused()
    assert _surface_paint(layout)["outline"] == ring


@pytest.mark.parametrize("mode", ["light", "dark"])
def test_composer_keyboard_focus(
    page: Page, chat_session_contract: ChatSessionContract, mode: Literal["light", "dark"]
) -> None:
    chat = chat_session_contract
    page.emulate_media(color_scheme=mode, reduced_motion="reduce")
    page.goto(chat.url)
    chat.wait_for_stream()
    field = page.get_by_label("Message the agent", exact=True)
    card = page.locator("[data-composer-card]:visible")
    send = page.get_by_role("button", name="Send", exact=True)
    expect(send).to_be_disabled()
    field.fill("Keep this draft")
    add = card.get_by_role("button", name="Add", exact=True)
    field.press("Tab")
    expect(add).to_be_focused()
    rest = _surface_paint(card)
    page.keyboard.press("Shift+Tab")
    expect(field).to_be_focused()
    editing = _surface_paint(card)
    inner = _surface_paint(field)
    assert not inner["outline"] and not inner["layers"]
    assert not editing["outline"] and editing["border"] == rest["border"]
    (halo,) = editing["layers"]
    assert (min(halo[:3]) > 128) if mode == "dark" else (max(halo[:3]) < 128)

    interrupt = page.get_by_role("button", name="Interrupt", exact=True)
    for action, clip in ((add, "padding-box"), (send, "border-box"), (interrupt, "border-box")):
        if action is interrupt:
            field.fill("")
            chat.emit_busy()
        expect(action).to_be_enabled()
        ink = action.evaluate("el => getComputedStyle(el).color")
        expect(action).to_have_css("background-clip", clip)
        resting, focused = _tab_back(action)
        expect(action).to_have_css("background-clip", clip)
        assert focused["fill"] == resting["fill"]
        expect(action).to_have_css("color", ink)
        assert _surface_paint(card) == rest
        assert not focused["outline"]
        (layer,) = focused["layers"]
        # At 12% alpha, unpremultiplication can move an RGB channel by four levels.
        assert layer[:3] == pytest.approx(rest["focusColor"][:3], abs=4)
        assert layer[3] == 31
        assert "0px 0px 3px 1px" in focused["geometry"]

    page.emulate_media(forced_colors="active")
    field.press("Tab")
    expect(add).to_be_focused()
    expect(add).to_have_css("outline-style", "solid")
    page.keyboard.press("Shift+Tab")
    expect(field).to_be_focused()
    expect(card).to_have_css("outline-style", "solid")
