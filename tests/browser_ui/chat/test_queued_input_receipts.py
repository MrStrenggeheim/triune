# Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
"""Recover a native queued input whose live consume event was missed."""

import pytest
from playwright.sync_api import Page, expect

from tests.browser_ui.chat.session_contract import ChatSessionContract, message_item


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
def test_awaiting_agent_message_settles_after_heartbeat(
    page: Page, chat_session_contract: ChatSessionContract, width: int
) -> None:
    chat = chat_session_contract
    chat.update_session(labels={"omnigent.wrapper": "claude-code-native-ui"})
    chat.event_ack = {"queued": True, "pending_id": "pending-browser-receipt"}
    chat.emit_busy()
    page.set_viewport_size({"width": width, "height": 844})
    page.goto(chat.url)
    chat.wait_for_stream()

    text = "Follow up while the agent is busy."
    composer = page.get_by_label("Message the agent")
    composer.fill(text)
    page.get_by_role("button", name="Send", exact=True).click()
    queued = page.get_by_test_id("composer-queued-strip")
    expect(queued).to_contain_text(text)
    with page.expect_response(
        lambda response: response.url.endswith(f"/{chat.session_id}/events")
    ):
        queued.get_by_role("button", name="Send queued message now", exact=True).click()
    awaiting = page.get_by_test_id("awaiting-agent-messages")
    expect(awaiting).to_contain_text(text)
    assert len(chat.event_posts) == 1
    sent = chat.event_posts[0]["body"]["data"]

    # A legacy native mirror can have its own canonical ID without proving authorship.
    # Heartbeat recovery reads it from history without the original consume event.
    saved = {
        **message_item("browser-native-mirror", "user", text, response_id="browser-turn"),
        "position": 0,
        "settled_input_id": sent["stable_id"],
    }
    chat.set_items([saved])
    chat.emit(
        {
            "event": "session.heartbeat",
            "data": {
                "last_position": 0,
                "last_item_id": saved["id"],
                "item_count": 1,
                "stream_epoch": "browser-queue-receipts",
                "item_revision": 1,
                "reset_revision": 0,
                "reconcile_required": True,
            },
        }
    )
    expect(page.locator('[data-message-id="browser-native-mirror"]')).to_contain_text(text)
    expect(awaiting).to_have_count(0)
    expect(page.get_by_text(text, exact=True)).to_have_count(1)
    expect(page.get_by_role("button", name="Interrupt", exact=True)).to_be_visible()
    assert len(chat.event_posts) == 1
