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
    queued = page.get_by_test_id("composer-queued-strip")
    events = f"{chat.base_url}/v1/sessions/{chat.session_id}/events"
    # The transcript can render optimistically before the POST is sent.
    with page.expect_response(events, timeout=5000) as admission:
        page.get_by_role("button", name="Send", exact=True).click()
        if edge == "busy":
            expect(queued).to_contain_text("Next question")
            assert not chat.event_posts
            chat.emit_idle()
    assert admission.value.ok
    expect(queued).to_be_hidden()
    expect(page.get_by_text("Next question", exact=True)).to_be_visible()
    assert len(chat.event_posts) == 1


@pytest.mark.parametrize("lost_idle", [False, True], ids=["idle", "lost-idle"])
@pytest.mark.parametrize("scenario", ["automatic", "steer-same-turn", "workspace-held"])
def test_local_queue_during_streaming_final_answer(
    page: Page, chat_session_contract: ChatSessionContract, scenario: str, lost_idle: bool
) -> None:
    chat = chat_session_contract
    chat.harness = "codex-native"
    turn = "codex_019ae13c-724f-70fe-babd-7d05d2691d62"
    chat.update_session(status="running", active_response_id=turn, can_steer=True)
    page.set_viewport_size({"width": 1089, "height": 403})
    page.goto(chat.url)
    composer = page.get_by_label("Message the agent", exact=True)
    expect(composer).to_be_visible(timeout=20_000)
    chat.wait_for_stream()
    chat.emit_busy(turn)
    chat.emit(
        {
            "event": "response.output_text.delta",
            "data": {"message_id": "answer", "index": 0, "delta": "The result is"},
        }
    )
    expect(page.get_by_text("The result is", exact=True)).to_be_visible()
    shelf = page.get_by_test_id("composer-queued-strip")
    events = f"{chat.base_url}/v1/sessions/{chat.session_id}/events"
    steer = scenario == "steer-same-turn"
    questions = ["Include the totals", "Next question"] if steer else ["Next question"]
    for question in questions:
        composer.fill(question)
        page.get_by_role("button", name="Send", exact=True).click()
        expect(shelf).to_contain_text(question)
    expect(shelf.get_by_role("listitem")).to_have_count(len(questions))
    assert not chat.event_posts

    if steer:
        with page.expect_response(events):
            shelf.get_by_role("button", name="Send queued message now").first.click()
        expect(shelf).not_to_contain_text(questions[0])
        sent = chat.event_posts[0]["body"]["data"]
        # The runner consumes the steer without opening another native turn.
        chat.emit(
            {
                "event": "session.input.consumed",
                "data": {
                    "type": "session.input.consumed",
                    "data": {
                        "item_id": sent["stable_id"],
                        "type": "message",
                        "data": {**sent, "user_authored": True},
                    },
                },
            }
        )
        expect(page.locator(f'[data-message-id="{sent["stable_id"]}"]')).to_be_visible()
    elif scenario == "workspace-held":
        for switching in (True, False):
            chat.emit(
                {
                    "event": "session.workspace",
                    "data": {"conversation_id": chat.session_id, "switching": switching},
                }
            )
        expect(shelf.get_by_role("button", name="Retry queued message")).to_be_visible()

    answer = {
        **message_item("answer", "assistant", "The result is ready.", response_id=turn),
        "phase": "final_answer",
        "position": 0,
    }
    chat.set_items([answer])
    chat.emit({"event": "response.output_item.done", "data": {"item": answer}})
    expect(page.get_by_text("The result is ready.", exact=True)).to_be_visible()
    expect(shelf).to_contain_text("Next question")
    assert len(chat.event_posts) == len(questions) - 1
    chat.emit(
        {
            "event": "response.completed",
            "data": {"id": turn, "status": "completed", "output": []},
        }
    )
    # A missed idle event leaves only the session snapshot to release the existing queue.
    chat.update_session(status="idle", active_response_id=None)
    if not lost_idle:
        chat.emit_idle(turn)
    if scenario == "workspace-held":
        expect(page.get_by_role("button", name="Interrupt", exact=True)).to_be_hidden()
        expect(shelf.get_by_role("button", name="Retry queued message")).to_be_visible()
        assert not chat.event_posts
        return
    expect(shelf).to_be_hidden()
    expect(page.get_by_text("Next question", exact=True)).to_be_visible()
    assert [post["body"]["data"]["content"] for post in chat.event_posts] == [
        [{"type": "input_text", "text": question}] for question in questions
    ]


def test_local_queue_while_child_wake_is_pending(
    page: Page, chat_session_contract: ChatSessionContract
) -> None:
    chat = chat_session_contract
    chat.harness = "codex-native"
    turn = "codex_019ae13c-724f-70fe-babd-7d05d2691d62"
    wake = {
        "kind": "system",
        "message_id": "child-result",
        "source_title": "Child completed",
        "destination_conversation_id": chat.session_id,
        "delivery_state": "queued",
    }
    content = [{"type": "input_text", "text": "Review finished."}]
    chat.update_session(
        status="running",
        active_response_id=turn,
        labels={"omnigent.startup": "ready"},
        pending_inputs=[
            {
                "pending_id": "pending-wake",
                "item_id": "child-result",
                "position": 0,
                "content": content,
                "communication": wake,
            }
        ],
    )
    page.goto(chat.url)
    composer = page.get_by_label("Message the agent", exact=True)
    expect(composer).to_be_visible(timeout=20_000)
    chat.wait_for_stream()
    chat.emit_busy(turn)
    expect(page.get_by_role("button", name="Interrupt", exact=True)).to_be_visible()
    shelf = page.get_by_test_id("composer-queued-strip")
    rows = shelf.get_by_role("listitem")
    questions = [f"Follow-up {index}" for index in range(1, 5)]

    def expect_on_shelf(drafts: list[str]) -> None:
        # One draft leaves per turn, so only the first is promised the end of this one.
        expect(rows).to_have_text([f"{drafts[0]}After this turn", *drafts[1:]])

    for question in questions:
        composer.fill(question)
        composer.press("Enter")
        expect(composer).to_have_value("")
    expect_on_shelf(questions)
    assert not chat.event_posts

    # Consuming a system input does not acknowledge any of the four user drafts.
    chat.update_session(pending_inputs=[])
    chat.emit(
        {
            "event": "session.input.consumed",
            "data": {
                "type": "session.input.consumed",
                "data": {
                    "item_id": "child-result",
                    "cleared_pending_id": "pending-wake",
                    "type": "message",
                    "data": {
                        "role": "user",
                        "content": content,
                        "communication": {**wake, "delivery_state": "confirmed"},
                    },
                },
            },
        }
    )
    chat.emit(
        {
            "event": "response.output_text.delta",
            "data": {"message_id": "answer", "index": 0, "delta": "Continuing the review"},
        }
    )
    expect(page.get_by_text("Continuing the review", exact=True)).to_be_visible()
    expect_on_shelf(questions)
    assert not chat.event_posts
    chat.update_session(status="idle", active_response_id=None)
    with page.expect_response(
        f"{chat.base_url}/v1/sessions/{chat.session_id}/events", timeout=5000
    ):
        chat.emit_idle(turn)
    expect_on_shelf(questions[1:])
    assert len(chat.event_posts) == 1
    assert chat.event_posts[0]["body"]["data"]["content"] == [
        {"type": "input_text", "text": questions[0]}
    ]
