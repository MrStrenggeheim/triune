# Modified for Triune.
"""UI journey: the Scheduled Tasks page (``/tasks``).

Covers the Scheduled Tasks page row behavior: a task row renders the
human-readable schedule SUMMARY derived client-side from the stored RRULE
(``describeSchedule``), plus a Run-now action and a relative next-run label
("Next run in Xh"). That label is a DELTA formatted from the server's
authoritative ``next_run_at`` (nextRunAt − now) — the client never recomputes
WHICH instant is next (which couldn't match the server anchor for INTERVAL>1
rules), so the old "no client-recomputed countdown" rule still holds. See
``test_scheduled_task_row_run_controls``.

Tasks are seeded through the same REST API the page consumes
(``POST /v1/scheduled-tasks``), so this asserts the real render path
end-to-end. It's LLM-free and fast: no agent turn is dispatched — the
rows are pure UI state derived from the stored rule, so the mock LLM is
never exercised.
"""

from __future__ import annotations

import os
import uuid
from collections.abc import Iterator
from contextlib import suppress
from datetime import datetime, timedelta
from typing import Any

import httpx
import pytest
from playwright.sync_api import Locator, Page, expect


def _builtin_agent_id(base_url: str, name: str) -> str:
    """Look up a built-in agent's id by name via ``GET /v1/agents``.

    A scheduled task requires a concrete ``agent_id``; the spawned server
    pre-registers ``hello_world`` via ``--agent``, so we resolve its id to
    seed tasks against it. (No agent turn ever fires — the id only has to
    reference a real agent so the create request validates.)

    :param base_url: Spawned server base URL, e.g. ``"http://127.0.0.1:51234"``.
    :param name: Built-in agent name, e.g. ``"hello_world"``.
    :returns: The agent id.
    """
    names: list[str] = []
    after: str | None = None
    with httpx.Client(base_url=base_url, timeout=10.0) as client:
        while True:
            resp = client.get("/v1/agents", params={"after": after} if after else {})
            resp.raise_for_status()
            result = resp.json()
            for agent in result["data"]:
                if agent["name"] == name:
                    return agent["id"]
                names.append(agent["name"])
            if not result["has_more"]:
                break
            after = result["last_id"]
    pytest.fail(
        f"built-in agent {name!r} not listed in /v1/agents "
        f"(got {names}) — nothing to seed a task against."
    )


def _create_task(
    base_url: str,
    agent_id: str,
    name: str,
    rrule: str,
    *,
    host_id: str | None = None,
    workspace: str | None = None,
    model_override: str | None = None,
    reasoning_effort: str | None = None,
    permission_mode: str | None = None,
) -> str:
    """Seed one scheduled task via ``POST /v1/scheduled-tasks``.

    ``model_override`` / ``reasoning_effort`` / ``permission_mode`` are optional
    so a test can seed a task carrying the overrides the create/edit dialog
    persists — used by the edit-prefill tests, where the dialog must read them
    into the popup of the edit form. Left ``None`` they are omitted from the
    body (the row persists null, the agent's own defaults).

    :returns: The created task id.
    """
    body: dict[str, Any] = {
        "name": name,
        "prompt": "Do the thing.",
        "rrule": rrule,
        "agent_id": agent_id,
        "timezone": "UTC",
    }
    if host_id is not None:
        body["host_id"] = host_id
    if workspace is not None:
        body["workspace"] = workspace
    if model_override is not None:
        body["model_override"] = model_override
    if reasoning_effort is not None:
        body["reasoning_effort"] = reasoning_effort
    if permission_mode is not None:
        body["permission_mode"] = permission_mode
    resp = httpx.post(
        f"{base_url}/v1/scheduled-tasks",
        json=body,
        timeout=10.0,
    )
    if permission_mode and resp.status_code == 409:
        error = resp.json()["error"]
        assert error["code"] == "permission_confirmation_required"
        assert error["review"]["approval"] == permission_mode
        body["confirm_broader_permissions"] = True
        body["permission_revision"] = error["review"]["revision"]
        resp = httpx.post(f"{base_url}/v1/scheduled-tasks", json=body, timeout=10.0)
    resp.raise_for_status()
    return resp.json()["id"]


def _list_task_ids(base_url: str) -> set[str]:
    """The id of every scheduled task currently on the server."""
    resp = httpx.get(f"{base_url}/v1/scheduled-tasks", timeout=10.0)
    resp.raise_for_status()
    return {t["id"] for t in resp.json()["scheduled_tasks"]}


