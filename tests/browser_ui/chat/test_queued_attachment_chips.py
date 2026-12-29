# Modified for Triune.
"""Real-layout coverage for queued attachment chips at responsive widths."""

from __future__ import annotations

import base64

import pytest
from playwright.sync_api import Page, expect

from tests.browser_ui.chat.session_contract import ChatSessionContract

_IMAGE = base64.b64decode(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII="
)
_LONG_TEXT = "Compare these screenshots. " * 30


@pytest.mark.parametrize(
    "width",
    [
        pytest.param(1280, id="desktop"),
        pytest.param(
            390,
            marks=pytest.mark.browser_context_args(has_touch=True, is_mobile=True),
            id="phone",
        ),
    ],
)
@pytest.mark.parametrize(
    "markup",
    [
        pytest.param("- {line}\n- Second bullet\n- Third bullet", id="bullets"),
        pytest.param("1. {line}\n2. Second step\n3. Third step", id="numbered"),
        pytest.param("> {line}\n>\n> > Nested quote\n> > More quoted text", id="nested-quotes"),
        pytest.param("{line}\n\n```text\nfirst line\nsecond line\n```", id="code"),
    ],
)
def test_queued_markdown_matches_plain_row_height_and_round_trips(
    page: Page, chat_session_contract: ChatSessionContract, width: int, markup: str
) -> None:
    chat = chat_session_contract
    chat.reject_uploads = False
    page.set_viewport_size({"width": width, "height": 844})
    page.goto(chat.url)
    chat.wait_for_stream()

    composer = page.get_by_label("Message the agent")
    send = page.get_by_role("button", name="Send", exact=True)
    composer.fill("Keep this turn open while I queue follow-ups.")
    with page.expect_response(
        lambda response: response.url.endswith(f"/{chat.session_id}/events")
    ):
        send.click()
    chat.emit_busy()

    filename = "notes.txt"
    data = b"Original queued attachment bytes."
    chat.contract.json(
        f"/v1/sessions/{chat.session_id}/resources/files/browser-upload-1",
        {"name": filename, "metadata": {"bytes": len(data), "content_type": "text/plain"}},
    )
    file_input = page.locator('form.chat-composer-form input[type="file"]')
    plain = "Plain reference row"
    draft = markup.format(line=f"[Notes](</c/{chat.session_id}>) {_LONG_TEXT.strip()}")
    for text in (plain, draft):
        file_input.set_input_files({"name": filename, "mimeType": "text/plain", "buffer": data})
        composer.fill(text)
        send.click()

    strip = page.get_by_test_id("composer-queued-strip")
    queue = strip.get_by_role("list", name="Queued messages")
    rows = queue.locator(":scope > [role='listitem']")
    expect(rows).to_have_count(2)
    reference, markdown = rows.first, rows.last
    link = markdown.get_by_role("link", name="Notes", exact=True)
    expect(link).to_be_visible()
    expect(link).to_have_attribute("href", f"/c/{chat.session_id}")
    chip = markdown.get_by_test_id("queued-message-attachments")
    expect(chip).to_be_visible()
    expect(chip).to_have_text(filename)
    plain_box = reference.bounding_box()
    markdown_box = markdown.bounding_box()
    assert plain_box and markdown_box
    assert markdown_box["height"] == pytest.approx(plain_box["height"], abs=1)
    preview_boxes = strip.get_by_test_id("queued-message-attachments").evaluate_all(
        """chips => chips.map(chip => {
            const preview = chip.previousElementSibling;
            return {
                height: preview.getBoundingClientRect().height,
                width: preview.clientWidth,
                contentWidth: preview.scrollWidth,
                contentHeight: preview.scrollHeight,
            };
        })"""
    )
    plain_preview, markdown_preview = preview_boxes
    assert markdown_preview["height"] == pytest.approx(plain_preview["height"], abs=1)
    assert markdown_preview["contentWidth"] > markdown_preview["width"] > 0
    # The inline reference pill can extend slightly beyond the text line box.
    assert markdown_preview["contentHeight"] < 1.5 * plain_preview["height"]
    assert len(chat.event_posts) == 1
    assert not chat.upload_requests

    markdown.get_by_role("button", name="Edit queued message").click()
    expect(rows).to_have_count(1)
    # Quotes and code use a rich editor over the same source field.
    field = page.locator("[data-composer-input-area]").filter(has=composer).locator("textarea")
    expect(field).to_have_value(draft)
    expect(page.get_by_role("button", name=f"Remove {filename}", exact=True)).to_be_visible()
    send.click()
    expect(rows).to_have_count(2)
    with page.expect_response(
        lambda response: response.url.endswith(f"/{chat.session_id}/events")
    ):
        markdown.get_by_role("button", name="Send queued message now").click()
    expect(rows).to_have_count(1)
    expect(reference).to_contain_text(plain)
    event = chat.event_posts[-1]["body"]["data"]["content"]
    assert {"type": "input_text", "text": draft} in event
    assert {"type": "input_file", "file_id": "browser-upload-1", "filename": filename} in event
    assert len(chat.upload_requests) == 1
    assert b'filename="notes.txt"' in chat.upload_requests[0]["body_bytes"]
    assert data in chat.upload_requests[0]["body_bytes"]


