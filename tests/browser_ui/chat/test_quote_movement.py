# Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
"""Exercise quote placement in the composer and source navigation in sent messages."""

from __future__ import annotations

import os
from pathlib import Path

import pytest
from playwright.sync_api import Locator, Page, expect

from tests.browser_ui.chat._geometry_helpers import (
    TOLERANCE,
    assert_same_vertical_center,
    assert_symmetric_insets,
    assert_within_viewport,
    box,
)
from tests.browser_ui.chat.session_contract import (
    ChatSessionContract,
    message_item,
    transcript_items,
)
from tests.browser_ui.chat.test_unified_workspace import WorkspaceJourney, _view
from tests.browser_ui.chat.test_unified_workspace import workspace_journey as workspace_journey


def _reply_to(page: Page, source: Locator) -> None:
    source.evaluate("""node => {
      const range = document.createRange(); range.selectNodeContents(node);
      const selection = getSelection(); selection.removeAllRanges(); selection.addRange(range);
      document.dispatchEvent(new Event('selectionchange'));
    }""")
    page.get_by_role("menuitem", name="Reply", exact=True).click()


def _expect_excerpt_flash(page: Page, source: Locator, excerpt: str) -> None:
    expect(source).to_be_in_viewport()
    page.wait_for_function(
        """({source, excerpt}) => {
            const ranges = [...(CSS.highlights.get('quote-source') ?? [])];
            if (ranges.length !== 1 || ranges[0].toString() !== excerpt ||
                !source.contains(ranges[0].commonAncestorContainer)) return false;
            const style = getComputedStyle(source, '::highlight(quote-source)');
            return style.backgroundColor !== 'rgba(0, 0, 0, 0)' &&
                style.backgroundColor !== style.color;
        }""",
        arg={"source": source.element_handle(), "excerpt": excerpt},
        timeout=5000,
    )
    page.wait_for_function("!CSS.highlights.get('quote-source')?.size", timeout=5000)
    expect(source).to_be_in_viewport()


@pytest.mark.parametrize(
    "width",
    [
        1440,
        pytest.param(390, marks=pytest.mark.browser_context_args(has_touch=True, is_mobile=True)),
    ],
    ids=["desktop", "phone"],
)
def test_sent_quote_selection_and_source_jump(
    page: Page, chat_session_contract: ChatSessionContract, width: int
) -> None:
    chat = chat_session_contract
    page.set_viewport_size({"width": width, "height": 844})
    excerpt = "We pool the predictions across folds before computing the metrics."
    reply = "what does this mean"
    original = f"Evaluation. {excerpt} See the appendix."
    chat.set_items(
        [
            message_item("reply", "user", f"> {excerpt}\n\n{reply}", response_id="follow-up"),
            *transcript_items(6),
            message_item("source", "assistant", original, response_id="evaluation"),
        ]
    )
    page.goto(chat.url)
    quote = page.locator("[data-quote-band]").filter(has_text=excerpt)
    source = page.get_by_role("log").get_by_text(original, exact=True)
    expect(quote).to_be_in_viewport(timeout=20_000)
    expect(source).not_to_be_in_viewport()
    text = quote.get_by_text(excerpt, exact=True)
    bubble = box(page.locator("[data-slot=message-content]").filter(has=quote))
    band = box(quote)
    answer = box(page.get_by_text(reply, exact=True))
    assert_within_viewport(bubble, width)
    assert_symmetric_insets(band, bubble)
    assert answer["x"] == pytest.approx(band["x"], abs=TOLERANCE)
    gap = answer["y"] - band["y"] - band["height"]
    assert gap > 0
    assert gap == pytest.approx(band["y"] - bubble["y"], abs=TOLERANCE)

    # Drag across actual glyphs so mouseup also dispatches a click on the quote.
    first_line = text.evaluate("""node => {
        const range = document.createRange();
        range.selectNodeContents(node);
        return range.getClientRects()[0].toJSON();
    }""")
    assert_same_vertical_center(box(quote.locator("svg")), first_line)
    y = first_line["y"] + first_line["height"] / 2
    page.mouse.move(first_line["x"] + 1, y)
    page.mouse.down()
    page.mouse.move(first_line["x"] + first_line["width"] / 2, y, steps=12)
    page.mouse.up()
    # Keep the selection past the single-click delay before testing a fresh click.
    page.wait_for_timeout(400)
    assert page.evaluate("getSelection().toString()").startswith("We pool the")
    expect(quote).to_be_in_viewport()
    assert box(quote)["y"] == pytest.approx(band["y"], abs=TOLERANCE)
    expect(source).not_to_be_in_viewport()
    page.keyboard.press("Escape")
    page.get_by_text(reply, exact=True).click()
    if width == 390:
        text.tap()
    else:
        text.click()
    _expect_excerpt_flash(page, source, excerpt)
    assert chat.event_posts == []


