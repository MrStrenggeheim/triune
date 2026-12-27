# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
# Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
"""One popup chooses the account, agent, model, reasoning, speed and permissions."""

import re
from typing import NamedTuple

import pytest
from playwright.sync_api import Locator, Page, Request, expect

from tests._helpers.picker_routes import OWN_AGENTS
from tests.browser_ui.chat._geometry_helpers import leave_tooltip
from tests.browser_ui.chat.session_contract import ChatSessionContract, list_payload, model_option
from tests.browser_ui.chat.test_account_profiles import _account_path, _host
from tests.browser_ui.chat.test_account_profiles import preview_appearance as preview_appearance
from tests.browser_ui.chat.test_harness_settings_journeys import _activate
from tests.browser_ui.chat.test_native_start_picker import _picker_routes
from tests.browser_ui.chat.test_unified_workspace import _capture

pytestmark = pytest.mark.timeout(90)

CLAUDE = "claude-native"
CODEX = "codex-native"
UNI = {"id": "a" * 32, "name": "Uni", "signed_in": True}
TEAM = {"id": "b" * 32, "name": "Team", "signed_in": False}
LAB = {"id": "c" * 32, "name": "Lab", "signed_in": True}


class Subscription(NamedTuple):
    id: str
    harness: str
    name: str
    account_id: str | None
    preferred: bool = False


SUBSCRIPTIONS = [
    Subscription("1" * 32, CLAUDE, "Personal", None, preferred=True),
    Subscription("2" * 32, CLAUDE, "Uni", UNI["id"]),
    Subscription("3" * 32, CLAUDE, "Team", TEAM["id"]),
    Subscription("4" * 32, CODEX, "Studio", None, preferred=True),
    Subscription("5" * 32, CODEX, "Lab", LAB["id"]),
]
STUDIO = SUBSCRIPTIONS[3].id
REVIEWER = {
    "harness": CODEX,
    "account": STUDIO,
    "model": "gpt-5.5",
    "effort": "high",
    "speed": "priority",
    "approval": "ask-for-approval",
}


def _agent(agent_id: str, name: str, harness: str, **fields: object) -> dict:
    return {"id": agent_id, "name": name, "harness": harness, "skills": [], **fields}


def _codex_model(model_id: str, name: str, *, is_default: bool = False) -> dict:
    return {
        **model_option(model_id, display_name=name, is_default=is_default),
        "codex_service_tier_default": "default",
        "defaultReasoningEffort": "medium",
        "supportedReasoningEfforts": [
            {"reasoningEffort": level, "description": level.title()}
            for level in ("low", "medium", "high")
        ],
    }


MODELS = {
    CLAUDE: [
        model_option("opus", display_name="Opus", is_default=True),
        model_option("sonnet", display_name="Sonnet"),
    ],
    CODEX: [
        _codex_model("gpt-5.5", "GPT-5.5", is_default=True),
        _codex_model("gpt-5.5-mini", "GPT-5.5 mini"),
    ],
}