@pytest.fixture(autouse=True)
def _delete_scheduled_tasks_created_by_test(live_server: str) -> Iterator[None]:
    """Delete every scheduled task a test creates, tracked or not.

    ``live_server`` is one server for the whole pytest session, so a task a
    test forgets to track outlives it — and a fixed literal name re-created on
    a ``--reruns`` retry then collides with the leftover row under a strict
    locator. Diffing the id set before/after the test closes that gap without
    relying on each test to register what it created.
    """
    before = _list_task_ids(live_server)
    yield
    for task_id in _list_task_ids(live_server) - before:
        with suppress(httpx.HTTPError):
            httpx.delete(
                f"{live_server}/v1/scheduled-tasks/{task_id}", timeout=10.0
            ).raise_for_status()


def _row_by_name(page: Page, name: str):
    """The scheduled-task row whose title matches ``name``."""
    return page.locator('[data-testid="scheduled-task-row"]').filter(has_text=name)


def _pick_minute(page: Page, minute: int) -> None:
    """Open the time picker and click a minute cell.

    The time input opens the picker on focus, so by the time a caller reaches the
    clock button the picker is already open and being dismissed by whatever the
    caller clicked last. Radix keeps the popover mounted through its exit
    animation, and toggling the clock mid-exit re-opens it only to have Radix
    dismiss it again immediately — leaving the minute cells alive just until the
    animation ends, long enough for a visibility check to pass and the click
    after it to miss. Waiting for the exit to finish means the toggle acts on a
    genuinely closed picker, so no re-open-and-retry is needed.

    Selecting a minute does not close the popover, and an open floating-ui
    popover keeps recomputing its position — leaving the dialog's submit button
    perpetually "not stable" for Playwright. So dismiss the picker (by clicking a
    field inside the dialog, an interaction-outside — Escape would bubble to the
    Radix Dialog and close it) and wait for it to unmount, letting the layout
    settle before the caller submits.

    Every dismiss click on the name input uses force=True: while the picker
    popover is open the Radix Dialog owns pointer hit-testing over the modal, so
    a normal actionability-gated click resolves to the ``dialog-overlay`` at the
    input's coordinates ("overlay intercepts pointer events") and blocks the full
    30s under load. A forced click still dispatches a real pointerdown on the
    input, which Radix registers as the interaction-outside that closes the
    popover — the same reason the open click below is forced.

    :param page: Playwright page with the create/edit task dialog open.
    :param minute: Minute of the hour to select (0-59).
    """
    name_input = page.get_by_test_id("task-name-input")
    # The popover content element: it carries data-state (open/closed) and
    # unmounts only after the exit animation finishes, so its count/state are
    # the reliable signals for both waits below.
    popover_content = page.locator('[data-slot="popover-content"]').filter(
        has=page.get_by_test_id("schedule-time-picker")
    )
    expect(popover_content).to_have_count(0)
    page.get_by_test_id("schedule-time-picker-trigger").click()
    expect(popover_content).to_have_attribute("data-state", "open")
    page.get_by_test_id(f"schedule-minute-{minute:02d}").click()
    # Dismiss the picker so its floating position stops churning the layout.
    name_input.click(force=True)
    expect(popover_content).to_have_count(0)


