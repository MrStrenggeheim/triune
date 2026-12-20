# Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
"""Completed responsive SVGs in the sandboxed chat preview."""

import pytest
from playwright.sync_api import Page, expect

from tests.browser_ui.chat.session_contract import ChatSessionContract, message_item


# Headless Chromium hides native scrollbars by default, masking a retained gutter.
@pytest.mark.parametrize(
    "browser_type_launch_args",
    [{"ignore_default_args": ["--hide-scrollbars"]}],
    indirect=True,
    ids=["native-scrollbars"],
)
def test_inline_svg_releases_scrollbar_when_it_fits(
    page: Page, chat_session_contract: ChatSessionContract
) -> None:
    page.set_viewport_size({"width": 1366, "height": 768})
    svg = '<svg width="100%" viewBox="0 0 8 9"><rect width="8" height="9"/></svg>'
    chat = chat_session_contract
    reply = f"```triune-svg\n{svg}\n```"
    chat.set_items([message_item("figure", "assistant", reply, response_id="figure")])
    page.goto(chat.url)
    preview = page.locator("[data-inline-preview]")
    frame = preview.locator("iframe")
    inner = frame.content_frame.frame_locator("iframe")
    image = inner.locator("img")
    image.evaluate("img => img.decode()")
    root = inner.locator("html")

    # The capped preview must still let the reader reach the bottom of the image.
    cap = preview.evaluate("n => parseFloat(getComputedStyle(n).maxHeight)")
    expect(root).to_have_js_property("clientHeight", cap)
    overflow = root.evaluate("n => n.scrollHeight - n.clientHeight")
    assert overflow > 0
    frame.hover()
    page.mouse.wheel(0, 1000)
    expect(root).to_have_js_property("scrollTop", overflow)

    # Zero scroll range alone misses a disabled scrollbar that shrinks the image.
    page.set_viewport_size({"width": 1440, "height": 1260})
    width = frame.evaluate("n => n.clientWidth")
    expect(root).to_have_js_property("clientWidth", width)
    expect(image).to_have_js_property("clientWidth", width)
    expect(root).to_have_js_property("clientHeight", round(width * 9 / 8))
    assert root.evaluate(
        "n => n.scrollWidth === n.clientWidth && n.scrollHeight === n.clientHeight"
    )