def _targets(page: Page, chat: ChatSessionContract) -> tuple[dict, list[dict]]:
    """Two harnesses with several subscriptions, one missing harness and two agents."""
    contract = chat.contract
    chat.harness = CLAUDE
    creates = _picker_routes(page, chat, CLAUDE)
    contract.json(
        "/v1/info",
        {
            "single_user": True,
            "agent_install": True,
            "agent_detail": True,
            "agent_config_edit": True,
            "features": {"custom_agents_settings_ui": True, "automations_v2": True},
        },
    )
    contract.json(
        "/v1/agents",
        list_payload(
            [
                _agent("ag_claude", "claude-native-ui", CLAUDE, builtin=True),
                _agent("ag_codex", "codex-native-ui", CODEX, builtin=True),
                _agent("ag_pi", "pi-native-ui", "pi-native", builtin=True),
            ]
        ),
    )
    contract.json(
        OWN_AGENTS,
        list_payload(
            [
                _agent("ag_reviewer", "reviewer", "claude-sdk", builtin=False),
                _agent("ag_writer", "release-notes", "claude-sdk", builtin=False),
            ]
        ),
    )
    host = _host(chat.host_id, "Studio", CLAUDE, CODEX, "claude-sdk", supports_accounts=True)
    host["configured_harnesses"]["pi-native"] = "binary-missing"
    contract.json("/v1/hosts", {"hosts": [host]})
    contract.json(
        "/v1/harness-identities",
        {
            "identities": [
                {
                    "id": item.id,
                    "harness": item.harness,
                    "name": item.name,
                    "preferred": item.preferred,
                    "profiles": [{"host_id": chat.host_id, "account_id": item.account_id}],
                }
                for item in SUBSCRIPTIONS
            ]
        },
    )
    contract.json(_account_path(chat.host_id, CLAUDE), {"accounts": [UNI, TEAM]})
    contract.json(_account_path(chat.host_id, CODEX), {"accounts": [LAB]})
    for harness, options in MODELS.items():
        contract.json(
            f"/v1/hosts/{chat.host_id}/harnesses/{harness}/model-options",
            {"models": options, "routable_models": []},
        )
    chat.models = MODELS[CLAUDE]
    chat.selected_model = "opus"
    defaults: dict = {"new_chats": {}, "agents": {"ag_reviewer": REVIEWER}}
    contract.json("/v1/execution-defaults", lambda _: defaults)

    def save(request: Request) -> dict:
        body = request.post_data_json
        defaults.setdefault("saves", []).append(body)
        if body.get("agent_id"):
            defaults["agents"][body["agent_id"]] = body["defaults"]
        else:
            defaults["new_chats"] = body["defaults"]
        return {key: defaults[key] for key in ("new_chats", "agents")}

    contract.json("/v1/execution-defaults", save, method="PUT")
    return defaults, creates


def _rows(page: Page) -> Locator:
    return page.locator("[role=menuitemcheckbox][data-agent-id]")


def _row(page: Page, agent_id: str, account_id: str = "default") -> Locator:
    return page.locator(f'[data-agent-id="{agent_id}"][data-account-id="{account_id}"]')


def _open_accounts(page: Page, prefix: str, touch: bool) -> None:
    """Phones show the account list on its own page of the same popup."""
    if touch:
        page.get_by_test_id(f"{prefix}-accounts-trigger").tap()
    expect(_rows(page).first).to_be_visible()


def _assert_target_list(page: Page) -> None:
    """Accounts carry their harness icon and come before the configured agents."""
    rows = _rows(page)
    expect(rows).to_have_count(7)
    expect(_row(page, "ag_pi")).to_have_count(0)
    listed = rows.evaluate_all(
        "rows => rows.map(row => [row.dataset.agentId, row.dataset.accountId,"
        " row.querySelector('[data-harness-icon]')?.dataset.harnessIcon])"
    )
    assert listed == [
        ["ag_claude", "default", "claude"],
        ["ag_claude", UNI["id"], "claude"],
        ["ag_claude", TEAM["id"], "claude"],
        ["ag_codex", "default", "codex"],
        ["ag_codex", LAB["id"], "codex"],
        *listed[5:],
    ]
    assert {agent for agent, *_ in listed[5:]} == {"ag_reviewer", "ag_writer"}
    team = _row(page, "ag_claude", TEAM["id"])
    expect(team).to_contain_text("Signed out")
    expect(team).to_have_attribute("aria-disabled", "true")
    boxes = [row.bounding_box() for row in rows.all()]
    assert len({round(item["x"]) for item in boxes if item}) == 1
    assert page.evaluate("document.documentElement.scrollWidth <= innerWidth")


