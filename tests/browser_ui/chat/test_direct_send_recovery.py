# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
# Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
"""Recover a direct submission independently of the next draft in a real browser."""

from pathlib import Path

import pytest
from playwright.sync_api import Page, Route, expect

from tests.browser_ui.chat.session_contract import ChatSessionContract, message_item
from tests.browser_ui.chat.test_message_delivery_states import _VIEWPORTS, _ServerShelf
from tests.browser_ui.chat.test_overnight_performance import _wait_durable_drafts
from tests.browser_ui.chat.test_quote_movement import _reply_to


@_VIEWPORTS
@pytest.mark.parametrize("interruption", ["lost-response", "reload-during-post", "late-receipt"])
def test_direct_send_recovery(
    page: Page,
    chat_session_contract: ChatSessionContract,
    width: int,
    interruption: str,
    output_path: str,
) -> None:
    chat = chat_session_contract
    server = _ServerShelf(chat)
    chat.update_session(queue_binding="original-workspace")
    chat.reject_uploads = False
    api = f"/v1/sessions/{chat.session_id}"
    excerpt = "Check the invoice"
    source = message_item("source", "assistant", excerpt, response_id="original")
    chat.set_items([source])
    filename = "notes.txt"
    first, replacement = b"First attachment", b"Other attachment"
    for index, content in enumerate((first, replacement), start=1):
        chat.contract.json(
            f"{api}/resources/files/browser-upload-{index}",
            {"name": filename, "metadata": {"bytes": len(content), "content_type": "text/plain"}},
        )

    held: list[Route] = []
    events = chat.base_url + api + "/events"
    page.route(events, lambda route: held.append(route), times=1)
    page.set_viewport_size({"width": width, "height": 844})
    page.goto(chat.url)
    chat.wait_for_stream()
    composer = page.get_by_label("Message the agent", exact=True)
    send = page.get_by_role("button", name="Send", exact=True)
    attachment = page.get_by_role("button", name=f"Remove {filename}", exact=True)
    upload = page.locator('form.chat-composer-form input[type="file"]')
    strip = page.get_by_test_id("composer-queued-strip")
    retry = strip.get_by_role("button", name="Retry queued message", exact=True)
    artifacts = Path(output_path)
    _reply_to(page, page.get_by_role("log").get_by_text(excerpt, exact=True))
    expect(page.get_by_test_id("composer-reply-quote")).to_contain_text(excerpt)
    upload.set_input_files({"name": filename, "mimeType": "text/plain", "buffer": first})
    prompt = "Review the figures"
    composer.fill(prompt)
    with page.expect_request(events) as submitted:
        if width < 768:
            send.tap()
        else:
            composer.press("Enter")
    original = submitted.value.post_data_json
    stable_id = original["data"]["stable_id"]
    assert stable_id and submitted.value.headers["idempotency-key"] == stable_id
    assert original["data"]["content"] == [
        {"type": "input_file", "file_id": "browser-upload-1", "filename": filename},
        {"type": "input_text", "text": f"> {excerpt}\n\n{prompt}"},
    ]
    assert first in chat.upload_requests[0]["body_bytes"]
    expect(composer).to_have_value("")
    expect(attachment).to_have_count(0)
    expect(page.get_by_role("log")).to_contain_text(prompt)

    # Keep the second attachment's name, size and MIME type identical to the first.
    next_text = "Keep this next draft"
    composer.fill(next_text)
    upload.set_input_files({"name": filename, "mimeType": "text/plain", "buffer": replacement})
    expect(attachment).to_be_visible()
    _wait_durable_drafts(
        page,
        {
            chat.session_id: {
                "text": next_text,
                "files": [{"name": filename, "type": "text/plain", "bytes": list(replacement)}],
            }
        },
    )
    page.screenshot(path=artifacts / "01-pending-and-next-draft.png")
    if interruption != "reload-during-post":
        held.pop().abort("connectionreset")
        expect(retry).to_be_visible()
        page.screenshot(path=artifacts / "02-interrupted.png")
    if interruption == "late-receipt":
        saved = message_item(stable_id, "user", prompt, response_id="received")
        chat.set_items([{**saved, "content": original["data"]["content"]}, source])

    page.reload()
    chat.wait_for_stream()
    expect(composer).to_have_value(next_text)
    expect(attachment).to_be_visible()
    expect(page.get_by_test_id("composer-reply-quote")).to_have_count(0)
    if interruption == "late-receipt":
        expect(page.get_by_role("log")).to_contain_text(prompt)
        expect(strip).to_have_count(0)
    else:
        expect(retry).to_be_visible()
        expect(strip.get_by_role("listitem")).to_have_count(1)
        expect(strip).to_contain_text(excerpt)
        expect(strip).to_contain_text(prompt)
        expect(strip.get_by_test_id("queued-message-attachments")).to_have_text(filename)
    page.screenshot(path=artifacts / "03-reloaded.png")
    assert not chat.event_posts and not server.rows
    assert len(chat.upload_requests) == 1

    if interruption != "late-receipt":
        with page.expect_response(
            lambda response: (
                response.request.method == "POST" and response.url.endswith(server.path)
            )
        ):
            if width < 768:
                retry.tap()
            else:
                retry.click()
        [retried] = server.rows
        assert retried["stableId"] == stable_id
        assert retried["event"] == original
        assert retried["replyDraft"]["quotes"][0]["text"] == excerpt
        # Retry hands the original input to the server's FIFO. The server
        # starts delivery at the next available turn, without a second click.
        expect(retry).to_have_count(0)
        assert not retried["dispatching"]
        server.end_turn(page)
        expect(strip).to_have_count(0)
        expect(page.get_by_role("log")).to_contain_text(prompt)
        expect(composer).to_have_value(next_text)
        expect(attachment).to_be_visible()
        page.screenshot(path=artifacts / "04-retried.png")
        assert not chat.event_posts and len(chat.upload_requests) == 1

    # Submit the restored draft to check the actual File, not just its chip.
    with page.expect_response(
        lambda response: (
            response.request.method == "POST"
            and response.url.endswith((api + "/events", api + "/queued-messages"))
        )
    ) as following:
        send.click()
    body = following.value.request.post_data_json
    next_message = body.get("event", body)["data"]
    assert next_message["stable_id"] != stable_id
    assert next_message["content"] == [
        {"type": "input_file", "file_id": "browser-upload-2", "filename": filename},
        {"type": "input_text", "text": next_text},
    ]
    assert len(chat.upload_requests) == 2
    assert replacement in chat.upload_requests[1]["body_bytes"]
    assert first not in chat.upload_requests[1]["body_bytes"]
