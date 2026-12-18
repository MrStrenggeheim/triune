# Triune additions: PolyForm Noncommercial 1.0.0; see LICENSING.md.
# Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
"""Recover the composer question from a sidebar-only arrival without reloading."""

from __future__ import annotations

import json
from pathlib import Path

import pytest
from playwright.sync_api import Page, WebSocketRoute, expect

from tests.browser_ui.chat._geometry_helpers import assert_same_vertical_center, box
from tests.browser_ui.chat.session_contract import ChatSessionContract
from tests.browser_ui.chat.test_color_theme import _surface_paint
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


@pytest.mark.parametrize(
    "width",
    [
        pytest.param(1440, id="desktop"),
        pytest.param(
            390, id="phone", marks=pytest.mark.browser_context_args(has_touch=True, is_mobile=True)
        ),
    ],
)
def test_shelf_action_alignment_and_answer_focus(
    page: Page, chat_session_contract: ChatSessionContract, output_path: str, width: int
) -> None:
    chat = chat_session_contract
    narrow = width < 768
    page.set_viewport_size({"width": width, "height": 844})
    page.emulate_media(reduced_motion="reduce", color_scheme="dark" if narrow else "light")
    request_params = {
        "mode": "form",
        "phase": "tool_call",
        "policy_name": "native",
        "requestedSchema": {},
    }
    chat.update_session(
        pending_elicitations=[
            {
                "type": "response.elicitation_request",
                "elicitation_id": "approval",
                "params": {**request_params, "message": "Approve the checks"},
            },
            {
                "type": "response.elicitation_request",
                "elicitation_id": "question",
                "params": {
                    **request_params,
                    "message": "Choose checks",
                    "ask_user_question": {
                        "questions": [
                            {
                                "id": "coverage",
                                "question": "Which checks should run?",
                                "options": [{"label": "Focused"}],
                            }
                        ]
                    },
                },
            },
        ]
    )
    page.goto(chat.url)
    shelf = page.get_by_test_id("composer-attention-shelf")
    question = shelf.get_by_role("button", name="Questions: 1", exact=True)
    approval = shelf.get_by_role("button", name="Approvals: 1", exact=True)
    expect(question).to_be_visible()
    expect(approval).to_be_visible()
    question_face = box(question.locator("[data-composer-shelf-face]"))
    for action in (question, approval):
        face = box(action.locator("[data-composer-shelf-face]"))
        target = box(action)
        assert face["height"] == pytest.approx(24)
        assert_same_vertical_center(face, question_face)
        assert_same_vertical_center(face, target)
        if narrow:
            assert min(target["height"], target["width"]) >= 44
    shelf.screenshot(path=str(Path(output_path) / "attention-shelf.png"))

    question.click()
    dialog = page.get_by_role("dialog", name="Questions", exact=True)
    custom = dialog.get_by_role("textbox", name="Custom answer text")
    toggle = dialog.get_by_test_id("ask-user-question-custom-toggle")
    row = custom.locator("..")
    toggle.press("Tab")
    expect(custom).to_be_focused()
    editing = _surface_paint(row)
    inner = _surface_paint(custom)
    assert not inner["outline"] and not inner["layers"]
    assert not editing["outline"] and len(editing["layers"]) == 1
    dialog.screenshot(path=str(Path(output_path) / "answer-focus.png"))
    custom.fill("Check the draft")
    custom.press("Shift+Tab")
    expect(toggle).to_be_focused()
    choice = _surface_paint(row)
    assert choice["outline"] and not choice["layers"]
    assert choice["border"] != editing["border"]
    assert not _surface_paint(toggle)["outline"]
    page.keyboard.press("Escape")
    expect(dialog).to_be_hidden()
    question.click()
    expect(custom).to_have_value("Check the draft")