def test_scheduled_task_rows_show_schedule_summary_and_relative_next_run(
    page: Page,
    live_server: str,
) -> None:
    """Rows render the RRULE-derived schedule summary + the relative next-run label.

    Seeds three tasks whose summaries exercise the daily, weekdays, and
    hourly-with-minute (the ``describeSchedule`` hourly fix) cases, then asserts
    each row's schedule line shows the expected summary and that the armed rows
    carry the server-derived relative "Next run in …" label (a delta from the
    server's next_run_at, NOT a client-recomputed instant).
    """
    agent_id = _builtin_agent_id(live_server, "hello_world")

    # Daily at 9:00 AM → "Every day at 9:00 AM".
    daily_id = _create_task(
        live_server, agent_id, "Daily digest", "FREQ=DAILY;BYHOUR=9;BYMINUTE=0"
    )
    # Mon–Fri at 8:00 AM → "Weekdays at 8:00 AM".
    _create_task(
        live_server,
        agent_id,
        "Weekday triage",
        "FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR;BYHOUR=8;BYMINUTE=0",
    )
    # Hourly at :30 → "Hourly at :30" (the interval-1 non-zero-BYMINUTE fix).
    _create_task(live_server, agent_id, "Half-past sweep", "FREQ=HOURLY;BYMINUTE=30")

    created = httpx.get(f"{live_server}/v1/scheduled-tasks/{daily_id}", timeout=10.0)
    created.raise_for_status()
    next_run_at = created.json()["next_run_at"]
    assert next_run_at, "seeded active task should have an armed next_run_at"
    # Keep the label away from the valid "soon" state near the scheduled instant.
    page.clock.install(time=_parse_iso(next_run_at) - timedelta(hours=1))
    page.goto(f"{live_server}/tasks")

    # All three rows render (the list query resolves against the seeded tasks).
    rows = page.locator('[data-testid="scheduled-task-row"]')
    expect(rows).to_have_count(3, timeout=30_000)

    # Each row's schedule line shows the client-derived summary text. The line
    # also carries the relative next-run suffix ("· Next run in …") for an armed
    # active task, so assert the summary is CONTAINED rather than the exact line.
    daily = _row_by_name(page, "Daily digest")
    expect(daily.get_by_test_id("task-schedule-line")).to_contain_text(
        "Every day at 9:00 AM", timeout=30_000
    )

    weekday = _row_by_name(page, "Weekday triage")
    expect(weekday.get_by_test_id("task-schedule-line")).to_contain_text("Weekdays at 8:00 AM")

    # The hourly-minute fix: interval-1 hourly with a non-zero BYMINUTE shows
    # the minute rather than a bare "Hourly".
    hourly = _row_by_name(page, "Half-past sweep")
    expect(hourly.get_by_test_id("task-schedule-line")).to_contain_text("Hourly at :30")

    # The label is relative to the server's timestamp and the controlled clock.
    expect(daily.get_by_test_id("task-next-run")).to_contain_text("Next run in", timeout=30_000)


def _parse_iso(ts: str) -> datetime:
    """Parse an ISO-8601 timestamp (tolerating a trailing ``Z``) as aware UTC."""
    return datetime.fromisoformat(ts.replace("Z", "+00:00"))


def test_scheduled_task_next_run_label_live_ticks_without_navigation(
    page: Page,
    live_server: str,
) -> None:
    """The relative next-run label re-renders on its own as time passes.

    The label is a delta (``next_run_at − now``); ``now`` comes from the shared
    ``useNow()`` ticker (a 30s ``setInterval`` behind ``useSyncExternalStore``),
    so the displayed value must advance WITHOUT any navigation or reload as real
    time passes. A regression to the frozen-at-first-render ``now`` (the bug this
    guards) would leave the label stuck until remount.

    Determinism comes from Playwright's clock mocking. We pin the browser clock a
    known distance BEFORE the server's authoritative ``next_run_at`` (so the
    initial label is a fixed "in 40 mins"), then fast-forward the clock past many
    30s ticks and assert the SAME row's label changed to "in 5 mins" — no reload
    between the two assertions. LLM-free: the row is pure UI state, no agent turn.
    """
    agent_id = _builtin_agent_id(live_server, "hello_world")
    task_id = _create_task(live_server, agent_id, "Ticking task", "FREQ=DAILY;BYHOUR=9;BYMINUTE=0")

    # The server armed the task; read its authoritative next fire so the delta is
    # anchored to real server state rather than a hand-picked absolute time.
    created = httpx.get(f"{live_server}/v1/scheduled-tasks/{task_id}", timeout=10.0).json()
    next_run_at = created["next_run_at"]
    assert next_run_at, "seeded active task should have an armed next_run_at"
    fire = _parse_iso(next_run_at).replace(microsecond=0)

    # Pin the browser clock to 40 minutes BEFORE the fire, so the delta the label
    # formats is exactly 40 minutes → "Next run in 40 mins". Installed before
    # navigation so the SPA's first `Date.now()` (and every `useNow` read) is faked.
    page.clock.install(time=fire - timedelta(minutes=40))

    page.goto(f"{live_server}/tasks")

    row = _row_by_name(page, "Ticking task")
    expect(row).to_be_visible(timeout=30_000)
    next_run = row.get_by_test_id("task-next-run")
    expect(next_run).to_have_text("Next run in 40 mins", timeout=30_000)

    # Advance the clock 35 minutes — past 70 of the 30s ticks — WITHOUT touching
    # navigation. The useNow() interval fires and the same element re-renders to
    # the new delta (40 − 35 = 5 minutes). If the ticker were dead, this stays
    # "in 40 mins" and the assertion fails.
    page.clock.fast_forward("35:00")
    expect(next_run).to_have_text("Next run in 5 mins", timeout=30_000)


