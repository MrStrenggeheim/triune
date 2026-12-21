# Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
"""Exercise inline link edits and the unchanged prompt on both composers."""

import re

import pytest
from playwright.sync_api import Locator, Page, Route, expect

from tests.browser_ui.chat._geometry_helpers import assert_within_viewport, box, open_live
from tests.browser_ui.chat.session_contract import ChatSessionContract, list_payload, message_item
from tests.browser_ui.chat.test_composer_geometry_contract import _mention_files
from tests.browser_ui.chat.test_harness_settings_journeys import _activate
from tests.browser_ui.chat.test_iteration6 import appearance as appearance
from tests.browser_ui.chat.test_native_start_picker import _open_picker
from tests.browser_ui.chat.test_quote_movement import _reply_to
from tests.browser_ui.chat.test_unified_workspace import WorkspaceJourney, _capture
from tests.browser_ui.chat.test_unified_workspace import workspace_journey as workspace_journey

SLIDES = (
    "https://docs.google.com/presentation/d/synthetic-fixture-key-for-browser-acceptance"
    "/edit?slide=id.p1&share=qa%2Bfixture%40example.invalid#slide=id.p1"
)
SECOND_LINK = "https://example.invalid/another?check=%2B#sample"
PREFIX = "Review "


def _paste(page: Page, editor: Locator, text: str) -> None:
    page.evaluate("text => navigator.clipboard.writeText(text)", text)
    editor.press("Control+v")


@pytest.mark.parametrize("surface", ["landing", "existing"])
def test_composer_link_editing_and_send(
    page: Page,
    chat_session_contract: ChatSessionContract,
    appearance: tuple[str, str, str],
    output_path: str,
    surface: str,
) -> None:
    chat = chat_session_contract
    touch = appearance[0] == "phone"
    traffic: list[str] = []

    def reject_link_network(route: Route) -> None:
        traffic.append(route.request.url)
        route.abort()

    page.context.route(
        re.compile(r"https://(?:docs\.google\.com|example\.invalid)/"), reject_link_network
    )
    page.context.grant_permissions(["clipboard-read", "clipboard-write"])
    if surface == "landing":
        creates = _open_picker(page, chat, "pi-native")
        editor = page.get_by_test_id("new-chat-landing-input")
        send = page.get_by_test_id("new-chat-landing-submit")
    else:
        assert page.viewport_size
        open_live(page, chat, dict(page.viewport_size))
        editor = page.get_by_role("textbox", name="Message the agent", exact=True)
        send = page.get_by_role("button", name="Send", exact=True)

    area = page.locator("[data-composer-input-area]").filter(has=editor)
    field = area.locator("textarea")
    first = area.get_by_role("button", name="Remove link docs.google.com", exact=True)
    second = area.get_by_role("button", name="Remove link example.invalid", exact=True)
    _activate(editor, touch)
    _paste(page, editor, SLIDES)
    expect(field).to_have_value(SLIDES)
    expect(first).to_be_visible()

    editor.press("Control+z")
    expect(field).to_have_value("")
    expect(first).to_have_count(0)
    expect(send).to_be_disabled()
    editor.press("Control+Shift+z")
    expect(field).to_have_value(SLIDES)
    expect(first).to_be_visible()

    editor.press("Control+z")
    expect(field).to_have_value("")
    page.keyboard.insert_text(PREFIX)
    expect(field).to_have_value(PREFIX)
    _paste(page, editor, SLIDES)
    expect(field).to_have_value(PREFIX + SLIDES)
    assert page.viewport_size
    assert_within_viewport(box(first), page.viewport_size["width"])
    caption = area.get_by_text("docs.google.com", exact=True)
    expect(caption).to_be_visible()
    assert caption.evaluate("node => node.scrollWidth <= node.clientWidth + 1")
    _capture(page, output_path, "pasted-link")

    editor.press("Backspace")
    expect(field).to_have_value(PREFIX)
    expect(first).to_have_count(0)
    editor.press("Control+z")
    expect(field).to_have_value(PREFIX + SLIDES)
    expect(first).to_be_visible()

    _paste(page, editor, " " + SECOND_LINK)
    expect(second).to_be_visible()
    expect(field).to_have_value(PREFIX + SLIDES + " " + SECOND_LINK)
    _activate(second, touch)
    expect(second).to_have_count(0)
    expect(first).to_be_visible()
    expect(field).to_have_value(PREFIX + SLIDES + " ")
    editor.press("Control+z")
    expect(second).to_be_visible()
    prompt = PREFIX + SLIDES + " " + SECOND_LINK
    expect(field).to_have_value(prompt)
    _capture(page, output_path, "two-links")
    area.locator("xpath=ancestor::*[@data-composer-card][1]").screenshot(
        path=f"{output_path}/two-links-compact.png", animations="disabled"
    )

    with page.expect_response(
        lambda response: (
            response.request.method == "POST"
            and response.url.endswith(f"/v1/sessions/{chat.session_id}/events")
        )
    ):
        _activate(send, touch)
    if surface == "landing":
        assert len(creates) == 1
    assert chat.event_posts[0]["body"]["data"]["content"] == [
        {"type": "input_text", "text": prompt}
    ]
    assert chat.upload_requests == []
    assert traffic == []


