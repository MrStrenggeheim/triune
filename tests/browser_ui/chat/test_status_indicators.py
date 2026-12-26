# Modified for Triune.

"""Browser-lane coverage for live status events reaching chat indicators."""

from __future__ import annotations

import re
import time

import pytest
from playwright.sync_api import Locator, Page, Route, expect

from tests.browser_ui.chat.session_contract import ChatSessionContract, session_status_event

_WORKING_LABEL_RE = re.compile(
    r"^(Working|Cooking|Crunching|Tinkering|Pondering|Brewing|Noodling|Wrangling|"
    r"Conjuring|Assembling|Percolating|Untangling|Scheming|Finagling|Whirring|Puzzling)…$"
)
_MONITOR_TASK = {
    "id": "monitor-ci",
    "type": "shell",
    "status": "running",
    "description": (
        "Watch PR checks and review comments while CI finishes, including new failures "
        "and the final review approval before the pull request is ready to merge"
    ),
    "command": (
        "#!/usr/bin/env bash\n"
        "set -eu\n"
        "endpoint=repos/example/monitoring-compatibility-checks-for-background-task-indicators/"
        "commits/0123456789abcdef0123456789abcdef01234567/check-runs\n"
        "while true; do\n"
        '  checks=$(gh api "$endpoint")\n'
        "  echo \"$checks\" | jq -r '.check_runs[].conclusion'\n"
        '  pending=$(echo "$checks" | jq \'[.check_runs[] | select(.status != "completed")] '
        "| length')\n"
        '  if [ "$pending" -eq 0 ]; then\n'
        "    break\n"
        "  fi\n"
        "  sleep 15\n"
        "done"
    ),
}


def _background_status(
    chat: ChatSessionContract,
    count: int,
    tasks: list[dict[str, str]] | None = None,
) -> None:
    data: dict[str, object] = {
        "conversation_id": chat.session_id,
        "status": "idle",
        "background_task_count": count,
    }
    if tasks is not None:
        data["background_tasks"] = tasks
    chat.emit({"event": "session.status", "data": data})


def _pill(page: Page, count: int) -> Locator:
    plural = "" if count == 1 else "s"
    return page.get_by_role(
        "button", name=f"{count} background task{plural} still running", exact=True
    )


@pytest.mark.parametrize("trigger", ["runtime_notices", "idle", "reset"])
def test_header_usage_updates_without_opening_popup(
    page: Page, chat_session_contract: ChatSessionContract, trigger: str
) -> None:
    chat = chat_session_contract
    chat.harness = "codex-native"
    if trigger == "reset":
        page.set_viewport_size({"width": 390, "height": 844})
        page.clock.install()
    now = int(time.time())
    reset_at = now + (10 if trigger == "reset" else 60)
    quota = {
        "id": "codex-five-hour",
        "provider": "codex",
        "window": "five_hour",
        "used_percent": 23,
        "observed_at": now,
        "reset_at": reset_at,
        "source_kind": "native",
    }
    notices = f"/v1/sessions/{chat.session_id}/runtime-notices"
    chat.contract.json(notices, {"data": [], "quotas": [quota]})
    page.goto(chat.url)
    chat.wait_for_stream()
    usage = page.get_by_role("button", name="Usage", exact=True)
    expect(usage.get_by_text("23%", exact=True)).to_be_visible()

    if trigger == "reset":
        # Cross the deadline before the first fallback poll, with the old window still served.
        page.clock.pause_at(reset_at - 0.1)
        expect(usage.get_by_text("23%", exact=True)).to_be_visible()
        with page.expect_response(chat.base_url + notices, timeout=3_000) as refresh:
            page.clock.fast_forward(200)
        assert refresh.value.ok
        page.clock.resume()
        expect(usage).not_to_contain_text("%")
        expect(usage.get_by_text("5h", exact=True)).to_be_hidden()
    else:
        working = page.get_by_test_id("working-indicator")
        chat.emit_busy()
        expect(working).to_be_visible()
        quota.update(used_percent=47, observed_at=now + 1)
        if trigger == "runtime_notices":
            chat.emit(
                {"event": "session.runtime_notices", "data": {"conversation_id": chat.session_id}}
            )
        else:
            chat.emit_idle()
        # A normal resource poll would mask a missed event.
        expect(usage.get_by_text("47%", exact=True)).to_be_visible(timeout=5_000)
        expect(working).to_be_visible(visible=trigger == "runtime_notices")
    expect(usage).to_be_in_viewport()
    expect(page.get_by_role("dialog", name="Conversation usage")).to_have_count(0)