def test_scheduled_task_create_edit_modal_and_time_picker(
    page: Page,
    live_server: str,
) -> None:
    """Create/edit modal supports typed time input and the compact minute picker.

    This stays LLM-free: creating and editing scheduled tasks only exercise
    REST + client state, and no scheduled run fires.
    """
    agent_id = _builtin_agent_id(live_server, "hello_world")
    # Unique per attempt: a rerun's strict row lookup must not collide with
    # rows a failed attempt left behind.
    name_suffix = uuid.uuid4().hex[:8]
    typed_name = f"Typed time daily {name_suffix}"
    edit_name = f"Edit footer task {name_suffix}"

    page.goto(f"{live_server}/tasks")

    page.get_by_test_id("new-task-button").click()
    expect(page.get_by_test_id("create-scheduled-task-dialog")).to_be_visible(timeout=30_000)
    page.get_by_test_id("task-name-input").fill(typed_name)
    page.get_by_test_id("task-prompt-input").fill("Summarize the day.")
    trigger = _open_popup(page)
    expect(trigger).to_contain_text("Claude Code", timeout=30_000)
    _account_row(page, _builtin_agent_id(live_server, "claude-native-ui")).click()
    _close_popup(page)
    expect(page.get_by_test_id("schedule-preset-trigger")).to_contain_text("Daily")

    time_input = page.get_by_test_id("schedule-time")
    time_input.click()
    expect(page.get_by_test_id("schedule-time-picker")).to_be_visible()
    expect(time_input).to_be_focused()
    time_input.press("ControlOrMeta+A")
    time_input.press_sequentially("9:37")
    assert time_input.input_value() == "9:37"
    # force=True: focusing the time input opened the picker popover, so a normal
    # click here can resolve to the dialog overlay (see _pick_minute's note). A
    # forced click still blurs the input and closes the picker.
    page.get_by_test_id("task-name-input").click(force=True)
    expect(time_input).to_have_value("09:37 AM")
    # Pick a minute the typed input did NOT already produce, so this proves the
    # picker applied the click rather than re-reading the value typing had set.
    _pick_minute(page, 45)
    expect(time_input).to_have_value("09:45 AM")
    page.get_by_test_id("create-scheduled-task-submit").click()

    created_row = _row_by_name(page, typed_name)
    expect(created_row).to_be_visible(timeout=30_000)
    # `to_contain_text`: the line may also carry the server next-run suffix.
    expect(created_row.get_by_test_id("task-schedule-line")).to_contain_text(
        "Every day at 9:45 AM",
        timeout=30_000,
    )

    _create_task(live_server, agent_id, edit_name, "FREQ=DAILY;BYHOUR=9;BYMINUTE=0")
    page.set_viewport_size({"width": 900, "height": 520})
    page.reload()

    edit_row = _row_by_name(page, edit_name)
    expect(edit_row).to_be_visible(timeout=30_000)
    edit_row.hover()
    edit_row.get_by_test_id("task-row-menu").click()
    page.get_by_test_id("task-edit").click()

    dialog = page.get_by_test_id("create-scheduled-task-dialog")
    submit = page.get_by_test_id("create-scheduled-task-submit")
    expect(dialog).to_be_visible(timeout=30_000)
    expect(page.get_by_role("button", name="Cancel")).to_be_visible()
    expect(submit).to_be_visible()
    dialog_box = dialog.bounding_box()
    submit_box = submit.bounding_box()
    assert dialog_box is not None
    assert submit_box is not None
    assert submit_box["y"] + submit_box["height"] <= dialog_box["y"] + dialog_box["height"] + 1

    expect(time_input).to_have_value("09:00 AM")
    time_input.click()
    expect(page.get_by_test_id("schedule-time-picker")).to_be_visible()
    expect(time_input).to_be_focused()
    time_input.press("ControlOrMeta+A")
    time_input.press_sequentially("10:37")
    assert time_input.input_value() == "10:37"
    # force=True: the time input's focus reopened the picker popover, so blur it
    # with a forced click that can't be swallowed by the dialog overlay.
    page.get_by_test_id("task-name-input").click(force=True)
    expect(time_input).to_have_value("10:37 AM")
    submit.click()

    expect(edit_row.get_by_test_id("task-schedule-line")).to_contain_text(
        "Every day at 10:37 AM",
        timeout=30_000,
    )