@pytest.mark.parametrize(
    ("width", "text", "screenshot_name"),
    [
        pytest.param(1280, _LONG_TEXT, "Screenshot 2026-09-18 at 11.49.24 AM.png", id="desktop"),
        pytest.param(390, "Hey", "", id="phone"),
        pytest.param(
            320,
            _LONG_TEXT,
            "Screenshot 2026-09-18 at 11.49.24 AM.png",
            id="narrow-phone",
        ),
    ],
)
def test_queued_attachments_keep_their_real_layout_contract(
    page: Page,
    chat_session_contract: ChatSessionContract,
    width: int,
    text: str,
    screenshot_name: str,
) -> None:
    """Keep chips compact and editable without uploading queued files."""
    chat = chat_session_contract
    expected_names = [screenshot_name or "image.png", "after.png", "notes.txt"]
    page.set_viewport_size({"width": width, "height": 844})
    page.goto(chat.url)
    chat.wait_for_stream()

    composer = page.get_by_label("Message the agent")
    expect(composer).to_be_visible(timeout=20_000)
    composer.fill("Hold this turn open for the attachment queue test.")
    with page.expect_response(
        lambda response: response.url.endswith(f"/{chat.session_id}/events")
    ):
        page.get_by_role("button", name="Send", exact=True).click()

    page.locator('form.chat-composer-form input[type="file"]').set_input_files(
        [
            {"name": screenshot_name, "mimeType": "image/png", "buffer": _IMAGE},
            {"name": "after.png", "mimeType": "image/png", "buffer": _IMAGE},
            {"name": "notes.txt", "mimeType": "text/plain", "buffer": b"Notes"},
        ]
    )
    composer.fill(text)
    page.get_by_role("button", name="Send", exact=True).click()

    strip = page.get_by_test_id("composer-queued-strip")
    chip = strip.get_by_test_id("queued-message-attachments")
    expect(chip).to_be_visible()
    expect(chip).to_have_attribute("title", "\n".join(expected_names))
    expect(chip.get_by_text(expected_names[0], exact=True)).to_be_visible()
    expect(chip.get_by_text("+2", exact=True)).to_be_visible()
    assert len(chat.event_posts) == 1, "The attachment message was posted instead of queued"
    assert not chat.upload_requests, "Rendering queued attachments must not upload them"

    layout = chip.evaluate(
        """chip => {
            const text = chip.previousElementSibling;
            const chipBox = chip.getBoundingClientRect();
            const textBox = text?.getBoundingClientRect();
            const row = chip.closest('[role="listitem"]');
            const action = row.querySelector('[aria-label="Edit queued message"]');
            return {
                nameWidth: chip.querySelector('.truncate').clientWidth,
                textWidth: textBox?.width,
                sameLine: !textBox || Math.abs(
                    chipBox.y + chipBox.height / 2 - textBox.y - textBox.height / 2
                ) < 1,
                noOverlap: chipBox.right <= action.getBoundingClientRect().left,
                rowHeight: row.getBoundingClientRect().height,
            };
        }"""
    )
    assert layout["sameLine"], layout
    assert layout["noOverlap"], layout
    assert layout["nameWidth"] > 0, layout
    assert layout["rowHeight"] <= (48 if width < 768 else 28), layout
    if text:
        assert layout["textWidth"] >= 16, layout
    assert page.evaluate("document.documentElement.scrollWidth <= innerWidth")

    strip.get_by_role("button", name="Edit queued message", exact=True).click()
    expect(strip).to_have_count(0)
    expect(composer).to_have_value(text.strip())
    for name in expected_names:
        expect(page.get_by_role("button", name=f"Remove {name}", exact=True)).to_be_visible()
    page.get_by_role("button", name="Send", exact=True).click()
    expect(chip).to_be_visible()
    expect(chip).to_have_attribute("title", "\n".join(expected_names))
    strip.get_by_role("button", name="Remove queued message", exact=True).click()
    expect(strip).to_have_count(0)
    assert len(chat.event_posts) == 1
    assert not chat.upload_requests


