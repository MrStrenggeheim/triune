# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
# Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
"""Edit and send Markdown source through the shared browser composer."""

import re

import pytest
from playwright.sync_api import Page, expect

from tests.browser_ui.chat._geometry_helpers import open_live
from tests.browser_ui.chat.session_contract import ChatSessionContract
from tests.browser_ui.chat.test_account_profiles import preview_appearance as preview_appearance
from tests.browser_ui.chat.test_composer_links import _paste
from tests.browser_ui.chat.test_harness_settings_journeys import _activate
from tests.browser_ui.chat.test_native_start_picker import _open_picker
from tests.browser_ui.chat.test_unified_workspace import _capture


@pytest.mark.parametrize("surface", ["landing", "existing"])
def test_markdown_edits_and_folded_paste_send_exact_source(
    page: Page,
    chat_session_contract: ChatSessionContract,
    preview_appearance: bool,
    output_path: str,
    surface: str,
) -> None:
    chat = chat_session_contract
    touch = preview_appearance
    page.context.grant_permissions(["clipboard-read", "clipboard-write"])
    if surface == "landing":
        _open_picker(page, chat, "pi-native")
        editor = page.get_by_test_id("new-chat-landing-input")
        send = page.get_by_test_id("new-chat-landing-submit")
    else:
        assert page.viewport_size
        open_live(page, chat, page.viewport_size)
        editor = page.get_by_role("textbox", name="Message the agent", exact=True)
        send = page.get_by_role("button", name="Send", exact=True)

    field = page.locator("[data-composer-input-area]").filter(has=editor).locator("textarea")
    quote = editor.locator('[data-composer-markdown="quote"]')
    inline_code = editor.locator('[data-composer-markdown="code"]')
    edit_fence = editor.get_by_role("button", name=re.compile(r"^Edit code block:"))
    collapse_fence = editor.get_by_role("button", name=re.compile(r"^Collapse code block:"))
    edit_paste = editor.get_by_role("button", name=re.compile(r"^Edit pasted text:"))
    collapse_paste = editor.get_by_role("button", name=re.compile(r"^Collapse pasted text:"))

    _activate(editor, touch)
    _paste(page, editor, "> quoted\n\nUse `value`")
    expect(quote).to_have_text("> quoted")
    expect(inline_code).to_have_text("`value`")
    editor.press("Control+Home")
    editor.press("ArrowRight")
    editor.press("ArrowRight")
    page.keyboard.insert_text("edited ")
    expect(quote).to_have_text("> edited quoted")
    editor.press("Control+End")
    editor.press("ArrowLeft")
    page.keyboard.insert_text("_id")
    expect(inline_code).to_have_text("`value_id`")
    prose = "> edited quoted\n\nUse `value_id`"
    expect(field).to_have_value(prose)

    editor.press("Control+End")
    _paste(page, editor, "\n\n```text\nfirst line\n```")
    fence_text = editor.get_by_text("first line", exact=True)
    expect(edit_fence).to_have_attribute("aria-expanded", "false")
    expect(fence_text).to_be_hidden()
    _activate(edit_fence, touch)
    expect(collapse_fence).to_have_attribute("aria-expanded", "true")
    expect(fence_text).to_be_visible()
    _capture(page, output_path, "markdown-expanded-fence")
    for _ in "```text\n":
        editor.press("ArrowRight")
    page.keyboard.insert_text("edited ")
    fenced = prose + "\n\n```text\nedited first line\n```"
    expect(field).to_have_value(fenced)
    _activate(collapse_fence, touch)
    expect(edit_fence).to_have_attribute("aria-expanded", "false")
    expect(editor.get_by_text("edited first line", exact=True)).to_be_hidden()

    editor.press("Control+End")
    expect(editor).to_be_focused()
    editor.press("Shift+Enter")
    editor.press("Shift+Enter")
    page.keyboard.insert_text("Data:")
    editor.press("Shift+Enter")
    paste_prefix = fenced + "\n\nData:\n"
    expect(field).to_have_value(paste_prefix)
    pasted = "\n".join(f"sample_{index:02d}\t {index * 2}" for index in range(24))
    last_row = editor.get_by_text("sample_23", exact=False)
    _paste(page, editor, pasted)
    expect(field).to_have_value(paste_prefix + pasted)
    expect(edit_paste).to_have_attribute("aria-expanded", "false")
    expect(last_row).to_be_hidden()
    _activate(edit_paste, touch)
    expect(collapse_paste).to_have_attribute("aria-expanded", "true")
    expect(last_row).to_be_visible()
    editor.press("ArrowRight")
    page.keyboard.insert_text("*")
    prompt = paste_prefix + "s*" + pasted[1:]
    expect(field).to_have_value(prompt)
    _activate(collapse_paste, touch)
    expect(edit_paste).to_have_attribute("aria-expanded", "false")
    expect(last_row).to_be_hidden()
    expect(field).to_have_value(prompt)
    _capture(page, output_path, "markdown-collapsed-paste")

    editor.press("Control+a")
    editor.press("Control+c")
    assert page.evaluate("navigator.clipboard.readText()") == prompt

    with page.expect_response(
        lambda response: (
            response.request.method == "POST"
            and response.url.endswith(f"/v1/sessions/{chat.session_id}/events")
        )
    ):
        _activate(send, touch)
    assert chat.event_posts[0]["body"]["data"]["content"] == [
        {"type": "input_text", "text": prompt}
    ]
    assert chat.upload_requests == []