def test_scheduled_task_row_run_controls(
    page: Page,
    live_server: str,
) -> None:
    """Run controls: relative next-run label, and Run now → a run is recorded.

    LLM-free. The seeded task pins no host, so a manual Run now resolves no online
    host and records a ``failed`` run. This exercises the real
    POST /v1/scheduled-tasks/{id}/run path (the ⋯-menu action) end-to-end and
    confirms the run row is written, without ever dispatching an agent turn. The
    completion pill was removed from the row UI, so completion is asserted via the
    server-side run record rather than a visible badge.
    """
    agent_id = _builtin_agent_id(live_server, "hello_world")
    task_id = _create_task(
        live_server, agent_id, "Run-now target", "FREQ=DAILY;BYHOUR=9;BYMINUTE=0"
    )

    page.goto(f"{live_server}/tasks")
    row = _row_by_name(page, "Run-now target")
    expect(row).to_be_visible(timeout=30_000)

    # Relative next-run renders for an armed active task — a delta off the
    # server's next_run_at ("Next run in …"), not a client-recomputed instant.
    expect(row.get_by_test_id("task-next-run")).to_contain_text("Next run in", timeout=30_000)

    # No run has fired yet → the run history is empty.
    empty = httpx.get(f"{live_server}/v1/scheduled-tasks/{task_id}/runs", timeout=10.0)
    assert empty.json()["runs"] == []

    # Trigger Run now from the ⋯ menu.
    row.hover()
    row.get_by_test_id("task-row-menu").click()
    page.get_by_test_id("task-run-now").click()

    # The manual fire runs through the shared fire path and records a run row.
    # With no online host it resolves to a ``failed`` run. Poll the history until
    # the background fire lands (the POST returns 202 before the run is written).
    def _has_failed_run() -> bool:
        runs = httpx.get(f"{live_server}/v1/scheduled-tasks/{task_id}/runs", timeout=10.0).json()[
            "runs"
        ]
        return len(runs) == 1 and runs[0]["status"] == "failed"

    deadline = 0
    while not _has_failed_run() and deadline < 100:
        page.wait_for_timeout(200)
        deadline += 1
    assert _has_failed_run(), "Run now did not record a failed run within the timeout"


# ── Account, model, reasoning and permissions ──────────────────────────────
#
# The form uses the same popup as the composer. A field left on "Inherit" is
# omitted, so the agent's own defaults apply. These tests are LLM-free: they
# exercise the form, REST and the rendered row, and no agent turn fires.


def _open_popup(page: Page) -> Locator:
    """Open the form's popup and return its trigger."""
    trigger = page.get_by_test_id("execution-defaults-trigger")
    trigger.click()
    expect(page.get_by_test_id("execution-defaults-models")).to_be_visible(timeout=30_000)
    return trigger


def _close_popup(page: Page) -> None:
    page.keyboard.press("Escape")
    expect(page.get_by_role("menu")).to_have_count(0)


def _account_row(page: Page, agent_id: str) -> Locator:
    return page.locator(f'[role="menuitemcheckbox"][data-agent-id="{agent_id}"]').first


def _open_create_dialog(page: Page) -> None:
    """Open the New-automation dialog and confirm Claude Code is the pick.

    :param page: Playwright page already navigated to ``/tasks``.
    """
    page.get_by_test_id("new-task-button").click()
    expect(page.get_by_test_id("create-scheduled-task-dialog")).to_be_visible(timeout=30_000)
    expect(page.get_by_test_id("execution-defaults-trigger")).to_contain_text(
        "Claude Code", timeout=30_000
    )


def _created_task(live_server: str, name: str) -> dict[str, Any]:
    tasks = httpx.get(f"{live_server}/v1/scheduled-tasks", timeout=10.0).json()["scheduled_tasks"]
    return next(task for task in tasks if task["name"] == name)


