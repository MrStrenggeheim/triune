# Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
"""Verify session binding and history selection through the built chat UI."""

from typing import Any

import pytest
from playwright.sync_api import Page, Route, expect

from tests.browser_ui.chat.session_contract import list_payload, message_item
from tests.browser_ui.chat.test_unified_workspace import WorkspaceJourney, _view
from tests.browser_ui.chat.test_unified_workspace import workspace_journey as workspace_journey
from tests.browser_ui.chat.test_workspace_iteration import _ITERATION5_PROFILES
from tests.browser_ui.chat.test_workspace_iteration import (
    _iteration5_activate as activate,
)
from tests.browser_ui.chat.test_workspace_iteration import (
    _iteration5_start as start,
)


@pytest.mark.parametrize("profile", _ITERATION5_PROFILES)
def test_side_during_initial_load_keeps_the_command_for_explicit_retry(
    page: Page, workspace_journey: WorkspaceJourney, profile: dict[str, Any]
) -> None:
    source, child = workspace_journey.chats
    contract = source.contract
    parent = f"/v1/sessions/{source.session_id}"
    forks = []
    child.set_items([])
    start(page, source, profile)
    source.wait_for_stream()
    view = _view(page, "Chat A")
    composer = view.get_by_label("Message the agent")
    draft = "/side Only ask the child"
    expect(view.get_by_text("Answer from Chat A", exact=True)).to_be_visible()
    composer.fill(draft)
    # Hold both the preview and transcript reads, plus the live subscription, on reload.
    page.add_init_script(f"""(() => {{
        const fetch = window.fetch;
        const ready = new Promise(resolve => window.releaseHistory = resolve);
        window.heldRequests = new Set();
        window.fetch = async (input, init) => {{
            const path = new URL(input.url ?? input, location.href).pathname;
            if (path === "{parent}/items" || path === "{parent}/stream") {{
                window.heldRequests.add(path);
                await ready;
            }}
            return fetch(input, init);
        }};
    }})()""")

    def fork(route: Route) -> None:
        forks.append(route.request.post_data_json)
        route.fulfill(json=child.session_snapshot())

    contract.route(contract._matcher(f"{parent}/fork"), fork)
    contract.json(
        f"/v1/hosts/{source.host_id}/runners", {"runner_id": "child-runner"}, method="POST"
    )

    def submit() -> None:
        if profile["phone"]:
            view.get_by_role("button", name="Send", exact=True).tap()
        else:
            composer.press("Enter")

    page.reload()
    page.wait_for_function("() => window.heldRequests.size === 2", timeout=8000)
    # Cold panes can show only a skeleton. Already mounted panes remain editable.
    loading = view.get_by_role("status", name="Loading conversation")
    expect(composer.or_(loading)).to_be_visible()
    if composer.is_visible():
        expect(composer).to_have_value(draft)
        submit()
        expect(view.get_by_text("Wait for the conversation history", exact=False)).to_be_visible()
        expect(composer).to_have_value(draft)
    assert not forks and not source.event_posts and not child.event_posts
    page.evaluate("window.releaseHistory()")
    source.wait_for_stream()
    expect(view.get_by_text("Answer from Chat A", exact=True)).to_be_visible()
    expect(composer).to_have_value(draft)
    assert not forks and not source.event_posts and not child.event_posts
    with page.expect_response(contract._matcher(f"/v1/sessions/{child.session_id}/events")):
        submit()
    assert forks == [{"durable_subchat": True, "up_to_item_id": f"{source.session_id}-answer"}]
    assert not source.event_posts
    assert len(child.event_posts) == 1
    assert child.event_posts[0]["body"]["data"]["content"] == [
        {"type": "input_text", "text": "Only ask the child"}
    ]