def test_sent_quote_remembers_repeated_source_after_reload(
    page: Page, chat_session_contract: ChatSessionContract
) -> None:
    chat = chat_session_contract
    excerpt = "The same conclusion."
    history = [
        message_item("later", "assistant", f"Again. {excerpt}", response_id="second"),
        message_item("question", "user", "Any updates?", response_id="second"),
        message_item("earlier", "assistant", excerpt, response_id="first"),
    ]
    chat.set_items(history)
    page.goto(chat.url)
    source = page.locator('[data-search-item-id="earlier"]').get_by_text(excerpt, exact=True)
    _reply_to(page, source)
    composer = page.get_by_label("Message the agent", exact=True)
    composer.fill("Explain")
    with page.expect_response(
        lambda response: response.url.endswith(f"/{chat.session_id}/events")
    ):
        composer.press("Enter")
    sent = chat.event_posts[0]["body"]["data"]
    prompt = f"> {excerpt}\n\nExplain"
    assert sent["content"] == [{"type": "input_text", "text": prompt}]
    saved = message_item(sent["stable_id"], "user", prompt, response_id="follow-up")
    chat.set_items([saved, *transcript_items(6), *history])
    page.reload()
    quote = page.get_by_role("log").locator("[data-quote-band]")
    expect(quote).to_be_in_viewport()
    expect(source).not_to_be_in_viewport()
    jump = quote.get_by_role("button", name="Go to quoted text")
    jump.focus(timeout=5000)
    expect(jump).to_be_focused()
    page.keyboard.press("Enter")
    _expect_excerpt_flash(page, source, excerpt)
    assert len(chat.event_posts) == 1


def test_sent_quote_cross_chat_and_embedded_link(
    page: Page, workspace_journey: WorkspaceJourney
) -> None:
    source, chat = workspace_journey.chats
    link = "https://example.test/plan"
    page.context.route(link, lambda route: route.fulfill(body="Plan"))
    excerpt = "Read the plan before starting."
    source.set_items(
        [
            message_item(
                "anchor", "assistant", f"Context. {excerpt} More details.", response_id="original"
            )
        ]
    )
    chat.set_items(
        [
            message_item(
                "reply",
                "user",
                f"> [Chat A](</c/{source.session_id}?message=anchor&quote=1>)\n> \n"
                f"> Read the [plan]({link}) before starting.\n\nWhy?",
                response_id="follow-up",
            )
        ]
    )
    page.goto(chat.url)
    quote = _view(page, "Chat B").locator("[data-quote-band]")
    expect(quote.get_by_role("link", name="Chat A")).to_be_visible(timeout=20_000)
    with page.expect_popup(timeout=5000) as popup:
        quote.get_by_role("link", name="plan").click()
    expect(popup.value).to_have_url(link)
    popup.value.close()
    expect(page).to_have_url(chat.url)
    expect(quote).to_be_in_viewport()
    quote.get_by_text("Read the").click(position={"x": 5, "y": 5})
    _expect_excerpt_flash(page, _view(page, "Chat A").get_by_text(excerpt), excerpt)
    assert source.event_posts == chat.event_posts == []


