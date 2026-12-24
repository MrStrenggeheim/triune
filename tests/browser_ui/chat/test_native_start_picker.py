"""Native picker display and creation payloads require only a browser."""

# Modified for Triune.

from __future__ import annotations

import json
import re
from typing import Any

import pytest
from playwright.sync_api import Page, Request, expect

from tests._helpers.picker_routes import OWN_AGENTS
from tests.browser_ui.chat._geometry_helpers import TOLERANCE, box
from tests.browser_ui.chat.session_contract import ChatSessionContract, model_option
from tests.browser_ui.chat.test_unified_workspace import _capture


def _open_picker(
    page: Page,
    chat: ChatSessionContract,
    harness: str,
    *,
    models: list[dict] | None = None,
    sdk_kimi: bool = False,
    second_harness: str | None = None,
) -> list[dict[str, Any]]:
    creates = _picker_routes(
        page, chat, harness, models=models, sdk_kimi=sdk_kimi, second_harness=second_harness
    )
    page.goto(chat.base_url)
    expect(page.get_by_test_id("new-chat-landing-input")).to_be_visible()
    return creates


def _picker_routes(
    page: Page,
    chat: ChatSessionContract,
    harness: str,
    *,
    models: list[dict] | None = None,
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
        re.compile(r"/v1/hosts/[^/]+/harnesses/[^/]+/model-options(?:\?.*)?$"),
        {"models": models or []},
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
        page.get_by_test_id("new-chat-landing-page-back").click()
        page.get_by_test_id(f"new-chat-landing-agent-config-ag_{harness}_browser").click()
        expect(chip).to_be_visible()

    picker.click()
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
    page.keyboard.press("Escape")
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


@pytest.mark.parametrize("width", [1440, 390])
@pytest.mark.parametrize("surface", ["new", "chat"])
def test_codex_speed_and_reasoning(
    page: Page,
    chat_session_contract: ChatSessionContract,
    surface: str,
    width: int,
    output_path: str,
    record_property,
) -> None:
    chat = chat_session_contract
    page.set_viewport_size({"width": width, "height": 844 if width == 390 else 1000})
    page.emulate_media(reduced_motion="reduce")
    primary = model_option("primary", display_name="Primary", is_default=True)
    primary.update(
        codex_service_tier_default="default",
        defaultReasoningEffort="medium",
        supportedReasoningEfforts=[
            {"reasoningEffort": level, "description": level.title()}
            for level in ("low", "medium", "high")
        ],
    )
    limited = model_option("limited", display_name="Limited")
    limited.update(supportedReasoningEfforts=primary["supportedReasoningEfforts"][:2])
    models = [primary, limited]
    chat.set_catalog(harness="codex-native", models=models, selected_model="primary")
    chat.update_session(labels={"omnigent.wrapper": "codex-native-ui"})
    chat.contract.json(f"/v1/sessions/{chat.session_id}/codex_goal", {"goal": None})
    if surface == "new":
        creates = _open_picker(page, chat, "codex-native", models=models)
        page.get_by_test_id("new-chat-landing-agent-select").click()
        prefix = "new-chat-landing"
    else:
        page.goto(chat.url)
        page.get_by_test_id("composer-config-gear").click()
        if width == 390:
            page.get_by_test_id("composer-agent-edit").click()
        prefix = "composer"

    footer = page.locator("[data-config-footer]")
    fast = footer.get_by_role("button", name="Fast", exact=True)
    standard = footer.get_by_role("button", name="Standard", exact=True)
    approval = footer.get_by_test_id(f"{prefix}-permission-chip")
    high = page.get_by_test_id(f"{prefix}-agent-effort-high")
    expect(fast).to_have_accessible_description("Fast increases usage")
    expect(standard).to_have_attribute("aria-pressed", "true")
    expect(approval).to_be_in_viewport()
    assert box(fast)["x"] + box(fast)["width"] <= box(approval)["x"] + TOLERANCE
    approval.click()
    options = page.get_by_test_id(f"{prefix}-permission-menu")
    expect(options).to_be_visible()
    _capture(page, output_path, "approvals")
    if surface == "new":
        options.get_by_role("menuitemradio", name="Ask for approval", exact=True).click()
        expect(approval).to_contain_text("Ask for approval")
        fast.click()
        expect(fast).to_have_attribute("aria-pressed", "true")
        page.get_by_test_id("new-chat-landing-agent-model-limited").click()
        expect(fast).to_have_count(0)
        expect(high).to_have_count(0)
        expect(page.get_by_test_id("new-chat-landing-agent-effort-low")).to_be_visible()
        page.get_by_test_id("new-chat-landing-agent-model-primary").click()
        expect(standard).to_have_attribute("aria-pressed", "true")
    else:
        expect(options.get_by_test_id("composer-permission-option-read-only")).to_be_visible()
        page.keyboard.press("Escape")
        expect(options).to_be_hidden()
        assert chat.session_patches == []

    high.click()
    expect(high).to_have_attribute("aria-checked", "true")
    fast.click()
    expect(fast).to_have_attribute("aria-pressed", "true")
    _capture(page, output_path, "fast-high")
    # A two-model catalog should end within one row of the next section.
    last = page.locator("[data-model-list]").get_by_role("menuitemcheckbox").last
    reasoning = page.locator('[data-config-column="reasoning"]')
    following = reasoning if width == 390 else footer
    bottom = box(last)["y"] + box(last)["height"]
    if width == 1440:
        final_effort = reasoning.get_by_role("menuitemcheckbox").last
        bottom = max(bottom, box(final_effort)["y"] + box(final_effort)["height"])
    gap = box(following)["y"] - bottom
    record_property(
        "compact", json.dumps({"gap": gap, "menu": box(page.locator("[data-config-columns]"))})
    )
    assert 0 <= gap <= box(last)["height"], gap
    if surface == "new":
        page.keyboard.press("Escape")
        page.get_by_test_id("new-chat-landing-input").fill("Inspect the repository")
        with page.expect_response(
            lambda response: (
                response.request.method == "POST" and response.url.endswith("/v1/sessions")
            )
        ):
            page.get_by_test_id("new-chat-landing-submit").click()
        assert len(creates) == 1
        assert creates[0]["codex_service_tier"] == "priority"
        assert creates[0]["reasoning_effort"] == "high"
        assert "on-request" in creates[0]["terminal_launch_args"]
    else:
        standard.click()
        expect(standard).to_have_attribute("aria-pressed", "true")
        assert chat.session_patches == [
            {"reasoning_effort": "high"},
            {"codex_service_tier": "priority"},
            {"codex_service_tier": "default"},
        ]


@pytest.mark.parametrize("surface", ["new", "chat"])
def test_native_picker_preserves_catalog_and_rejects_unapplied_effort(
    page: Page, chat_session_contract: ChatSessionContract, surface: str
) -> None:
    """Keep the supplied IDs through create, live PATCH, refusal and re-opening."""
    page.set_default_timeout(6_000)
    chat = chat_session_contract
    model_id = "Team/Ω+2@preview"
    future = "X-Deep@v2"
    model = model_option(model_id, display_name="Team Preview")
    levels = ["persistent", future, "off", "low"]
    model["supportedReasoningEfforts"] = [{"reasoningEffort": level} for level in levels]
    primary = model_option("primary", display_name="Primary", is_default=True)
    primary["supportedReasoningEfforts"] = [{"reasoningEffort": "low"}]
    models = [primary, model]
    chat.set_catalog(harness="codex-native", models=models, selected_model="primary")
    chat.update_session(labels={"omnigent.wrapper": "codex-native-ui"})
    chat.contract.json(f"/v1/sessions/{chat.session_id}/codex_goal", {"goal": None})
    session_path = f"/v1/sessions/{chat.session_id}"
    if surface == "new":
        creates = _open_picker(page, chat, "codex-native", models=models)
        trigger = page.get_by_test_id("new-chat-landing-agent-select")
    else:
        page.goto(chat.url)
        trigger = page.get_by_test_id("composer-config-gear")
        expect(trigger).to_be_visible()
        chat.wait_for_stream()

    trigger.click()
    rows = page.locator("[data-model-id]")
    expect(rows).to_have_text(["Primary", "Team Preview"])
    if surface == "chat":
        with page.expect_response(
            lambda response: response.request.method == "PATCH" and response.status == 200
        ):
            rows.last.click()
        chat.selected_model = model_id
        chat.emit(
            {
                "event": "session.model",
                "data": {
                    "type": "session.model",
                    "conversation_id": chat.session_id,
                    "model": model_id,
                },
            }
        )
    else:
        rows.last.click()
    efforts = page.locator("[data-effort-level]")
    expect(efforts).to_have_text(["persistent", future, "off", "Low"])
    if surface == "chat":
        with page.expect_response(
            lambda response: response.request.method == "PATCH" and response.status == 200
        ):
            efforts.first.click()
        expect(efforts.first).to_be_enabled()
    else:
        efforts.first.click()
    expect(efforts.first).to_have_attribute("aria-checked", "true")
    page.keyboard.press("Escape")
    expect(efforts.first).to_be_hidden()
    expect(trigger).to_contain_text("persistent")
    if surface == "new":
        page.reload()
        trigger.click()
        expect(efforts.first).to_have_attribute("aria-checked", "true")
        efforts.nth(1).click()
        page.keyboard.press("Escape")
        page.get_by_test_id("new-chat-landing-input").fill("Inspect the repository")
        with page.expect_response(
            lambda response: (
                response.request.method == "POST" and response.url.endswith("/v1/sessions")
            )
        ):
            page.get_by_test_id("new-chat-landing-submit").click()
        assert len(creates) == 1
        assert creates[0]["model_override"] == model_id
        assert creates[0]["reasoning_effort"] == future
        return

    assert chat.session_patches == [
        {"model_override": model_id},
        {"reasoning_effort": "persistent"},
    ]
    chat.contract.json(
        session_path,
        {"error": {"code": "invalid_input", "message": "synthetic runner log /tmp/private"}},
        method="PATCH",
        status=422,
    )
    trigger.click()
    with page.expect_response(
        lambda response: response.request.method == "PATCH" and response.status == 422
    ) as refusal:
        efforts.nth(1).click()
    assert refusal.value.request.post_data_json == {"reasoning_effort": future}
    expect(page.get_by_text("Choose a supported level", exact=False).first).to_be_visible()
    expect(page.get_by_text("synthetic runner log", exact=False)).to_have_count(0)
    expect(efforts.first).to_have_attribute("aria-checked", "true")
    page.reload()
    trigger.click()
    expect(rows.last).to_have_attribute("aria-checked", "true")
    expect(efforts.first).to_have_attribute("aria-checked", "true")


@pytest.mark.parametrize("staged", [False, True])
def test_codex_picker_switches_incompatible_effort_atomically(
    page: Page, chat_session_contract: ChatSessionContract, staged: bool
) -> None:
    page.set_default_timeout(6_000)
    chat = chat_session_contract
    primary = model_option("primary", is_default=True)
    primary["supportedReasoningEfforts"] = [{"reasoningEffort": "persistent"}]
    target = model_option("Team/Next+2")
    target["supportedReasoningEfforts"] = [{"reasoningEffort": "X-Deep@v2"}]
    chat.set_catalog(harness="codex-native", models=[primary, target], selected_model="primary")
    chat.update_session(
        labels={"omnigent.wrapper": "codex-native-ui"}, reasoning_effort="persistent"
    )
    chat.contract.json(f"/v1/sessions/{chat.session_id}/codex_goal", {"goal": None})
    page.goto(chat.url)
    trigger = page.get_by_test_id("composer-config-gear")
    expect(trigger).to_contain_text("persistent")
    with page.expect_response(
        lambda response: (
            response.request.method == "PATCH"
            and response.url.endswith(f"/v1/sessions/{chat.session_id}")
        )
    ):
        if staged:
            page.get_by_label("Message the agent", exact=True).focus()
            page.keyboard.press("Control+Alt+m")
            page.keyboard.press("Control+Alt+e")
            page.keyboard.press("Enter")
        else:
            trigger.click()
            page.locator('[data-model-id="Team/Next+2"]').click()
    assert chat.session_patches == [
        {"model_override": "Team/Next+2", "reasoning_effort": "X-Deep@v2" if staged else "default"}
    ]


def test_editor_cannot_change_codex_speed_or_permissions(
    page: Page, chat_session_contract: ChatSessionContract
) -> None:
    chat = chat_session_contract
    model = model_option("primary", display_name="Primary", is_default=True)
    model["codex_service_tier_default"] = "default"
    chat.set_catalog(harness="codex-native", models=[model], selected_model="primary")
    chat.update_session(permission_level=2, labels={"omnigent.wrapper": "codex-native-ui"})
    chat.contract.json(f"/v1/sessions/{chat.session_id}/codex_goal", {"goal": None})
    page.goto(chat.url)
    page.get_by_test_id("composer-config-gear").click()
    expect(page.get_by_test_id("composer-agent-models")).to_be_visible()
    expect(page.get_by_test_id("composer-permission-chip")).to_be_disabled()
    expect(page.get_by_role("group", name="Speed")).to_have_count(0)
    assert chat.session_patches == []


def test_native_picker_hides_sdk_kimi(
    page: Page, chat_session_contract: ChatSessionContract
) -> None:
    _open_picker(page, chat_session_contract, "kimi-native", sdk_kimi=True)
    page.get_by_test_id("new-chat-landing-agent-select").click()
    expect(page.get_by_test_id("new-chat-landing-agent-ag_kimi-native_browser")).to_be_visible()
    expect(page.get_by_test_id("new-chat-landing-harness-more")).to_have_count(0)
    expect(page.get_by_test_id("new-chat-landing-agent-ag_kimi_sdk")).to_have_count(0)
    expect(page.locator("[data-harness-menu-row]")).to_have_count(1)
