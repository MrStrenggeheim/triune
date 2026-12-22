# Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
"""Verify follow-up delivery when the transcript and live status diverge."""

import pytest
from playwright.sync_api import Page, Route, expect

from tests.browser_ui.chat.session_contract import ChatSessionContract, list_payload, message_item


@pytest.mark.parametrize("edge", ["normal", "lost-idle", "lost-both", "late-running", "busy"])
def test_final_answer_follow_up(
    page: Page, chat_session_contract: ChatSessionContract, edge: str
) -> None:
    chat = chat_session_contract
    # Let the live running edge arrive before the idle bootstrap finishes.
    held: list[Route] = []
    items = f"{chat.base_url}/v1/sessions/{chat.session_id}/items*"
    page.route(items, lambda route: held.append(route), times=1)
    with page.expect_request(items):
        page.goto(chat.url)
    chat.wait_for_stream()
    chat.emit_busy()
    expect(page.get_by_role("img", name="Session running").first).to_be_visible(timeout=15_000)
    held.pop().fulfill(json=list_payload([]))
    expect(page.get_by_label("Message the agent", exact=True)).to_be_visible(timeout=15_000)
    interrupt = page.get_by_role("button", name="Interrupt", exact=True)
    expect(interrupt).to_be_visible()
    answer = {
        **message_item("answer", "assistant", "Saved reply", response_id="browser-turn"),
        "phase": "final_answer",
        "position": 0,
    }
    chat.set_items([answer])
    if edge != "busy":
        chat.update_session(status="idle")
    chat.emit({"event": "response.output_item.done", "data": {"item": answer}})
    expect(page.get_by_text("Saved reply", exact=True)).to_be_visible()
    if edge not in ("lost-both", "busy"):
        chat.emit(
            {
                "event": "response.completed",
                "data": {"id": "browser-turn", "status": "completed", "output": []},
            }
        )
    if edge in ("normal", "late-running"):
        chat.emit_idle()
        expect(interrupt).to_be_hidden()
    if edge == "late-running":
        chat.emit_busy()
    composer = page.get_by_label("Message the agent", exact=True)
    composer.fill("Next question")
    page.get_by_role("button", name="Send", exact=True).click()
    queued = page.get_by_test_id("composer-queued-strip")
    if edge == "busy":
        expect(queued).to_contain_text("Next question")
        assert not chat.event_posts
        chat.emit_idle()
    expect(queued).to_be_hidden()
    expect(page.get_by_text("Next question", exact=True)).to_be_visible()
    assert len(chat.event_posts) == 1
