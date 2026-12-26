# Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
"""Start a subchat through the composer and verify draft and focus ownership."""

import re

from playwright.sync_api import Page, Request, expect

from tests.browser_ui.chat.session_contract import list_payload, message_item
from tests.browser_ui.chat.test_harness_settings_journeys import _activate
from tests.browser_ui.chat.test_iteration6 import appearance as appearance
from tests.browser_ui.chat.test_unified_workspace import WorkspaceJourney, _capture
from tests.browser_ui.chat.test_unified_workspace import workspace_journey as workspace_journey


def test_new_subchat_focuses_its_loaded_draft_without_later_focus_stealing(
    page: Page,
    workspace_journey: WorkspaceJourney,
    appearance: tuple[str, str, str],
    output_path: str,
) -> None:
    parent, child = workspace_journey.chats
    touch = appearance[0] == "phone"
    child.update_session(
        title="Focus fixture subchat",
        labels={
            "omnigent.subchat.conversation_id": child.session_id,
            "omnigent.subchat.sidebar_parent_id": parent.session_id,
        },
    )
    child.set_items([])
    forks: list[dict] = []
    launches: list[dict] = []

    def fork(request: Request) -> dict:
        forks.append(request.post_data_json)
        return child.session_snapshot()

    def launch(request: Request) -> dict:
        launches.append(request.post_data_json)
        child.update_session(runner_id="fixture-child-runner")
        return {"runner_id": "fixture-child-runner"}

    contract = parent.contract
    contract.json(
        "/v1/sessions",
        lambda _: (
            list_payload([parent.session_snapshot(), child.session_snapshot()])
            if forks
            else list_payload([parent.session_snapshot()])
        ),
    )
    contract.json(f"/v1/sessions/{parent.session_id}/fork", fork, method="POST")
    contract.json(f"/v1/hosts/{parent.host_id}/runners", launch, method="POST")

    page.goto(parent.url)
    parent_view = page.locator(f'[data-dock-view="conversation:{parent.session_id}"]')
    expect(parent_view.get_by_text("Answer from Chat A", exact=True)).to_be_visible()
    parent_input = parent_view.get_by_role("textbox", name="Message the agent", exact=True)
    parent_draft = "Keep the main draft."
    parent_input.fill(parent_draft)
    _activate(parent_view.get_by_test_id("composer-attach"), touch)
    _activate(page.get_by_test_id("composer-side-chat-action"), touch)

    child_view = page.locator(f'[data-dock-view="conversation:{child.session_id}"]')
    child_input = child_view.get_by_role("textbox", name="Message the agent", exact=True)
    expect(child_input).to_have_value(parent_draft)
    if touch:
        expect(child_view.locator("[data-composer-action-row]")).to_have_css("height", "44px")
    assert len(forks) == 1 and forks[0]["durable_subchat"] is True
    assert launches == [{"session_id": child.session_id, "workspace": "/workspace"}]
    _capture(page, output_path, "subchat-opened")

    if touch:
        expect(child_input).not_to_be_focused()
        child_input.tap()
    expect(child_input).to_be_focused()
    typed = "Type directly."
    page.keyboard.type(typed)
    expect(child_input).to_have_value(re.compile(re.escape(typed)))
    assert parent_draft in child_input.input_value()
    _capture(page, output_path, "typing-in-subchat")

    child.wait_for_stream()
    other_control = child_view.get_by_test_id("composer-attach")
    other_control.focus()
    unrelated = "An unrelated update in the subchat."
    child.emit(
        {
            "event": "response.output_item.done",
            "data": {
                "item": message_item("focus-update", "assistant", unrelated, response_id="update")
            },
        }
    )
    expect(child_view.get_by_text(unrelated, exact=True)).to_be_visible()
    page.evaluate(
        "() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))"
    )
    expect(other_control).to_be_focused()
    expect(child_input).to_have_value(re.compile(re.escape(typed)))

    _activate(page.get_by_role("tab", name="Chat A", exact=True), touch)
    expect(parent_input).to_have_value(parent_draft)
    assert parent.event_posts == child.event_posts == []