@pytest.mark.browser_context_args(has_touch=True, is_mobile=True)
def test_touch_landing_control_home_before_redone_link(
    page: Page, chat_session_contract: ChatSessionContract
) -> None:
    page.set_viewport_size({"width": 390, "height": 844})
    page.emulate_media(color_scheme="dark", reduced_motion="reduce")
    page.context.grant_permissions(["clipboard-read", "clipboard-write"])
    creates = _open_picker(page, chat_session_contract, "pi-native")
    editor = page.get_by_test_id("new-chat-landing-input")
    area = page.locator("[data-composer-input-area]").filter(has=editor)
    field = area.locator("textarea")
    remove = area.get_by_role("button", name="Remove link docs.google.com", exact=True)

    editor.tap()
    _paste(page, editor, SLIDES)
    expect(field).to_have_value(SLIDES)
    expect(remove).to_be_visible()
    editor.press("Control+z")
    expect(field).to_have_value("")
    expect(remove).to_have_count(0)
    expect(page.get_by_test_id("new-chat-landing-submit")).to_be_disabled()
    editor.press("Control+Shift+z")
    expect(field).to_have_value(SLIDES)
    expect(remove).to_be_visible()

    # Type immediately after moving the caret, as waiting can mask the race.
    editor.press("Control+Home")
    page.keyboard.type(PREFIX)
    editor.press("Control+End")
    expect(field).to_have_value(PREFIX + SLIDES)
    expect(remove).to_be_visible()
    assert creates == []


def test_typed_link_commits_next_to_a_mention_and_quote(
    page: Page,
    chat_session_contract: ChatSessionContract,
    appearance: tuple[str, str, str],
    output_path: str,
) -> None:
    chat = chat_session_contract
    touch = appearance[0] == "phone"
    excerpt = "Keep this quoted context"
    chat.set_items([message_item("quote-source", "assistant", excerpt, response_id="quote-turn")])
    _mention_files(chat, "live", ["notes.md"])
    chat.contract.json("/v1/context-references/chats", list_payload([]))
    assert page.viewport_size
    open_live(page, chat, dict(page.viewport_size))
    _reply_to(page, page.get_by_text(excerpt, exact=True))
    quote = page.get_by_test_id("composer-reply-quote")
    editor = page.get_by_role("textbox", name="Message the agent", exact=True)
    link = editor.get_by_role("button", name="Remove link example.invalid", exact=True)

    _activate(editor, touch)
    editor.press_sequentially(SECOND_LINK)
    expect(editor).to_have_value(SECOND_LINK)
    expect(link).to_have_count(0)
    editor.press("Space")
    expect(link).to_be_visible()

    editor.press_sequentially("@notes")
    picker = page.locator("[data-context-reference-picker]")
    _activate(picker.get_by_role("button", name="notes.md", exact=True), touch)
    expect(editor.get_by_role("button", name="Remove notes.md", exact=True)).to_be_visible()
    expect(link).to_be_visible()
    expect(quote).to_contain_text(excerpt)
    _capture(page, output_path, "link-mention-quote")

    _activate(link, touch)
    expect(link).to_have_count(0)
    expect(editor.get_by_role("button", name="Remove notes.md", exact=True)).to_be_visible()
    expect(quote).to_contain_text(excerpt)
    assert chat.event_posts == []