def test_new_chat_uses_one_popup(
    page: Page,
    chat_session_contract: ChatSessionContract,
    preview_appearance: bool,
    output_path: str,
) -> None:
    chat = chat_session_contract
    touch = preview_appearance
    _, creates = _targets(page, chat)
    page.goto(chat.base_url)
    picker = page.get_by_test_id("new-chat-landing-agent-select")
    expect(picker).to_have_accessible_name(re.compile("Personal"))
    _activate(picker, touch)
    if touch:
        _capture(page, output_path, "new-chat-settings")
    _open_accounts(page, "new-chat-landing", touch)
    expect(page.get_by_role("menu")).to_have_count(1)
    _assert_target_list(page)
    expect(_row(page, "ag_claude")).to_have_attribute("aria-checked", "true")
    expect(page.get_by_role("menuitem", name="Manage accounts")).to_be_visible()
    _capture(page, output_path, "new-chat-accounts")

    # Another harness needs one pick, and the models follow it.
    _activate(_row(page, "ag_codex", LAB["id"]), touch)
    models = page.get_by_test_id("new-chat-landing-agent-models")
    expect(models.locator('[data-model-id="gpt-5.5"]')).to_be_visible()
    expect(models.locator('[data-model-id="opus"]')).to_have_count(0)
    expect(page.get_by_test_id("codex-service-tier-fast")).to_have_count(0)
    _capture(page, output_path, "new-chat-other-harness")

    # An agent brings its own account, model, reasoning, speed and permissions.
    _open_accounts(page, "new-chat-landing", touch)
    _activate(_row(page, "ag_reviewer"), touch)
    expect(models.locator('[data-model-id="gpt-5.5"]')).to_have_attribute("aria-checked", "true")
    expect(page.locator('[data-effort-level="high"]')).to_have_attribute("aria-checked", "true")
    expect(page.get_by_test_id("codex-service-tier-fast")).to_have_attribute(
        "aria-pressed", "true"
    )
    expect(page.get_by_test_id("new-chat-landing-permission-chip")).to_have_accessible_name(
        "Permission mode: Ask for approval"
    )
    expect(picker).to_have_text(re.compile("^Reviewer · GPT-5.5 ?High$"))
    _capture(page, output_path, "new-chat-agent")
    page.keyboard.press("Escape")
    expect(picker).to_have_attribute("aria-expanded", "false")

    page.get_by_test_id("new-chat-landing-input").fill("Review the open changes")
    _activate(page.get_by_test_id("new-chat-landing-submit"), touch)
    expect(page).to_have_url(chat.url)
    assert len(creates) == 1
    assert creates[0]["agent_id"] == "ag_reviewer"
    expected = {
        "harness_override": CODEX,
        "harness_account_id": None,
        "model_override": "gpt-5.5",
        "reasoning_effort": "high",
        "codex_service_tier": "priority",
    }
    assert {key: creates[0].get(key) for key in expected} == expected