@pytest.mark.parametrize("width", [390, 1280])
def test_claude_plan_limits_arrive_live_and_survive_reload(
    page: Page, chat_session_contract: ChatSessionContract, width: int
) -> None:
    chat = chat_session_contract
    chat.harness = "claude-native"
    page.set_viewport_size({"width": width, "height": 844})
    notices = f"/v1/sessions/{chat.session_id}/runtime-notices"
    chat.contract.json(notices, {"data": [], "quotas": []})
    page.goto(chat.url)
    chat.wait_for_stream()
    usage = page.get_by_role("button", name="Usage", exact=True)
    popup = page.get_by_role("dialog", name="Conversation usage")
    usage.click()
    expect(popup).to_contain_text("No plan limits reported yet.")
    expect(usage).not_to_contain_text("d")
    page.keyboard.press("Escape")

    now = int(time.time())
    window = {"provider": "claude", "source_kind": "native", "observed_at": now}
    five_hour = {"id": "a", "window": "five_hour", "used_percent": 6, "reset_at": now + 9_000}
    seven_day = {"id": "b", "window": "seven_day", "used_percent": 2, "reset_at": now + 90_000}
    quotas = [{**window, **five_hour}, {**window, **seven_day, "observed_at": now - 7_200}]
    chat.contract.json(notices, {"data": [], "quotas": quotas})
    chat.emit({"event": "session.runtime_notices", "data": {"conversation_id": chat.session_id}})
    expect(usage).to_have_text("5h7d", timeout=5_000)

    page.reload()
    expect(usage).to_have_text("5h7d")
    expect(usage).to_be_in_viewport()
    usage.click()
    expect(popup.get_by_role("progressbar")).to_have_count(2)
    expect(popup).to_contain_text("6% used")
    expect(popup.get_by_text("Reported 2h ago. Usage may have changed.")).to_have_count(1)
    assert popup.evaluate("node => node.scrollWidth <= node.clientWidth")

    # A sub-agent runs in its parent's process, so it never reports limits itself.
    chat.contract.json(notices, {"data": [], "quotas": []})
    parent = {**chat.session_snapshot(), "id": "parent-chat", "title": "Parent"}
    chat.contract.json("/v1/sessions/parent-chat", parent)
    chat.contract.json(
        f"/v1/sessions/{chat.session_id}/native-child-capabilities",
        {"version": 1, "state": "unavailable", "can_reply": False, "can_stop": False},
    )
    chat.update_session(
        kind="sub_agent",
        parent_session_id="parent-chat",
        labels={"omnigent.wrapper": "claude-code-native-ui-subagent"},
    )
    page.reload()
    usage.click()
    expect(popup).to_contain_text("Plan limits appear in the parent chat.")


@pytest.mark.parametrize(
    "width", [pytest.param(390, marks=pytest.mark.browser_context_args(has_touch=True)), 1280]
)
def test_usage_meters_stay_visible_during_account_check(
    page: Page, chat_session_contract: ChatSessionContract, width: int
) -> None:
    chat = chat_session_contract
    chat.harness = "claude-native"
    page.set_viewport_size({"width": width, "height": 844})
    chat.contract.json(
        "/v1/hosts",
        {
            "hosts": [
                {
                    "host_id": chat.host_id,
                    "owner": "local",
                    "status": "online",
                    "name": "Local",
                    "harness_accounts": True,
                }
            ]
        },
    )
    chat.contract.json(
        f"/v1/hosts/{chat.host_id}/harnesses/claude-native/accounts", {"accounts": []}
    )
    api = f"/v1/sessions/{chat.session_id}"
    now = int(time.time())
    quota = {
        "provider": "claude",
        "source_kind": "native",
        "observed_at": now,
        "reset_at": now + 3600,
        "used_percent": 20,
    }
    chat.contract.json(
        f"{api}/runtime-notices",
        {
            "data": [],
            "quotas": [
                {**quota, "id": window, "window": window} for window in ("five_hour", "seven_day")
            ],
        },
    )
    checks: list[Route] = []
    account_url = f"{chat.base_url}{api}/harness-account"
    chat.contract.route(account_url, lambda route: checks.append(route))
    page.goto(chat.url)
    chat.wait_for_stream()
    button = page.get_by_role("button", name="Usage", exact=True)
    expect(button).to_have_text("5h7d")
    popup = page.get_by_role("dialog", name="Conversation usage")
    for _ in range(2):
        with page.expect_request(account_url, timeout=5000):
            if width == 390:
                button.tap()
            else:
                button.click()
        expect(popup).to_be_visible()
        frames = button.evaluate("""async button => {
            const samples = [];
            for (let i = 0; i < 4; i++) {
                await new Promise(requestAnimationFrame);
                samples.push(button.textContent);
            }
            return samples;
        }""")
        checks.pop().fulfill(json={"harness_account_id": None})
        expect(popup.get_by_role("progressbar")).to_have_count(2)
        assert frames == ["5h7d"] * 4
        page.keyboard.press("Escape")
        expect(popup).to_be_hidden()