def test_side_chat_preserves_both_drafts_with_link_and_fenced_code(
    page: Page, workspace_journey: WorkspaceJourney, output_path: str
) -> None:
    parent, side = workspace_journey.chats
    side_title = "Fixture side chat"
    side.update_session(
        title=side_title,
        labels={"omnigent.side_chat": "1", "omnigent.side_chat.source_id": parent.session_id},
    )
    peer = message_item("peer-link", "user", "Continue in the side chat.", response_id="peer")
    peer["communication"] = {
        "kind": "peer",
        "message_id": "peer-link",
        "source_conversation_id": parent.session_id,
        "destination_conversation_id": side.session_id,
        "delivery_state": "confirmed",
    }
    parent.set_items([peer])
    page.set_viewport_size({"width": 1440, "height": 1000})
    page.context.grant_permissions(["clipboard-read", "clipboard-write"])
    page.goto(parent.url)

    parent_view = page.locator(f'[data-dock-view="conversation:{parent.session_id}"]')
    parent_input = parent_view.get_by_role("textbox", name="Message the agent", exact=True)
    parent_draft = "Keep this unsent parent draft."
    parent_input.fill(parent_draft)
    page.get_by_test_id("peer-message").get_by_role("link", name=side_title, exact=True).click()

    side_view = page.locator(f'[data-dock-view="conversation:{side.session_id}"]')
    side_input = side_view.get_by_role("textbox", name="Message the agent", exact=True)
    side_field = side_view.locator("[data-composer-input-area] textarea")
    link = side_input.get_by_role("button", name="Remove link docs.google.com", exact=True)
    side_input.fill(PREFIX)
    _paste(page, side_input, SLIDES)
    expect(link).to_be_visible()
    _paste(page, side_input, "\n\n```text\n")
    _paste(page, side_input, SECOND_LINK)
    _paste(page, side_input, "\n```")
    side_draft = f"{PREFIX}{SLIDES}\n\n```text\n{SECOND_LINK}\n```"
    expect(side_field).to_have_value(side_draft)
    edit_fence = side_input.get_by_role("button", name=re.compile(r"^Edit code block:"))
    literal_url = side_input.get_by_text(SECOND_LINK, exact=True)
    expect(edit_fence).to_have_attribute("aria-expanded", "false")
    expect(literal_url).to_be_hidden()
    side_input.press("Control+a")
    side_input.press("Control+c")
    assert page.evaluate("navigator.clipboard.readText()") == side_draft

    side_input.press("Control+End")
    side_input.press("Backspace")
    expect(side_field).to_have_value(f"{PREFIX}{SLIDES}\n\n")
    side_input.press("Control+z")
    expect(side_field).to_have_value(side_draft)

    edit_fence.press("Enter")
    expect(literal_url).to_be_visible()
    expect(side_input.get_by_role("button", name="Remove link example.invalid")).to_have_count(0)
    expect(side_input.get_by_text("docs.google.com", exact=True)).to_be_visible()

    parent_input.click()
    expect(parent_input).to_have_value(parent_draft)
    side_input.click()
    expect(side_field).to_have_value(side_draft)
    expect(link).to_be_visible()
    _capture(page, output_path, "side-link-and-parent-draft")
    parent_box = box(parent_view.locator("[data-composer-card]"))
    side_box = box(side_view.locator("[data-composer-card]"))
    left = min(parent_box["x"], side_box["x"])
    top = min(parent_box["y"], side_box["y"])
    page.screenshot(
        path=f"{output_path}/side-link-and-parent-draft-compact.png",
        animations="disabled",
        clip={
            "x": left,
            "y": top,
            "width": max(parent_box["x"] + parent_box["width"], side_box["x"] + side_box["width"])
            - left,
            "height": max(
                parent_box["y"] + parent_box["height"], side_box["y"] + side_box["height"]
            )
            - top,
        },
    )
    assert parent.event_posts == side.event_posts == []


def test_clipboard_paste_after_recollapsing_fence(
    page: Page,
    chat_session_contract: ChatSessionContract,
    appearance: tuple[str, str, str],
) -> None:
    page.context.grant_permissions(["clipboard-read", "clipboard-write"])
    assert page.viewport_size
    open_live(page, chat_session_contract, dict(page.viewport_size))
    touch = appearance[0] == "phone"
    editor = page.get_by_role("textbox", name="Message the agent", exact=True)
    field = page.locator("[data-composer-input-area]").filter(has=editor).locator("textarea")
    edit_fence = editor.get_by_role("button", name=re.compile(r"^Edit code block:"))
    collapse_fence = editor.get_by_role("button", name=re.compile(r"^Collapse code block:"))
    _activate(editor, touch)
    _paste(page, editor, "> quoted\n\nUse `value`\n\n```text\nfirst line\n```")
    _activate(edit_fence, touch)
    for _ in "```text\n":
        editor.press("ArrowRight")
    page.keyboard.insert_text("edited ")
    fenced = "> quoted\n\nUse `value`\n\n```text\nedited first line\n```"
    expect(field).to_have_value(fenced)

    _activate(collapse_fence, touch)
    expect(edit_fence).to_be_visible()
    editor.press("Control+End")
    assert editor.evaluate(
        """node => {
          const anchor = getSelection().anchorNode;
          const element = anchor?.nodeType === Node.ELEMENT_NODE ? anchor : anchor?.parentElement;
          return element && node.contains(element) && element.checkVisibility();
        }"""
    )
    _paste(page, editor, "\n\nData:\n")
    expect(field).to_have_value(fenced + "\n\nData:\n")
