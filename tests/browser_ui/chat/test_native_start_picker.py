"""Native picker display and creation payloads require only a browser."""

# Modified for Triune.

from __future__ import annotations

import json
import re
from typing import Any

import pytest
from playwright.sync_api import Page, Request, expect

from tests._helpers.picker_routes import OWN_AGENTS
from tests.browser_ui.chat.session_contract import ChatSessionContract


def _open_picker(
    page: Page,
    chat: ChatSessionContract,
    harness: str,
    *,
    sdk_kimi: bool = False,
    second_harness: str | None = None,
) -> list[dict[str, Any]]:
    harnesses = [harness, second_harness] if second_harness else [harness]
    agents = [
        {
            "id": f"ag_{name}_browser",
            "name": f"{name}-ui",
            "display_name": f"{name}-ui",
            "harness": name,
            "skills": [],
        }
        for name in harnesses
    ]
    if sdk_kimi:
        agents.append(
            {
                "id": "ag_kimi_sdk",
                "name": "kimi",
                "display_name": "Kimi",
                "harness": "kimi",
                "skills": [],
            }
        )
    contract = chat.contract
    contract.json("/v1/agents", {"data": agents})
    contract.json(OWN_AGENTS, {"data": []})
    contract.json("/v1/sessions", {"data": []})
    contract.json("/v1/skills", {"skills": []})
    contract.json(
        "/v1/hosts",
        {
            "hosts": [
                {
                    "host_id": chat.host_id,
                    "name": "browser-host",
                    "owner": "browser",
                    "status": "online",
                    "configured_harnesses": dict.fromkeys(harnesses, True),
                }
            ]
        },
    )
    contract.json(
        re.compile(r"/v1/hosts/[^/]+/harnesses/[^/]+/model-options(?:\?.*)?$"), {"models": []}
    )
    contract.json(
        re.compile(r"/v1/sandbox-providers/[^/]+/harnesses/[^/]+/model-options(?:\?.*)?$"),
        {
            "configured": False,
            "status": "unconfigured",
            "models": [],
            "configuration_revision": None,
            "provider_label": None,
            "default_model": None,
        },
    )
    contract.json(f"/v1/hosts/{chat.host_id}/worktrees", {"data": []})
    creates: list[dict[str, Any]] = []

    def create(request: Request) -> dict[str, str]:
        creates.append(request.post_data_json)
        return {"id": chat.session_id}

    contract.json("/v1/sessions", create, method="POST")
    recent = json.dumps({chat.host_id: ["/work/repo"]})
    page.add_init_script(
        f"localStorage.setItem('omnigent:recent-workspaces', JSON.stringify({recent}))"
    )
    page.goto(chat.base_url)
    expect(page.get_by_test_id("new-chat-landing-input")).to_be_visible()
    return creates


@pytest.mark.parametrize(
    ("harness", "label"),
    [
        ("pi-native", "Pi"),
        ("antigravity-native", "Antigravity"),
        ("opencode-native", "OpenCode"),
        ("kimi-native", "Kimi"),
    ],
)
def test_native_picker_label_and_wrapper_payload(
    page: Page, chat_session_contract: ChatSessionContract, harness: str, label: str
) -> None:
    chat = chat_session_contract
    creates = _open_picker(page, chat, harness)
    chip = page.get_by_test_id("new-chat-landing-agent-select")
    expect(chip).to_have_attribute("aria-label", re.compile(label))
    expect(chip).not_to_have_attribute("aria-label", re.compile("native"))
    page.get_by_test_id("new-chat-landing-input").fill("explore the repo")
    with page.expect_response(
        lambda response: (
            response.request.method == "POST" and response.url.endswith("/v1/sessions")
        )
    ):
        page.get_by_test_id("new-chat-landing-submit").click()
    assert len(creates) == 1
    body = creates[0]
    assert body["agent_id"] == f"ag_{harness}_browser", body
    assert body["host_id"] == chat.host_id, body
    assert body["workspace"] == "/work/repo", body
    assert body.get("labels") == {
        "omnigent.ui": "terminal",
        "omnigent.wrapper": f"{harness}-ui",
        "omnigent.client_create_token": body["labels"]["omnigent.client_create_token"],
        "omnigent.composer_context.v1.0": (
            '{"version":1,"working_directory":{"path":"/work/repo"},"worktree":{"mode":"none"}}'
        ),
    }, body
    assert re.fullmatch(r"[0-9a-f]{32}", body["labels"]["omnigent.client_create_token"])


