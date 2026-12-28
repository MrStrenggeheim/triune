# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
# Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
"""Recover a first Send after closing the last page before the server admits it."""

from playwright.sync_api import Page, Route, expect

from tests._helpers.picker_routes import OWN_AGENTS
from tests.browser_ui.chat.session_contract import list_payload
from tests.browser_ui.chat.test_iteration6 import _landing_routes, _navigation
from tests.browser_ui.chat.test_unified_workspace import WorkspaceJourney, _admission_payload
from tests.browser_ui.chat.test_unified_workspace import workspace_journey as workspace_journey


def test_close_last_page_after_first_send(page: Page, workspace_journey: WorkspaceJourney) -> None:
    first, other = workspace_journey.chats
    contract = first.contract
    context = page.context
    _landing_routes(contract, workspace_journey)
    contract.json(OWN_AGENTS, list_payload([]))
    contract.json("/v1/skills", {"skills": []})
    contract.json(
        "/v1/info",
        {"single_user": True, "features": {}, "durable_host_initial_input": True},
    )
    attempts: list[str] = []

    def interrupt_create(route: Route) -> None:
        if route.request.method != "POST":
            route.fallback()
            return
        attempts.append(_admission_payload(route)["labels"]["omnigent.client_create_token"])
        assert b"\r\nnew\r\n" in (route.request.post_data_buffer or b"")
        # Closing the only page interrupts the first request before it gets any response.
        if len(attempts) == 1 and not page.is_closed():
            page.once("close", lambda _: route.abort("connectionreset"))
        else:
            route.abort("connectionreset")

    contract.route(contract._matcher("/v1/sessions"), interrupt_create)
    context.add_init_script("""if (location.protocol === 'http:') {
      localStorage.setItem('omnigent:recent-workspaces',
        JSON.stringify({'browser-chat-host': ['/workspace']})); }""")
    page.goto(first.url)
    _navigation(page).get_by_test_id("new-chat-button").click()
    page.get_by_test_id("new-chat-landing-input").fill("Recover this first send")
    upload = page.get_by_test_id("new-chat-landing-file-input")
    upload.set_input_files({"name": "same.txt", "mimeType": "text/plain", "buffer": b"old"})
    send = page.get_by_test_id("new-chat-landing-submit")
    expect(send).to_be_enabled()
    page.get_by_role("button", name="Remove same.txt").click()
    upload.set_input_files({"name": "same.txt", "mimeType": "text/plain", "buffer": b"new"})
    with page.expect_request(
        lambda request: request.method == "POST" and request.url.endswith("/v1/sessions")
    ):
        send.click()
    page.close()
    assert context.pages == []
    assert len(attempts) == 1

    reopened = context.new_page()
    errors: list[str] = []
    reopened.on("pageerror", lambda error: errors.append(str(error)))
    reopened.goto(other.url)
    expect(reopened).to_have_url(other.url)
    _navigation(reopened).get_by_test_id("new-chat-button").click()
    expect(reopened.get_by_test_id("new-chat-landing-input")).to_have_value("")
    expect(reopened.get_by_test_id("new-chat-landing-submit")).to_be_visible()
    reopened.get_by_role("button", name="Check status").click()
    reopened.get_by_role("button", name="Restore in composer").click()
    expect(reopened.get_by_test_id("new-chat-landing-input")).to_have_value(
        "Recover this first send"
    )
    expect(reopened.get_by_role("button", name="Remove same.txt")).to_be_visible()
    expect(reopened.get_by_text("Recovered first message", exact=True)).to_be_visible()
    assert len(attempts) == 1
    assert not errors, errors
    retry = reopened.get_by_test_id("new-chat-landing-submit")
    expect(retry).to_be_visible()
    expect(retry).to_be_enabled()
    with reopened.expect_event(
        "requestfailed",
        lambda request: request.method == "POST" and request.url.endswith("/v1/sessions"),
    ):
        retry.click()
    assert attempts == [attempts[0]] * 2
