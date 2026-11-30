# Triune additions: PolyForm Noncommercial 1.0.0; see LICENSING.md.
# Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
"""Recover the composer question from a sidebar-only arrival without reloading."""

from __future__ import annotations

import json

import pytest
from playwright.sync_api import Page, WebSocketRoute, expect

from tests.browser_ui.chat.session_contract import ChatSessionContract
from tests.browser_ui.conftest import BrowserContract


@pytest.mark.parametrize(
    "width",
    [
        pytest.param(1280, id="desktop"),
        pytest.param(
            390, id="phone", marks=pytest.mark.browser_context_args(has_touch=True, is_mobile=True)
        ),
    ],
)
def test_sidebar_count_recovers_pending_question(
    page: Page,
    browser_contract: BrowserContract,
    chat_session_contract: ChatSessionContract,
    width: int,
) -> None:
    chat = chat_session_contract
    connections: list[WebSocketRoute] = []
    watched_ids: list[str] = []

    def watch(socket: WebSocketRoute) -> None:
        def on_message(raw: str | bytes) -> None:
            message = json.loads(raw)
            if message.get("type") == "watch":
                connections.append(socket)
                watched_ids.extend(message["session_ids"])

        socket.on_message(on_message)

    browser_contract.websocket("**/v1/sessions/updates*", watch)
    page.set_viewport_size({"width": width, "height": 844})
    page.goto(chat.url)
    expect(page.get_by_label("Message the agent")).to_be_visible()
    chat.wait_for_stream()
    assert chat.session_id in watched_ids
    question = page.get_by_role("button", name="Questions: 1", exact=True)
    expect(question).to_have_count(0)

    request = {
        "type": "response.elicitation_request",
        "elicitation_id": "missed-question",
        "params": {
            "mode": "form",
            "message": "Claude needs input",
            "phase": "tool_call",
            "ask_user_question": {
                "questions": [
                    {
                        "id": "design",
                        "question": "Which design?",
                        "options": [{"label": "A"}, {"label": "B"}],
                    }
                ]
            },
        },
    }
    chat.update_session(pending_elicitations=[request])
    with page.expect_response(
        lambda response: f"/v1/sessions/{chat.session_id}?" in response.url, timeout=5000
    ) as recovered:
        connections[-1].send(
            json.dumps(
                {
                    "type": "changed",
                    "items": [
                        {"id": chat.session_id, "pending_elicitations_count": 1},
                    ],
                }
            )
        )
    assert recovered.value.json()["pending_elicitations"] == [request]
    expect(question).to_be_visible()
    question.click()
    dialog = page.get_by_role("dialog", name="Questions", exact=True)
    expect(dialog.get_by_text("Which design?", exact=True)).to_be_visible()
    expect(dialog.get_by_test_id("ask-user-question-submit")).to_be_visible()