def test_scheduled_task_starts_by_inheriting_everything(page: Page, live_server: str) -> None:
    """A new automation follows its agent until a field is changed."""
    page.goto(f"{live_server}/tasks")
    _open_create_dialog(page)
    _open_popup(page)
    for field in ("model", "effort"):
        source = page.get_by_test_id(f"execution-defaults-{field}-source")
        expect(source).to_have_attribute("aria-checked", "true")
        expect(source).to_contain_text("Inherit")
    expect(page.get_by_test_id("execution-defaults-permission-chip")).to_have_accessible_name(
        "Permissions: Inherit"
    )


def test_scheduled_task_create_persists_model_and_effort(
    page: Page,
    live_server: str,
) -> None:
    """Picking a model and reasoning level saves exactly these two fields."""
    page.goto(f"{live_server}/tasks")
    _open_create_dialog(page)

    page.get_by_test_id("task-name-input").fill("Model effort create")
    page.get_by_test_id("task-prompt-input").fill("Summarize the day.")
    trigger = _open_popup(page)
    page.locator('[data-model-id="opus"]').click()
    page.locator('[data-effort-level="high"]').click()
    _close_popup(page)
    expect(trigger).to_contain_text("Opus")
    expect(trigger).to_contain_text("High")
    page.get_by_test_id("create-scheduled-task-submit").click()

    expect(_row_by_name(page, "Model effort create")).to_be_visible(timeout=30_000)
    created = _created_task(live_server, "Model effort create")
    assert created["execution_overrides"] == {"model": "opus", "effort": "high"}, created
    assert created["model_override"] == "opus", created
    assert created["reasoning_effort"] == "high", created


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-AUDIT-20261203-028"
)
def test_scheduled_task_create_default_omits_model_and_effort(
    page: Page,
    live_server: str,
) -> None:
    """A create that never opens the popup saves no override."""
    page.goto(f"{live_server}/tasks")
    _open_create_dialog(page)

    page.get_by_test_id("task-name-input").fill("Default model effort")
    page.get_by_test_id("task-prompt-input").fill("Summarize the day.")
    page.get_by_test_id("create-scheduled-task-submit").click()

    expect(_row_by_name(page, "Default model effort")).to_be_visible(timeout=30_000)
    tasks = httpx.get(f"{live_server}/v1/scheduled-tasks", timeout=10.0).json()["scheduled_tasks"]
    created = next(t for t in tasks if t["name"] == "Default model effort")
    assert created["execution_overrides"] == {}, created
    assert created["model_override"] is None, created
    assert created["reasoning_effort"] is None, created


def test_scheduled_task_edit_prefills_model_and_effort(
    page: Page,
    live_server: str,
) -> None:
    """The edit form shows the model and reasoning level of the loaded task."""
    claude_agent_id = _builtin_agent_id(live_server, "claude-native-ui")
    _create_task(
        live_server,
        claude_agent_id,
        "Prefill target",
        "FREQ=DAILY;BYHOUR=9;BYMINUTE=0",
        model_override="opus",
        reasoning_effort="high",
    )

    page.goto(f"{live_server}/tasks")
    row = _row_by_name(page, "Prefill target")
    expect(row).to_be_visible(timeout=30_000)
    row.hover()
    row.get_by_test_id("task-row-menu").click()
    page.get_by_test_id("task-edit").click()

    dialog = page.get_by_test_id("create-scheduled-task-dialog")
    expect(dialog).to_be_visible(timeout=30_000)
    trigger = _open_popup(page)
    expect(trigger).to_contain_text("Opus")
    expect(trigger).to_contain_text("High")
    expect(page.locator('[data-model-id="opus"]')).to_have_attribute("aria-checked", "true")
    expect(page.locator('[data-effort-level="high"]')).to_have_attribute("aria-checked", "true")