@pytest.mark.parametrize("width", [1440, 390], ids=["desktop", "phone"])
@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-ef3a8600bc35f6"
)
def test_quote_moves_into_authored_text_and_undo_preserves_draft(
    page: Page, chat_session_contract: ChatSessionContract, output_path: str, width: int
) -> None:
    chat = chat_session_contract
    page.set_viewport_size({"width": width, "height": 900})
    page.emulate_media(reduced_motion="reduce")
    chat.set_items(
        [message_item("quote-source", "assistant", "Selected quotation", response_id="quote-turn")]
    )
    page.goto(chat.url)
    tail = page.get_by_label("Message the agent", exact=True)
    expect(tail).to_be_visible(timeout=30_000)
    tail.fill("Intro ")
    _reply_to(page, page.get_by_text("Selected quotation", exact=True))
    tail.fill("tail after")
    quote = page.get_by_test_id("composer-reply-quote")
    expect(quote).to_have_css("border-radius", "6px")
    expect(quote.get_by_role("button", name="Remove quote")).to_be_visible()
    handle = page.get_by_role("button", name="Move quote 1", exact=True)
    if width == 1440:
        target = tail.evaluate("""node => {
          const style = getComputedStyle(node), box = node.getBoundingClientRect();
          const canvas = document.createElement('canvas'), ctx = canvas.getContext('2d');
          ctx.font = style.font;
          return { x:box.left + parseFloat(style.paddingLeft) + ctx.measureText('tail ').width,
            y:box.top + parseFloat(style.paddingTop) + parseFloat(style.lineHeight)/2 };
        }""")
        handle.hover()
        page.mouse.down()
        page.mouse.move(target["x"], target["y"], steps=8)
        expect(page.locator("[data-quote-insertion-caret]")).to_be_visible()
        page.mouse.up()
    else:
        handle.focus()
        handle.press("Enter")
        tail.focus()
        tail.evaluate("node => node.setSelectionRange(5,5)")
        tail.press("Enter")
    expect(page.get_by_label("Reply text before quote 1", exact=True)).to_have_value("Intro tail ")
    expect(tail).to_have_value("after")
    expect(quote).to_contain_text("Selected quotation")
    assert chat.event_posts == []
    artifacts = Path(output_path)
    artifacts.mkdir(parents=True, exist_ok=True)
    page.screenshot(path=str(artifacts / "quote-at-caret.png"))
    tail.press("Control+z")
    expect(page.get_by_label("Reply text before quote 1", exact=True)).to_have_value("Intro ")
    expect(tail).to_have_value("tail after")
    assert chat.event_posts == []


@pytest.mark.parametrize(
    "width",
    [
        1440,
        pytest.param(390, marks=pytest.mark.browser_context_args(has_touch=True, is_mobile=True)),
    ],
    ids=["desktop", "phone"],
)
def test_draft_quote_reuses_empty_line(
    page: Page, chat_session_contract: ChatSessionContract, width: int
) -> None:
    chat = chat_session_contract
    page.set_viewport_size({"width": width, "height": 900})
    chat.set_items(
        [message_item("source", "assistant", "Selected passage", response_id="original")]
    )
    page.goto(chat.url)
    source = page.get_by_role("log").get_by_text("Selected passage", exact=True)
    tail = page.get_by_label("Message the agent", exact=True)
    quotes = page.get_by_test_id("composer-reply-quote")
    _reply_to(page, source)
    expect(quotes).to_have_count(1)
    line_height = tail.evaluate("node => parseFloat(getComputedStyle(node).lineHeight)")
    offsets: list[float] = []
    for draft in ("text", "text\n", "text\n\n"):
        tail.fill(draft)
        _reply_to(page, source)
        expect(quotes).to_have_count(2)
        before = page.get_by_label("Reply text before quote 2", exact=True)
        assert before.input_value().rstrip("\n") == "text"
        # Measure from the first line so an extra empty row inside the field counts.
        offsets.append(box(quotes.last)["y"] - box(before)["y"])
        quotes.last.get_by_role("button", name="Remove quote").click()
        expect(quotes).to_have_count(1)

    tail.fill("")
    _reply_to(page, source)
    expect(quotes).to_have_count(2)
    first = box(quotes.first)
    adjacent_gap = box(quotes.last)["y"] - first["y"] - first["height"]
    plain, newline, extra_line = offsets
    assert line_height <= plain < 2 * line_height, (offsets, adjacent_gap)
    assert newline == pytest.approx(plain, abs=TOLERANCE)
    assert extra_line == pytest.approx(plain + line_height, abs=TOLERANCE)
    assert 0 < adjacent_gap < line_height
    assert chat.event_posts == []
