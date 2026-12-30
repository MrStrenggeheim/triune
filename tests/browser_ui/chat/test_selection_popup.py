# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
# Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
"""Selection placement across changes to the owning chat's composer."""

import pytest
from playwright.sync_api import Locator, Page, expect

from tests.browser_ui.chat._geometry_helpers import PHONE, box, open_live
from tests.browser_ui.chat.session_contract import ChatSessionContract, list_payload, message_item
from tests.browser_ui.chat.test_pending_question_recovery import _question
from tests.browser_ui.chat.test_unified_workspace import WorkspaceJourney, _view
from tests.browser_ui.chat.test_unified_workspace import workspace_journey as workspace_journey


def _expect_position(page: Page, card: Locator, menu: Locator) -> None:
    expect(menu).to_be_visible()
    page.wait_for_function(
        """([card, menu]) => {
            const rect = card.getBoundingClientRect();
            const chat = card.closest('[data-chat-surface]');
            const shelves = chat.querySelectorAll('.composer-shelf-content');
            const top = Math.min(rect.top, ...[...shelves].filter(node => node.checkVisibility())
                .map(node => node.getBoundingClientRect().top));
            const popup = menu.getBoundingClientRect();
            const gap = parseFloat(getComputedStyle(card).getPropertyValue('--list-gap')) * 2;
            return popup.height > 0 && popup.top >= 0 &&
                Math.abs(top - popup.bottom - gap) <= 1 &&
                Math.abs(popup.left + popup.width / 2 - rect.left - rect.width / 2) <= 1;
        }""",
        arg=[card.element_handle(), menu.element_handle()],
        timeout=4000,
    )


@pytest.mark.browser_context_args(has_touch=True, is_mobile=True)
def test_jump_with_selected_text(page: Page, chat_session_contract: ChatSessionContract) -> None:
    chat_session_contract.seed_transcript(10)
    open_live(page, chat_session_contract, PHONE)
    pane = page.locator(".transcript-hide-native-scrollbar")
    answer = page.get_by_text("Turn 9 response", exact=False)
    latest = page.get_by_role("button", name="Jump to latest")
    menu = page.get_by_role("menu", name="Selected text")
    expect(answer).to_be_attached()
    pane.hover()
    page.mouse.wheel(0, -350)
    expect(latest).to_be_visible()
    rest = box(latest)
    answer.evaluate("el => getSelection().selectAllChildren(el)")
    _expect_position(page, page.locator("[data-composer-card]"), menu)
    raised = box(latest)
    assert raised["y"] + raised["height"] < box(menu)["y"]
    page.evaluate("getSelection().collapseToStart()")
    expect(menu).to_have_count(0)
    assert box(latest) == pytest.approx(rest)

    answer.evaluate("el => getSelection().selectAllChildren(el)")
    expect(menu).to_be_visible()
    page.set_viewport_size({"width": 320, "height": 360})
    _expect_position(page, page.locator("[data-composer-card]"), menu)
    raised = box(latest)
    assert box(pane)["y"] <= raised["y"] < box(menu)["y"] - raised["height"]
    pane.evaluate("el => el.scrollTop -= 80")
    latest.tap()
    expect(latest).to_have_count(0)
    page.wait_for_function(
        "el => el.scrollHeight - el.clientHeight - el.scrollTop <= 1",
        arg=pane.element_handle(),
    )