def test_open_chat_switches_or_forks_from_the_same_list(
    page: Page,
    chat_session_contract: ChatSessionContract,
    preview_appearance: bool,
    output_path: str,
) -> None:
    chat = chat_session_contract
    contract = chat.contract
    touch = preview_appearance
    _targets(page, chat)
    chat.agent_id = "ag_claude"
    chat.update_session(
        title="Release review",
        agent_name="claude-native-ui",
        labels={"omnigent.wrapper": "claude-code-native-ui", "omnigent.ui": "terminal"},
    )
    chat.seed_transcript(1)
    contract.json("/v1/sessions", lambda _: list_payload([chat.session_snapshot()]))
    binding: dict = {"harness_account_id": UNI["id"]}
    api = f"/v1/sessions/{chat.session_id}"
    contract.json(f"{api}/harness-account", lambda _: binding)
    contract.json(f"{api}/codex_goal", {"goal": None})
    contract.json(f"/v1/hosts/{chat.host_id}/filesystem", {"available": True, **list_payload([])})
    switches: list[dict] = []

    def switch(request: Request) -> dict:
        body = request.post_data_json
        switches.append(body)
        binding["harness_account_id"] = body["harness_account_id"]
        chat.agent_id = body["agent_id"]
        harness = CODEX if chat.agent_id == "ag_codex" else CLAUDE
        chat.set_catalog(
            harness=harness,
            models=MODELS[harness],
            selected_model="gpt-5.5" if harness == CODEX else "opus",
        )
        wrapper = "codex-native-ui" if harness == CODEX else "claude-code-native-ui"
        chat.update_session(
            agent_name=f"{harness}-ui",
            labels={"omnigent.wrapper": wrapper, "omnigent.ui": "terminal"},
        )
        return {
            "status": "ready",
            "session_id": chat.session_id,
            "agent_id": body["agent_id"],
        }

    contract.json(f"{api}/switch-agent", switch, method="POST")
    page.goto(chat.url)
    chat.wait_for_stream()
    composer = page.get_by_label("Message the agent", exact=True)
    draft = "Keep this unsent draft when switching back"
    composer.fill(draft)

    def open_list() -> None:
        _activate(page.get_by_test_id("composer-config-gear"), touch)
        if touch:
            page.get_by_test_id("composer-agent-edit").tap()
        _open_accounts(page, "chat", touch)

    open_list()
    _assert_target_list(page)
    expect(_row(page, "ag_claude", UNI["id"])).to_have_attribute("aria-checked", "true")
    # Only an agent needs a new chat. The other built-in harness switches in place.
    expect(_row(page, "ag_reviewer")).to_contain_text("Fork…")
    expect(_row(page, "ag_codex", LAB["id"])).not_to_contain_text("Fork")
    _capture(page, output_path, "open-chat-accounts")
    with page.expect_response(re.compile("/switch-agent$")):
        _activate(_row(page, "ag_codex", LAB["id"]), touch)
    assert switches == [{"agent_id": "ag_codex", "harness_account_id": LAB["id"]}]
    if page.get_by_role("menu").count():
        page.keyboard.press("Escape")
        expect(page.get_by_role("menu")).to_have_count(0)

    open_list()
    expect(_row(page, "ag_codex", LAB["id"])).to_have_attribute("aria-checked", "true")
    expect(page.locator('[data-model-id="opus"]')).to_have_count(0)
    _capture(page, output_path, "open-chat-switched")
    expect(composer).to_have_value(draft)
    with page.expect_response(re.compile("/switch-agent$")):
        _activate(_row(page, "ag_claude", UNI["id"]), touch)
    if page.get_by_role("menu").count():
        page.keyboard.press("Escape")
        expect(page.get_by_role("menu")).to_have_count(0)
    open_list()
    expect(_row(page, "ag_claude", UNI["id"])).to_have_attribute("aria-checked", "true")
    expect(page.locator('[data-model-id="gpt-5.5"]')).to_have_count(0)
    expect(composer).to_have_value(draft)
    assert switches[1] == {"agent_id": "ag_claude", "harness_account_id": UNI["id"]}
    _activate(_row(page, "ag_writer"), touch)
    dialog = page.get_by_test_id("fork-session-dialog")
    expect(dialog).to_be_visible()
    expect(dialog.get_by_test_id("fork-session-agent-select")).to_contain_text("Release-notes")
    _capture(page, output_path, "open-chat-fork")
    assert len(switches) == 2


def test_automation_inherits_and_overrides_agent_choices(
    page: Page,
    chat_session_contract: ChatSessionContract,
    preview_appearance: bool,
    output_path: str,
) -> None:
    chat = chat_session_contract
    contract = chat.contract
    touch = preview_appearance
    _targets(page, chat)
    contract.json("/v1/scheduled-tasks", {"scheduled_tasks": []})
    saved: list[dict] = []

    def create(request: Request) -> dict:
        saved.append(request.post_data_json)
        return {"id": "task-new", "state": "active", **request.post_data_json}

    contract.json("/v1/scheduled-tasks", create, method="POST")
    page.goto(f"{chat.base_url}/tasks")
    _activate(page.get_by_test_id("new-task-button").first, touch)
    dialog = page.get_by_test_id("create-scheduled-task-dialog")
    dialog.get_by_test_id("task-name-input").fill("Nightly review")
    dialog.get_by_test_id("task-prompt-input").fill("Review the open changes")
    trigger = dialog.get_by_test_id("execution-defaults-trigger")
    _activate(trigger, touch)
    _open_accounts(page, "execution-defaults", touch)
    reviewer = _row(page, "ag_reviewer")
    expect(reviewer).to_contain_text("Studio")
    expect(reviewer.locator('[data-harness-icon="codex"]')).to_be_visible()
    _capture(page, output_path, "automation-accounts")
    _activate(reviewer, touch)
    expect(trigger).to_contain_text("Reviewer")
    expect(trigger.locator('[data-harness-icon="codex"]')).to_be_attached()
    source = page.get_by_test_id("execution-defaults-model-source")
    expect(source).to_have_text("Inherit (GPT-5.5)")
    expect(source).to_have_attribute("aria-checked", "true")
    _capture(page, output_path, "automation-inherits")
    _activate(page.locator('[data-model-id="gpt-5.5-mini"]'), touch)
    _activate(page.locator('[data-effort-level="low"]'), touch)
    page.keyboard.press("Escape")
    expect(dialog).to_be_visible()
    expect(trigger).to_contain_text("GPT-5.5 mini")
    _capture(page, output_path, "automation-dialog")
    _activate(dialog.get_by_test_id("create-scheduled-task-submit"), touch)
    expect(dialog).to_be_hidden()
    assert saved[0]["agent_id"] == "ag_reviewer"
    # Speed belonged to the inherited model. Everything else still follows the agent.
    assert saved[0]["execution_overrides"] == {
        "model": "gpt-5.5-mini",
        "effort": "low",
        "speed": None,
    }
    assert "confirm_broader_permissions" not in saved[0]