@pytest.mark.parametrize("width", [375, 1280])
def test_idle_shelf_keeps_shell_row_height_during_grace(
    page: Page, chat_session_contract: ChatSessionContract, width: int
) -> None:
    chat = chat_session_contract
    page.set_viewport_size({"width": width, "height": 844})
    page.emulate_media(reduced_motion="reduce")
    page.goto(chat.url)
    expect(page.get_by_label("Message the agent")).to_be_visible()
    chat.wait_for_stream()
    chat.update_session(background_task_count=1)
    _background_status(chat, 1)
    expect(_pill(page, 1)).to_be_visible()
    shelf = page.get_by_test_id("composer-attention-shelf")
    active = shelf.bounding_box()
    assert active is not None and active["height"] > 0
    chat.update_session(background_task_count=0)
    _background_status(chat, 0)
    expect(shelf.get_by_text("No current activity")).to_be_visible()
    idle = shelf.bounding_box()
    assert idle is not None and idle["height"] == pytest.approx(active["height"], abs=1)
    expect(_pill(page, 1)).to_have_count(0)
    expect(shelf).to_have_count(0)


def test_bare_idle_clears_the_live_working_indicator(
    page: Page,
    chat_session_contract: ChatSessionContract,
) -> None:
    """The real SPA consumes a running edge followed by an id-less idle."""
    chat = chat_session_contract
    page.goto(chat.url)
    expect(page.get_by_label("Message the agent")).to_be_visible(timeout=20_000)
    chat.wait_for_stream()
    working = page.get_by_test_id("working-indicator")

    chat.emit_busy("browser-turn")
    expect(working).to_be_visible(timeout=10_000)

    chat.emit_idle(None)
    expect(working).to_be_hidden(timeout=10_000)


def test_blocked_reason_reaches_the_live_working_indicator(
    page: Page,
    chat_session_contract: ChatSessionContract,
) -> None:
    """A parked native turn names its reason and clears it on the next edge."""
    chat = chat_session_contract
    page.goto(chat.url)
    expect(page.get_by_label("Message the agent")).to_be_visible(timeout=20_000)
    chat.wait_for_stream()
    working = page.get_by_test_id("working-indicator")

    chat.emit(
        {
            "event": "session.status",
            "data": {
                "conversation_id": chat.session_id,
                "status": "running",
                "blocked_on": "permission prompt",
            },
        }
    )
    expect(working).to_contain_text(
        "Waiting for your approval in the agent's terminal.", timeout=10_000
    )

    chat.emit(session_status_event(chat.session_id, "running"))
    expect(working).not_to_contain_text("Waiting for your approval", timeout=10_000)
    expect(working.get_by_text(_WORKING_LABEL_RE)).to_be_visible(timeout=10_000)

    chat.emit_idle(None)
    expect(working).to_be_hidden(timeout=10_000)


def test_action_banner_follows_the_launch(
    page: Page,
    chat_session_contract: ChatSessionContract,
) -> None:
    """A launch that reports ``action_required`` shows its details until it moves on."""
    chat = chat_session_contract
    chat.set_health(runner_online=False, host_online=True)
    chat.update_session(
        host_id=None,
        workspace=None,
        sandbox_status={
            "stage": "action_required",
            "provider": "arclet",
            "details": "Refresh your dbcert on your laptop.",
        },
    )
    page.goto(chat.url)
    chat.wait_for_stream()
    banner = page.get_by_role("status").filter(has_text="Refresh your dbcert on your laptop.")
    expect(banner).to_be_visible(timeout=20_000)

    # The dbcert arrives. Like the server, update the snapshot as well as the stream.
    chat.update_session(sandbox_status={"stage": "provisioning", "provider": "arclet"})
    chat.emit(
        {
            "event": "session.sandbox_status",
            "data": {
                "type": "session.sandbox_status",
                "conversation_id": chat.session_id,
                "stage": "provisioning",
                "provider": "arclet",
            },
        }
    )
    expect(banner).to_be_hidden(timeout=10_000)