@pytest.mark.parametrize("width", [1280, 390], ids=["desktop", "phone"])
@pytest.mark.parametrize("dispatch_mode", ["manual", "idle"])
def test_queue_send_controls_preserve_restored_fifo_and_attachment(
    page: Page, chat_session_contract: ChatSessionContract, width: int, dispatch_mode: str
) -> None:
    chat = chat_session_contract
    chat.reject_uploads = False
    chat.contract.json(
        f"/v1/sessions/{chat.session_id}/resources/files/browser-upload-1",
        {"name": "first-notes.txt", "metadata": {"bytes": 21, "content_type": "text/plain"}},
    )
    page.set_viewport_size({"width": width, "height": 844})
    page.goto(chat.url)
    chat.wait_for_stream()
    composer = page.get_by_label("Message the agent")
    expect(composer).to_be_visible(timeout=20_000)
    composer.fill("Hold the current turn open.")
    with page.expect_response(
        lambda response: response.url.endswith(f"/{chat.session_id}/events")
    ):
        if width >= 768:
            composer.press("Enter")
        else:
            page.get_by_role("button", name="Send", exact=True).click()
    chat.emit_busy()
    page.locator('form.chat-composer-form input[type="file"]').set_input_files(
        {"name": "first-notes.txt", "mimeType": "text/plain", "buffer": b"queued original bytes"}
    )
    composer.fill("First queued message")
    if width >= 768:
        composer.press("Enter")
    else:
        page.get_by_role("button", name="Send", exact=True).click()
    strip = page.get_by_test_id("composer-queued-strip")
    expect(strip).to_contain_text("First queued message")
    composer.fill("Second queued message")
    if width >= 768:
        composer.press("Enter")
    else:
        page.get_by_role("button", name="Send", exact=True).click()
    expect(strip).to_contain_text("Second queued message")
    rows = strip.get_by_role("listitem")
    expect(rows).to_have_count(2)
    expect(rows.first).to_contain_text("First queued message")
    expect(rows.last).to_contain_text("Second queued message")
    assert len(chat.event_posts) == 1
    page.reload()
    chat.wait_for_stream()
    expect(rows).to_have_count(2, timeout=20_000)
    expect(rows.first).to_contain_text("First queued message")
    expect(rows.first).to_contain_text("first-notes.txt")
    expect(rows.last).to_contain_text("Second queued message")
    assert len(chat.event_posts) == 1
    assert not chat.upload_requests
    expect(composer).to_have_value("")
    with page.expect_response(
        lambda response: response.url.endswith(f"/{chat.session_id}/events")
    ):
        if dispatch_mode == "idle":
            chat.emit_idle()
        elif width >= 768:
            composer.press("Enter")
        else:
            composer.press("Enter")
            assert len(chat.event_posts) == 1
            strip.get_by_role("button", name="Send queued message now", exact=True).first.click()
    expect(strip).not_to_contain_text("First queued message")
    expect(strip).to_contain_text("Second queued message")
    assert len(chat.event_posts) == 2
    event = chat.event_posts[-1]["body"]
    assert "First queued message" in str(event)
    assert "Second queued message" not in str(event)
    assert len(chat.upload_requests) == 1
    assert b'filename="first-notes.txt"' in chat.upload_requests[0]["body_bytes"]
    assert b"queued original bytes" in chat.upload_requests[0]["body_bytes"]
    # A newline gesture must not send the next queued item.
    composer.press("Shift+Enter")
    assert len(chat.event_posts) == 2

    # The explicitly sent head now completes; the tail gets one automatic turn.
    chat.emit_busy("queued-first-turn")
    with page.expect_response(
        lambda response: response.url.endswith(f"/{chat.session_id}/events")
    ):
        chat.emit_idle("queued-first-turn")
    expect(strip).to_have_count(0)
    assert len(chat.event_posts) == 3
    assert "Second queued message" in str(chat.event_posts[-1]["body"])
    assert len(chat.upload_requests) == 1