def _check_review_layout(review: Locator) -> None:
    for density in ("compact", "comfortable"):
        review.evaluate("(el,d) => document.documentElement.dataset.listDensity=d", density)
        button = review.get_by_role("button", name="Allow and save")
        button.scroll_into_view_if_needed()
        button.focus()
        expect(button).to_be_focused()
        expect(button).to_be_in_viewport()
        assert review.evaluate("el => el.scrollWidth <= el.clientWidth")


def test_automation_refreshes_review_after_other_tab_changes_defaults(
    page: Page,
    chat_session_contract: ChatSessionContract,
    preview_appearance: bool,
    output_path: str,
) -> None:
    chat = chat_session_contract
    contract = chat.contract
    defaults, _ = _targets(page, chat)
    defaults["agents"]["ag_claude"] = {"approval": "acceptEdits"}
    contract.json("/v1/scheduled-tasks", {"scheduled_tasks": []})
    sent: list[dict] = []

    def challenge(request: Request) -> dict:
        sent.append(request.post_data_json)
        mode = defaults["agents"]["ag_claude"]["approval"]
        return {
            "error": {
                "code": "permission_confirmation_required",
                "message": "Review permissions.",
                "review": {
                    "revision": ("a" if mode == "acceptEdits" else "b") * 64,
                    "agent": "Reviewer",
                    "agent_version": 2,
                    "harness": CLAUDE,
                    "approval": mode,
                    "account": "Personal",
                    "execution_target": "connected_host",
                    "host_id": chat.host_id,
                    "workspace": "/repo",
                    "additional_workspace_roots": ["/shared/" + "a" * 100],
                },
            }
        }

    contract.json("/v1/scheduled-tasks", challenge, method="POST", status=409)
    page.goto(f"{chat.base_url}/tasks")
    touch = preview_appearance
    _activate(page.get_by_test_id("new-task-button").first, touch)
    editor = page.get_by_test_id("create-scheduled-task-dialog")
    editor.get_by_test_id("task-name-input").fill("Nightly review")
    editor.get_by_test_id("task-prompt-input").fill("Keep this draft")
    _activate(editor.get_by_test_id("create-scheduled-task-submit"), touch)
    review = page.get_by_role("dialog", name="Allow broader permissions?")
    expect(review).to_contain_text("Accept edits")
    _check_review_layout(review)
    _capture(page, output_path, "initial-review")
    other = page.context.new_page()
    other.goto(f"{chat.base_url}/tasks")
    other.evaluate("""() => fetch('/v1/execution-defaults', {
        method: 'PUT', headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({
            agent_id: 'ag_claude', defaults: {approval: 'bypassPermissions'},
            confirm_broader_permissions: true
        })
    })""")
    other.close()
    page.bring_to_front()
    _activate(review.get_by_role("button", name="Allow and save"), touch)
    expect(review).to_contain_text("Bypass permissions")
    expect(review.get_by_role("alert")).to_be_visible()
    expect(review).to_contain_text("Personal")
    expect(review).to_contain_text("Studio")
    expect(review).to_contain_text("/shared/")
    _check_review_layout(review)
    _capture(page, output_path, "refreshed-review")
    if touch:
        page.set_viewport_size({"width": 320, "height": 568})
        _check_review_layout(review)
    assert len(sent) == 2
    assert "confirm_broader_permissions" not in sent[0]
    assert sent[1] == {
        **sent[0],
        "confirm_broader_permissions": True,
        "permission_revision": "a" * 64,
    }
    page.keyboard.press("Escape")
    expect(review).to_be_hidden()
    expect(editor.get_by_test_id("task-prompt-input")).to_have_value("Keep this draft")