@pytest.mark.parametrize(
    "width",
    [1280, pytest.param(375, marks=pytest.mark.browser_context_args(has_touch=True))],
)
def test_background_task_popover_stays_interactive_and_within_viewport(
    page: Page,
    chat_session_contract: ChatSessionContract,
    width: int,
) -> None:
    """Popover layout, animation focus, and native touch survive real browser geometry."""
    chat = chat_session_contract
    page.set_viewport_size({"width": width, "height": 844})
    page.goto(chat.url)
    expect(page.get_by_label("Message the agent")).to_be_visible(timeout=20_000)
    chat.wait_for_stream()
    _background_status(chat, 1, [_MONITOR_TASK])

    def activate(control: Locator) -> None:
        if width < 768:
            control.tap()
        else:
            control.click()

    pill = _pill(page, 1)
    expect(pill).to_have_text("Shells1", timeout=10_000)
    expect(pill).to_have_attribute("aria-expanded", "false")
    activate(pill)

    panel = page.get_by_role("dialog", name="1 background task", exact=True)
    expect(panel).to_be_visible()
    description = panel.get_by_text(_MONITOR_TASK["description"], exact=True)
    command = panel.get_by_text(_MONITOR_TASK["command"], exact=True)
    expand_command = panel.get_by_role("button", name="Expand command", exact=True)
    collapse_command = panel.get_by_role("button", name="Collapse command", exact=True)
    expect(description).to_be_visible()
    expect(command).to_be_visible()
    expect(expand_command).to_have_attribute("aria-expanded", "false")

    def compact_command_height() -> float:
        dimensions = command.evaluate(
            """element => ({
              height: element.clientHeight,
              lineHeight: parseFloat(getComputedStyle(element).lineHeight),
            })"""
        )
        assert 0 < dimensions["height"] <= 2 * dimensions["lineHeight"] + 1
        return dimensions["height"]

    compact_height = compact_command_height()
    compact_panel_height = panel.evaluate("element => element.clientHeight")
    bounds = panel.bounding_box()
    assert bounds is not None
    assert bounds["x"] >= 0
    assert bounds["x"] + bounds["width"] <= width
    for element in (panel, description, command):
        assert element.evaluate("node => node.scrollWidth <= node.clientWidth + 1")

    toggle_bounds = expand_command.bounding_box()
    command_bounds = command.bounding_box()
    description_bounds = description.bounding_box()
    assert toggle_bounds is not None and command_bounds is not None
    assert description_bounds is not None
    assert toggle_bounds["x"] >= command_bounds["x"] + command_bounds["width"] - 0.5
    assert toggle_bounds["y"] == pytest.approx(description_bounds["y"], abs=2)

    activate(expand_command)
    expect(collapse_command).to_have_attribute("aria-expanded", "true")
    assert command.evaluate("element => element.clientHeight") > compact_height
    assert panel.evaluate("element => element.clientHeight") > compact_panel_height
    for element in (panel, description, command):
        assert element.evaluate("node => node.scrollWidth <= node.clientWidth + 1")

    activate(collapse_command)
    expect(expand_command).to_have_attribute("aria-expanded", "false")
    assert compact_command_height() == pytest.approx(compact_height, abs=1)
    assert panel.evaluate("element => element.clientHeight") == pytest.approx(
        compact_panel_height, abs=1
    )

    activate(expand_command)
    expect(collapse_command).to_have_attribute("aria-expanded", "true")
    exit_animation = page.add_style_tag(
        content='[data-slot="popover-content"][data-state="closed"] '
        "{ animation-duration: 5s !important; }"
    )
    activate(pill)
    expect(panel).to_have_attribute("data-state", "closed")
    activate(pill)
    expect(panel).to_have_attribute("data-state", "open")
    expect(expand_command).to_have_attribute("aria-expanded", "false")
    compact_command_height()
    exit_animation.evaluate("element => element.remove()")

    composer = page.get_by_label("Message the agent")
    exit_animation = page.add_style_tag(
        content='[data-slot="popover-content"][data-state="closed"] '
        "{ animation-duration: 5s !important; }"
    )
    page.keyboard.press("Escape")
    expect(panel).to_have_attribute("data-state", "closed")
    activate(composer)
    expect(composer).to_be_focused()
    exit_animation.evaluate("element => element.remove()")
    expect(panel).to_have_count(0)
    expect(composer).to_be_focused()

    draft = "Keep watching while I review."
    page.keyboard.type(draft)
    expect(composer).to_have_value(draft)
    _background_status(chat, 0)
    expect(page.get_by_test_id("background-task-pill")).to_have_count(0)
    _background_status(chat, 1, [_MONITOR_TASK])
    expect(_pill(page, 1)).to_have_attribute("aria-expanded", "false", timeout=10_000)
    expect(composer).to_have_value(draft)