@pytest.mark.parametrize("profile", _ITERATION5_PROFILES)
def test_switch_host_keeps_binding_and_draft_until_retry_succeeds(
    page: Page, workspace_journey: WorkspaceJourney, profile: dict[str, Any]
) -> None:
    chat = workspace_journey.chats[0]
    chat.update_session(runner_id="original-runner")
    contract = chat.contract
    contract.json(
        "/v1/hosts",
        {
            "hosts": [
                {
                    "host_id": host_id,
                    "name": name,
                    "owner": "local",
                    "status": "online",
                    "configured_harnesses": {chat.harness: True},
                }
                for host_id, name in [(chat.host_id, "Origin"), ("target", "Destination")]
            ]
        },
    )
    for suffix in ("", "/workspace"):
        contract.json(f"/v1/hosts/{chat.host_id}/filesystem{suffix}", list_payload([]))
    contract.json("/v1/hosts/target/filesystem/project", list_payload([]))
    contract.json("/v1/hosts/target/worktrees", list_payload([]))
    contract.json("/v1/hosts/target/mcp-servers", {"mcp_servers": []})
    contract.json(
        "/v1/hosts/target/filesystem",
        list_payload([{"name": "src", "path": "/project/src", "type": "directory"}]),
    )
    expected = {
        "session_id": chat.session_id,
        "workspace": "/project",
        "expected_host_id": chat.host_id,
        "expected_runner_id": "original-runner",
        "expected_workspace": "/workspace",
    }
    attempts = []

    def switch(route: Route) -> None:
        attempts.append((route.request.method, route.request.post_data_json))
        if len(attempts) == 1:
            route.fulfill(status=409, json={"detail": "Destination is busy"})
            return
        chat.update_session(host_id="target", runner_id="new-runner", workspace="/project")
        route.fulfill(json={"runner_id": "new-runner", "status": "launching"})

    contract.route(contract._matcher("/v1/hosts/target/switch"), switch)
    start(page, chat, profile)
    view = _view(page, "Chat A")
    composer = view.get_by_label("Message the agent")
    composer.fill("Keep this draft")
    badge = view.get_by_test_id("composer-workspace-dir")
    expect(badge).to_have_accessible_name("Change workspace: Origin:/workspace")
    activate(badge, profile)
    picker = page.get_by_test_id("workspace-selection-dialog")
    activate(picker.get_by_test_id("workspace-selection-host-target"), profile)
    expect(picker.get_by_test_id("workspace-picker-path-input")).to_have_value("/project")
    activate(picker.get_by_role("button", name="Use workspace"), profile)
    dialog = page.get_by_test_id("switch-host-dialog")
    expect(dialog.get_by_test_id("switch-host-select")).to_contain_text("Destination")
    path = dialog.get_by_test_id("workspace-path-input")
    expect(path).to_have_value("/project")
    submit = dialog.get_by_test_id("switch-host-button")
    activate(submit, profile)
    expect(dialog.get_by_test_id("switch-host-error")).to_contain_text("Destination is busy")
    expect(path).to_have_value("/project")
    assert attempts == [("POST", expected)]
    assert chat.session_patches == []
    assert chat.session_snapshot()["runner_id"] == "original-runner"

    activate(submit, profile)
    expect(dialog).to_be_hidden()
    expect(badge).to_have_accessible_name("Change workspace: Destination:/project")
    expect(composer).to_have_value("Keep this draft")
    expect(view.get_by_text("Answer from Chat A", exact=True)).to_be_visible()
    assert attempts == [("POST", expected)] * 2
    assert chat.session_patches == []
    assert chat.event_posts == []


@pytest.mark.parametrize("profile", _ITERATION5_PROFILES)
def test_fork_from_earlier_message_captures_selected_item(
    page: Page, workspace_journey: WorkspaceJourney, profile: dict[str, Any]
) -> None:
    source, fork = workspace_journey.chats
    selected = message_item("cutoff", "assistant", "Selected answer", response_id="first")
    source.set_items(
        [
            message_item("after", "assistant", "Later answer", response_id="second"),
            message_item("question", "user", "What next?", response_id="second"),
            selected,
        ]
    )
    fork.set_items([{**selected, "id": "copied-answer"}])
    contract = source.contract
    for suffix in ("", "/workspace"):
        contract.json(f"/v1/hosts/{source.host_id}/filesystem{suffix}", list_payload([]))
    fork_path = f"/v1/sessions/{source.session_id}/fork"
    contract.json(fork_path, fork.session_snapshot(), method="POST")
    contract.json(
        f"/v1/hosts/{source.host_id}/runners", {"runner_id": "fork-runner"}, method="POST"
    )
    start(page, source, profile)
    view = _view(page, "Chat A")
    expect(view.get_by_text("Later answer", exact=True)).to_be_visible()
    bubble = view.get_by_test_id("message-bubble").filter(has_text="Selected answer")
    if profile["phone"]:
        bubble.tap()
    else:
        bubble.hover()
    activate(bubble.get_by_test_id("fork-from-response"), profile)
    with page.expect_request(lambda request: request.url.endswith(fork_path)) as request:
        activate(page.get_by_test_id("fork-session-submit"), profile)
    assert request.value.post_data_json == {"up_to_item_id": "cutoff"}
    child = _view(page, "Chat B")
    expect(child.get_by_text("Selected answer", exact=True)).to_be_visible()
    expect(child.get_by_text("Later answer", exact=True)).to_have_count(0)
    assert source.event_posts == fork.event_posts == []