def test_scheduled_task_edit_switches_the_harness(
    page: Page,
    live_server: str,
) -> None:
    """The edit dialog can rebind an existing automation to another harness.

    Seeds a Codex task, switches it to Claude Code through the edit dialog's
    picker, and asserts the PERSISTED ``agent_id`` changed on the SAME task id —
    the whole point, since recreating the task would mint a new id and drop its
    run history. (The route tests cover what a switch does to the per-agent
    settings stored beside the binding.)
    """
    codex_agent_id = _builtin_agent_id(live_server, "codex-native-ui")
    claude_agent_id = _builtin_agent_id(live_server, "claude-native-ui")
    task_name = f"Switch me {uuid.uuid4().hex[:8]}"
    task_id = _create_task(
        live_server,
        codex_agent_id,
        task_name,
        "FREQ=DAILY;BYHOUR=9;BYMINUTE=0",
    )

    page.goto(f"{live_server}/tasks")
    row = _row_by_name(page, task_name)
    expect(row).to_be_visible(timeout=30_000)
    row.hover()
    row.get_by_test_id("task-row-menu").click()
    page.get_by_test_id("task-edit").click()

    dialog = page.get_by_test_id("create-scheduled-task-dialog")
    expect(dialog).to_be_visible(timeout=30_000)
    # Seeded from the task's own agent, not the first listed one.
    expect(page.get_by_test_id("execution-defaults-trigger")).to_contain_text(
        "Codex", timeout=30_000
    )
    trigger = _open_popup(page)
    _account_row(page, claude_agent_id).click()
    _close_popup(page)
    expect(trigger).to_contain_text("Claude Code")
    page.get_by_test_id("create-scheduled-task-submit").click()

    expect(dialog).to_be_hidden(timeout=30_000)
    task = httpx.get(f"{live_server}/v1/scheduled-tasks/{task_id}", timeout=10.0).json()
    assert task["agent_id"] == claude_agent_id, task
    assert task["id"] == task_id, task


# An automation starts a fresh session each run, so the popup offers every mode a
# session can start with, including the launch-only "Don't ask" and "Bypass permissions".


def test_scheduled_task_create_persists_permission_mode(
    page: Page,
    live_server: str,
) -> None:
    """A broader permission mode is saved only after its owner confirmed it."""
    page.goto(f"{live_server}/tasks")
    _open_create_dialog(page)

    page.get_by_test_id("task-name-input").fill("Permission create")
    page.get_by_test_id("task-prompt-input").fill("Summarize the day.")
    _open_popup(page)
    chip = page.get_by_test_id("execution-defaults-permission-chip")
    chip.click()
    page.get_by_role("menuitemradio", name="Accept edits", exact=True).click()
    expect(chip).to_have_accessible_name("Permissions: Accept edits")
    _close_popup(page)
    page.get_by_test_id("create-scheduled-task-submit").click()
    page.get_by_role("button", name="Allow and save", exact=True).click()

    expect(_row_by_name(page, "Permission create")).to_be_visible(timeout=30_000)
    tasks = httpx.get(f"{live_server}/v1/scheduled-tasks", timeout=10.0).json()["scheduled_tasks"]
    created = next(t for t in tasks if t["name"] == "Permission create")
    assert created["permission_mode"] == "acceptEdits", created


def test_scheduled_task_create_default_omits_permission_mode(
    page: Page,
    live_server: str,
) -> None:
    """Leaving the permissions on Inherit saves no mode."""
    page.goto(f"{live_server}/tasks")
    _open_create_dialog(page)

    page.get_by_test_id("task-name-input").fill("Default permission")
    page.get_by_test_id("task-prompt-input").fill("Summarize the day.")
    page.get_by_test_id("create-scheduled-task-submit").click()

    expect(_row_by_name(page, "Default permission")).to_be_visible(timeout=30_000)
    tasks = httpx.get(f"{live_server}/v1/scheduled-tasks", timeout=10.0).json()["scheduled_tasks"]
    created = next(t for t in tasks if t["name"] == "Default permission")
    assert created["permission_mode"] is None, created


def test_scheduled_task_edit_prefills_permission_mode(
    page: Page,
    live_server: str,
) -> None:
    """The edit form shows the launch-only mode of the loaded task."""
    claude_agent_id = _builtin_agent_id(live_server, "claude-native-ui")
    _create_task(
        live_server,
        claude_agent_id,
        "Permission prefill",
        "FREQ=DAILY;BYHOUR=9;BYMINUTE=0",
        permission_mode="bypassPermissions",
    )

    page.goto(f"{live_server}/tasks")
    row = _row_by_name(page, "Permission prefill")
    expect(row).to_be_visible(timeout=30_000)
    row.hover()
    row.get_by_test_id("task-row-menu").click()
    page.get_by_test_id("task-edit").click()

    dialog = page.get_by_test_id("create-scheduled-task-dialog")
    expect(dialog).to_be_visible(timeout=30_000)
    _open_popup(page)
    expect(page.get_by_test_id("execution-defaults-permission-chip")).to_have_accessible_name(
        "Permissions: Bypass permissions"
    )