@pytest.mark.parametrize("width", [390, 1280])
def test_native_approvals_follow_the_harness_through_launch(
    page: Page, chat_session_contract: ChatSessionContract, width: int
) -> None:
    page.set_viewport_size({"width": width, "height": 850})
    chat = chat_session_contract
    creates = _open_picker(page, chat, "claude-native", second_harness="codex-native")
    picker = page.get_by_test_id("new-chat-landing-agent-select")
    chip = page.get_by_test_id("new-chat-landing-permission-chip")
    menu = page.get_by_test_id("new-chat-landing-permission-menu")

    def switch_to(harness: str) -> None:
        picker.click()
        page.get_by_test_id(f"new-chat-landing-agent-ag_{harness}_browser").click()
        # A configurable row can open a submenu alongside the root menu.
        for _ in range(2):
            if picker.get_attribute("aria-expanded") == "true":
                page.keyboard.press("Escape")
        expect(picker).to_have_attribute("aria-expanded", "false")
        expect(page.get_by_role("menu")).to_have_count(0)

    chip.click()
    page.get_by_role("menuitemradio", name="Plan", exact=True).click()
    expect(menu).to_have_count(0)
    switch_to("codex-native")
    chip.click()
    expect(menu).to_be_visible()
    expect(page.get_by_role("menuitemradio", name="Plan", exact=True)).to_have_count(0)
    page.get_by_role("menuitemradio", name="Bypass approvals & sandbox").click()
    expect(chip).to_have_accessible_name("Permission mode: Bypass approvals & sandbox")
    expect(menu).to_have_count(0)
    chip.click()
    expect(menu).to_be_visible()
    page.get_by_role("menuitemradio", name="Ask for approval").click()
    expect(menu).to_have_count(0)
    switch_to("claude-native")
    expect(chip).to_have_accessible_name("Permission mode: Plan")
    switch_to("codex-native")
    expect(chip).to_have_accessible_name("Permission mode: Ask for approval")
    chip.click()
    expect(page.get_by_role("menuitemradio", name="Ask for approval")).to_have_attribute(
        "aria-checked", "true"
    )
    page.keyboard.press("Escape")
    expect(menu).to_have_count(0)
    page.get_by_test_id("new-chat-landing-input").fill("Inspect the repository")
    with page.expect_response(
        lambda response: (
            response.request.method == "POST" and response.url.endswith("/v1/sessions")
        )
    ):
        page.get_by_test_id("new-chat-landing-submit").click()
    assert len(creates) == 1
    body = creates[0]
    assert body["agent_id"] == "ag_codex-native_browser"
    assert body["host_id"] == chat.host_id
    assert body["labels"]["omnigent.wrapper"] == "codex-native-ui"
    assert "omnigent.codex_native.bypass_sandbox" not in body["labels"]
    assert body["terminal_launch_args"] == [
        "--sandbox",
        "workspace-write",
        "--ask-for-approval",
        "on-request",
        "-c",
        'approvals_reviewer="user"',
    ]


def test_native_picker_hides_sdk_kimi(
    page: Page, chat_session_contract: ChatSessionContract
) -> None:
    _open_picker(page, chat_session_contract, "kimi-native", sdk_kimi=True)
    page.get_by_test_id("new-chat-landing-agent-select").click()
    expect(page.get_by_test_id("new-chat-landing-agent-ag_kimi-native_browser")).to_be_visible()
    expect(page.get_by_test_id("new-chat-landing-harness-more")).to_have_count(0)
    expect(page.get_by_test_id("new-chat-landing-agent-ag_kimi_sdk")).to_have_count(0)
    expect(page.locator("[data-harness-menu-row]")).to_have_count(1)
