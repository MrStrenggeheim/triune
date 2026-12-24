# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
# Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
"""Finder and manual shells belong to the New Session workspace."""

import re

import pytest
from playwright.sync_api import Page, Request, Route, expect

from tests._helpers.picker_routes import OWN_AGENTS
from tests.browser_ui.chat.session_contract import list_payload
from tests.browser_ui.chat.test_iteration6 import _chat_layout, _landing_routes, _navigation
from tests.browser_ui.chat.test_unified_workspace import (
    WorkspaceJourney,
    _admission_payload,
    _open,
    _view,
)
from tests.browser_ui.chat.test_unified_workspace import browser_errors as browser_errors
from tests.browser_ui.chat.test_unified_workspace import workspace_journey as workspace_journey


@pytest.mark.timeout(60)
@pytest.mark.parametrize("resource", ["Finder", "Terminal"])
@pytest.mark.parametrize("selected", [False, True], ids=["picker", "selected"])
def test_new_session_resources(
    page: Page,
    workspace_journey: WorkspaceJourney,
    browser_errors: list[str],
    resource: str,
    selected: bool,
) -> None:
    old, created = workspace_journey.chats
    contract = old.contract
    workspace = workspace_journey.workspace
    prior = {**workspace, "id": "prior-files", "root": "/prior"}
    old.update_session(workspace=prior["root"])
    created.set_items([])
    _landing_routes(contract, workspace_journey)
    contract.json(OWN_AGENTS, list_payload([]))
    contract.json("/v1/skills", {"skills": []})
    contract.json(
        "/v1/info",
        {
            "single_user": True,
            "accounts_enabled": False,
            "needs_setup": False,
            "durable_host_initial_input": True,
        },
    )
    api = "/v1/workbench-workspaces"
    contract.json(api, list_payload([prior]))
    contract.json(api, workspace, method="POST")
    contract.json(
        f"{api}/resolve",
        lambda req: prior if req.post_data_json["session_id"] == old.session_id else workspace,
        method="POST",
    )
    sessions = [old]
    contract.json("/v1/sessions", lambda _: list_payload([s.session_snapshot() for s in sessions]))
    sends = []

    def create(route: Route) -> None:
        if route.request.method != "POST":
            route.fallback()
            return
        payload = _admission_payload(route)
        sends.append(payload)
        sessions.append(created)
        created.update_session(
            pending_inputs=[
                {
                    "pending_id": "queued",
                    "item_id": "first-input",
                    "position": 0,
                    "content": payload["initial_input"]["data"]["content"],
                }
            ]
        )
        route.fulfill(json={"id": created.session_id, "initial_input_id": "first-input"})

    contract.route(contract._matcher("/v1/sessions"), create)
    if selected:
        page.add_init_script("""localStorage.setItem('omnigent:recent-workspaces',
          JSON.stringify({'browser-chat-host': ['/workspace']}));""")
    page.set_viewport_size({"width": 1440, "height": 1000})
    page.goto(old.url)
    expect(_view(page, "Chat A").get_by_label("Message the agent")).to_be_visible()
    _navigation(page).get_by_test_id("new-chat-button").click()
    landing = page.locator('[data-testid="new-chat-landing-input"]:visible')
    prompt = f"Keep my {resource}"
    landing.fill(prompt)
    chip = page.get_by_test_id("new-chat-landing-workspace-chip")
    expected_path = "/workspace" if selected else "Choose path"
    expect(chip).to_have_accessible_name(re.compile(f":{expected_path}$"))
    requests: list[Request] = []
    page.on("request", lambda request: requests.append(request))
    _open(page, resource)
    old_tab = page.get_by_role("tab", name="Chat A", exact=True)
    picker = page.get_by_role("dialog", name="Select workspace", exact=True)
    if not selected:
        expect(picker).to_be_visible()
        expect(old_tab).to_have_count(0)
        assert not any(
            req.method == "POST" and (api in req.url or req.url.endswith("/terminals"))
            for req in requests
        )
        picker.get_by_role("button", name="Cancel", exact=True).click()
        expect(picker).to_have_count(0)
        expect(landing).to_have_value(prompt)
        return

    title = "Finder" if resource == "Finder" else "shell · fixture"
    panel = _view(page, title)
    if resource == "Finder":
        expect(panel.get_by_text("notes.py", exact=True)).to_be_visible()
    else:
        expect(panel.locator(".xterm")).to_be_visible(timeout=30_000)
    expect(picker).to_have_count(0)
    expect(old_tab).to_have_count(0)
    posts = [req for req in requests if req.method == "POST"]
    assert not any(f"{api}/resolve" in req.url or prior["id"] in req.url for req in requests)
    assert [req.post_data_json for req in posts if req.url.endswith(api)] == [
        {"host_id": created.host_id, "root": workspace["root"]}
    ]
    terminals = [req.url for req in posts if req.url.endswith("/terminals")]
    assert terminals == (
        [f"{contract.base_url}{api}/{workspace['id']}/terminals"] if resource == "Terminal" else []
    )
    page.get_by_role("tab", name=re.compile(r"^New (chat|session)$", re.I)).click()
    expect(landing).to_have_value(prompt)
    page.locator('[data-testid="new-chat-landing-submit"]:visible').click()
    expect(page).to_have_url(created.url)
    bubble = _view(page, "Chat B").locator('[data-role="user"]')
    expect(bubble.get_by_text(prompt, exact=True)).to_be_visible()
    assert [(s["host_id"], s["workspace"]) for s in sends] == [
        (created.host_id, workspace["root"])
    ]
    expect(old_tab).to_have_count(0)
    tab = page.get_by_role("tab", name=title, exact=True)
    expect(tab).to_be_visible()
    views = _chat_layout(page, created.session_id)["views"]
    kind = "files" if resource == "Finder" else "terminal"
    (saved,) = [view["resource"] for view in views if view["kind"] == kind]
    assert saved["workspace"]["id"] == workspace["id"]
    assert saved.get("conversationId") != old.session_id
    if resource == "Terminal":
        assert saved["terminalId"] == "manual-shell"
    tab.click()
    expect(panel).to_be_visible()
    assert browser_errors == []