def test_settings_save_defaults_for_new_chats_and_agents(
    page: Page,
    chat_session_contract: ChatSessionContract,
    preview_appearance: bool,
    output_path: str,
) -> None:
    chat = chat_session_contract
    contract = chat.contract
    touch = preview_appearance
    defaults, _ = _targets(page, chat)
    contract.json(
        "/v1/preferences/session-orchestration", {"enabled": True, "server_enabled": True}
    )
    writer = {
        **_agent("ag_writer", "release-notes", "claude-sdk", builtin=False),
        "version": 1,
        "created_at": 1_704_067_200,
        "updated_at": None,
        "description": "Drafts release notes",
        "user_owned": True,
    }
    contract.json("/v1/agents/ag_writer", writer)
    contract.json(
        "/v1/agents/ag_writer/config",
        {**writer, "instructions": "Draft notes.", "model": None, "mcp_servers": {}},
    )
    page.goto(f"{chat.base_url}/settings/general")
    group = page.get_by_test_id("settings-group-new-chats")
    trigger = group.get_by_test_id("execution-defaults-trigger")
    expect(trigger).to_contain_text("Last used")
    group.scroll_into_view_if_needed()
    _activate(trigger, touch)
    _open_accounts(page, "execution-defaults", touch)
    expect(_row(page, "ag_reviewer")).to_have_count(0)
    _capture(page, output_path, "settings-accounts")
    _activate(_row(page, "ag_codex", STUDIO), touch)
    expect(trigger).to_contain_text("Codex · Studio")
    assert defaults["saves"][-1] == {"defaults": {"harness": CODEX, "account": STUDIO}}
    _capture(page, output_path, "settings-models")
    page.keyboard.press("Escape")
    _capture(page, output_path, "settings-general")
    _activate(group.get_by_role("button", name="Use last used for everything"), touch)
    expect(trigger).to_contain_text("Last used")
    assert defaults["saves"][-1] == {"defaults": {}}

    page.goto(f"{chat.base_url}/settings/custom-agents/ag_writer")
    _activate(page.get_by_role("button", name="My execution defaults"), touch)
    dialog = page.get_by_role("dialog", name="My defaults for release-notes")
    trigger = dialog.get_by_test_id("execution-defaults-trigger")
    _activate(trigger, touch)
    _open_accounts(page, "execution-defaults", touch)
    _activate(_row(page, "ag_claude", SUBSCRIPTIONS[1].id), touch)
    _activate(page.locator('[data-model-id="sonnet"]'), touch)
    _capture(page, output_path, "agent-defaults-popup")
    chip = page.get_by_test_id("execution-defaults-permission-chip")
    _activate(chip, touch)
    _activate(page.get_by_role("menuitemradio", name="Bypass permissions"), touch)
    expect(page.get_by_role("menu")).to_have_count(1)
    leave_tooltip(page)
    page.keyboard.press("Escape")
    expect(dialog).to_be_visible()
    _capture(page, output_path, "agent-defaults")
    _activate(dialog.get_by_role("button", name="Save defaults"), touch)
    review = page.get_by_role("dialog").filter(has_text="Bypass permissions").last
    _capture(page, output_path, "agent-defaults-confirm")
    _activate(review.get_by_role("button", name="Allow and save"), touch)
    expect(dialog).to_be_hidden()
    assert defaults["saves"][-1] == {
        "agent_id": "ag_writer",
        "defaults": {
            "harness": CLAUDE,
            "account": SUBSCRIPTIONS[1].id,
            "model": "sonnet",
            "approval": "bypassPermissions",
        },
        "confirm_broader_permissions": True,
    }