@pytest.mark.browser_context_args(has_touch=True, is_mobile=True)
@pytest.mark.parametrize("density", ["comfortable", "compact"])
def test_selection_follows_shelves(
    page: Page, chat_session_contract: ChatSessionContract, density: str
) -> None:
    chat = chat_session_contract
    chat.set_items([message_item("answer", "assistant", "Selected passage", response_id="turn")])
    chat.contract.json("/v1/context-references/chats", {"data": [], "has_more": False})
    page.set_viewport_size({"width": 402, "height": 874})
    page.emulate_media(reduced_motion="reduce")
    page.add_init_script(f"localStorage.setItem('triune:list-density', '{density}')")
    page.goto(chat.url)
    chat.wait_for_stream()
    answer = page.get_by_text("Selected passage", exact=True)
    menu = page.get_by_role("menu", name="Selected text")
    picker = page.get_by_role("dialog", name="Send to")

    card = page.locator("[data-composer-card]")
    expect(page.locator("html")).to_have_attribute("data-list-density", density)
    answer.evaluate("el => window.getSelection().selectAllChildren(el)")
    _expect_position(page, card, menu)
    assert page.evaluate("window.getSelection().toString()") == "Selected passage"
    request = _question("incoming", "Which design?")
    chat.emit({"event": request["type"], "data": request})
    expect(page.get_by_test_id("composer-attention-shelf")).to_be_visible()
    _expect_position(page, card, menu)
    page.set_viewport_size({"width": 402, "height": 540})
    _expect_position(page, card, menu)
    page.set_viewport_size({"width": 402, "height": 874})
    chat.update_session(
        todos=[{"content": "Check selection", "status": "in_progress", "activeForm": "Checking"}]
    )
    page.goto(chat.url)
    chat.wait_for_stream()
    expect(page.get_by_test_id("composer-attention-shelf")).to_be_visible()
    answer.evaluate("el => window.getSelection().selectAllChildren(el)")
    _expect_position(page, card, menu)
    chat.emit_busy()
    expect(page.get_by_role("button", name="Interrupt", exact=True)).to_be_visible()
    page.get_by_label("Message the agent", exact=True).fill("Queued draft")
    page.get_by_role("button", name="Send", exact=True).click()
    expect(page.get_by_test_id("composer-queued-strip")).to_be_visible()
    answer.evaluate("el => window.getSelection().selectAllChildren(el)")
    _expect_position(page, card, menu)
    page.set_viewport_size({"width": 390, "height": 844})
    _expect_position(page, card, menu)
    assert page.evaluate("window.getSelection().toString()") == "Selected passage"
    menu.get_by_role("menuitem", name="Send to…").tap()
    _expect_position(page, card, picker)
    expect(picker).to_have_attribute("data-side", "top")
    assert picker.evaluate(
        "el => el.offsetHeight < innerHeight - el.getBoundingClientRect().bottom"
    )
    picker.get_by_role("button", name="Find chat…").tap()
    expect(picker.get_by_role("textbox")).to_be_focused()
    page.set_viewport_size({"width": 402, "height": 460})
    _expect_position(page, card, picker)


@pytest.mark.parametrize(
    "density",
    [
        pytest.param("compact", marks=pytest.mark.browser_context_args(has_touch=True)),
        pytest.param("comfortable", marks=pytest.mark.browser_context_args(has_touch=True)),
        None,
    ],
)
def test_subchat_selection(
    page: Page, workspace_journey: WorkspaceJourney, density: str | None
) -> None:
    parent, child = workspace_journey.chats
    child.update_session(title="Follow-up notes")
    contract = parent.contract
    contract.json("/v1/sessions", list_payload([parent.session_snapshot()]))
    contract.json(
        f"/v1/sessions/{parent.session_id}/fork", child.session_snapshot(), method="POST"
    )
    contract.json(f"/v1/hosts/{parent.host_id}/runners", {"runner_id": "child"}, method="POST")
    if density:
        page.add_init_script(f"localStorage.setItem('triune:list-density', '{density}')")
    page.set_viewport_size({"width": 402 if density else 1440, "height": 874})
    page.goto(parent.url)
    parent.wait_for_stream()
    source = _view(page, "Chat A")
    source.get_by_label("Message the agent").fill("/side")
    source.get_by_role("button", name="Send", exact=True).click()
    view = _view(page, "Follow-up notes")
    answer = view.get_by_text("Answer from Chat B", exact=True)
    answer.evaluate("el => window.getSelection().selectAllChildren(el)")
    menu = page.get_by_role("menu", name="Selected text")
    expect(menu).to_be_visible()
    if density:
        expect(page.locator("html")).to_have_attribute("data-list-density", density)
        _expect_position(page, view.locator("[data-composer-card]"), menu)
    else:
        line = page.evaluate("getSelection().getRangeAt(0).getClientRects()[0].top")
        assert menu.evaluate("el => el.getBoundingClientRect().bottom") == pytest.approx(
            line - 6, abs=1
        )
    assert page.evaluate("window.getSelection().toString()") == "Answer from Chat B"
