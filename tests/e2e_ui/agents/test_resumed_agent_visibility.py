# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
# Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
"""The composer shelf and Orchestration agree on each background agent's newest run.

The events are the ones the Claude forwarder posts while agents stop, finish and are resumed
under the same identity. Desktop and phone are two devices that watch the same chat.
"""

from __future__ import annotations

import re
from pathlib import Path
from typing import Any

import httpx
from playwright.sync_api import Browser, Page, expect

from tests._helpers.browser import user_page

_TITLE = "Background agents"
_LIMIT = "You've hit your limit · resets 8pm (UTC)"
_ANSWER = "The parser is fine."
_RESTARTED = "Claude was closed or restarted while this agent was working."
_AGENTS = {
    "a1": "Read the parser",
    "b2": "Run the long tests",
    "c3": "Check the docs",
}


class _Chat:
    """A chat whose agents report their runs the way the Claude forwarder does."""

    def __init__(self, base_url: str, session_id: str) -> None:
        self.api = f"{base_url}/v1/sessions"
        self.url = f"{base_url}/c/{session_id}"
        self.session_id = session_id
        self.children: dict[str, str] = {}
        chat = {"title": _TITLE, "labels": {"omnigent.wrapper": "claude-code-native-ui"}}
        httpx.patch(f"{self.api}/{session_id}", json=chat, timeout=30).raise_for_status()

    def _post(self, session_id: str, event: str, data: dict[str, Any]) -> dict[str, Any]:
        response = httpx.post(
            f"{self.api}/{session_id}/events", json={"type": event, "data": data}, timeout=30
        )
        response.raise_for_status()
        return response.json()

    def launch(self, agent: str) -> None:
        data = {
            "subagent_id": agent,
            "agent_type": "general-purpose",
            "description": _AGENTS[agent],
            "tool_use_id": f"toolu_{agent}",
        }
        started = self._post(self.session_id, "external_subagent_start", data)
        self.children[agent] = started["child_session_id"]

    def launch_codex(self, agent: str) -> None:
        data = {"thread_id": f"thread-{agent}", "agent_nickname": _AGENTS[agent]}
        started = self._post(self.session_id, "external_codex_subagent_start", data)
        self.children[agent] = started["child_session_id"]

    def codex_turn(self, agent: str, status: str) -> None:
        data = {"status": status, "response_id": "codex_turn"}
        self._post(self.children[agent], "external_session_status", data)

    def answer(self, agent: str) -> None:
        content = [{"type": "output_text", "text": _ANSWER}]
        data = {
            "item_type": "message",
            "item_data": {"role": "assistant", "agent": "agent", "content": content},
            "response_id": "codex_turn",
        }
        self._post(self.children[agent], "external_conversation_item", data)

    def stored_events(self, agent: str) -> list[str]:
        items = httpx.get(f"{self.api}/{self.children[agent]}/items", timeout=30).json()["data"]
        return [item["event_type"] for item in items if item["type"] == "resource_event"]

    def idle(self, agent: str) -> None:
        self._post(self.children[agent], "subagent.status", {"idle": True})

    def work(self, agent: str, run: str) -> None:
        data = {"status": "running", **({"run": {"id": run}} if run else {})}
        self._post(self.children[agent], "external_session_status", data)

    def end(self, agent: str, run: str, outcome: str, reason: str | None = None) -> None:
        # The chat has read the report, which hides an ended agent from the shelf.
        end = {"id": run, "outcome": outcome, "report_received": True}
        if reason:
            end["reason"] = reason
        self._post(self.children[agent], "subagent.status", {"idle": True, "run": end})


def _open(browser_page: Page, chat: _Chat) -> Page:
    # The fixture has no shell runtime, and on a phone the notice about it covers the tabs.
    notices = browser_page.get_by_role("region", name="Notifications", exact=True)
    hide = notices.get_by_role("button", name="Hide notification", exact=True).first
    browser_page.add_locator_handler(hide, lambda button: button.click())
    browser_page.goto(chat.url)
    browser_page.get_by_role("button", name="Open view", exact=True).click(timeout=60_000)
    browser_page.get_by_role("menuitem", name="Orchestration", exact=True).click()
    return browser_page


def _expect_both_views(
    page: Page, chat: _Chat, picture: Path, **states: tuple[str, str | None]
) -> None:
    """Check every agent's label and reason, and that the shelf counts the working ones."""
    page.get_by_role("tab", name=_TITLE, exact=True).click()
    working = sum(label == "Running" for label, _ in states.values())
    pill = page.get_by_test_id("subagent-task-pill")
    if working:
        noun = "sub-agent" if working == 1 else "sub-agents"
        expect(pill).to_have_accessible_name(f"{working} {noun}: {working} active", timeout=20_000)
    else:
        expect(pill).to_have_count(0, timeout=20_000)
    page.screenshot(path=f"{picture}-shelf.png")
    page.get_by_role("tab", name="Orchestration", exact=True).click()
    for agent, (label, reason) in states.items():
        row = page.locator(f'[data-agent-id="{chat.children[agent]}"]')
        expect(row).to_contain_text(_AGENTS[agent], timeout=20_000)
        expect(row).to_contain_text(label, timeout=20_000)
        if reason:
            expect(row).to_contain_text(reason)
    page.screenshot(path=f"{picture}-orchestration.png")


def test_both_views_follow_every_agents_newest_run_on_two_devices(
    browser: Browser, seeded_session: tuple[str, str], tmp_path: Path
) -> None:
    chat = _Chat(*seeded_session)
    for agent in _AGENTS:
        chat.launch(agent)
        chat.work(agent, "first")
    working = ("Running", None)
    with (
        user_page(browser, headers={}, viewport={"width": 1365, "height": 1000}) as desktop,
        user_page(
            browser,
            headers={},
            viewport={"width": 390, "height": 844},
            has_touch=True,
            is_mobile=True,
        ) as phone,
    ):
        devices = {"desktop": _open(desktop, chat), "phone": _open(phone, chat)}

        def expect_everywhere(step: str, **states: tuple[str, str | None]) -> None:
            for device, page in devices.items():
                _expect_both_views(page, chat, tmp_path / f"{step}-{device}", **states)

        expect_everywhere("1-working", a1=working, b2=working, c3=working)

        chat.end("a1", "first", "failed", _LIMIT)
        chat.end("b2", "first", "completed")
        chat.end("c3", "first", "cancelled", _RESTARTED)
        stopped = ("Stopped", _RESTARTED)
        expect_everywhere("2-ended", a1=("Failed", _LIMIT), b2=("Completed", None), c3=stopped)

        # Nothing launches again: the agents keep their identity and get new runs.
        chat.work("a1", "second")
        chat.work("b2", "second")
        expect_everywhere("3-resumed", a1=working, b2=working, c3=stopped)
        for page in devices.values():
            page.reload()
        expect_everywhere("4-reloaded", a1=working, b2=working, c3=stopped)

        chat.end("a1", "second", "completed")
        expect_everywhere("5-one-finished", a1=("Completed", None), b2=working, c3=stopped)


def test_command_follows_the_child_turn(page: Page, seeded_session: tuple[str, str]) -> None:
    chat = _Chat(*seeded_session)
    chat.launch_codex("c3")
    chat.codex_turn("c3", "running")
    child = chat.children["c3"]
    chat._post(
        child,
        "external_conversation_item",
        {
            "response_id": "codex_turn",
            "item_type": "function_call",
            "item_data": {
                "agent": "codex-native-ui",
                "call_id": "call_docs",
                "name": "shell",
                "arguments": '{"command":"check-docs"}',
            },
        },
    )
    chat._post(
        child,
        "external_session_background_tasks",
        {
            "background_task_count": 1,
            "background_tasks": [
                {
                    "session_id": child,
                    "turn_id": "codex_turn",
                    "source": "codex_native",
                    "resource_id": "call_docs",
                    "status": "running",
                }
            ],
        },
    )
    _open(page, chat)
    command = page.locator("[data-shell-id]").filter(has_text="check-docs")
    expect(command).to_be_visible(timeout=20_000)
    for density in ("comfortable", "compact"):
        page.locator("html").evaluate("(el, value) => el.dataset.listDensity = value", density)
        agent = page.locator(f'[data-agent-id="{child}"]')
        expect(agent).to_contain_text("Running")
        expect(command).to_contain_text("Running")
        page.get_by_role("tab", name=_TITLE, exact=True).click()
        pill = page.get_by_test_id("subagent-task-pill")
        expect(pill).to_have_accessible_name("1 sub-agent: 1 active")
        page.get_by_role("tab", name="Orchestration", exact=True).click()
    chat._post(child, "external_session_background_tasks", {"background_task_count": 0})
    page.reload()
    expect(command).to_contain_text("Unknown", timeout=20_000)
    expect(agent).to_contain_text("Running")


def test_a_stored_run_end_adds_no_row_to_the_agents_own_chat(
    page: Page, seeded_session: tuple[str, str]
) -> None:
    chat = _Chat(*seeded_session)
    chat.launch("a1")
    chat.launch("b2")
    chat.launch_codex("c3")
    # A runner that predates runs reports only that its agent is idle, so nothing is stored.
    ends = {
        "b2": lambda: chat.idle("b2"),
        "a1": lambda: chat.end("a1", "first", "failed", _LIMIT),
        "c3": lambda: chat.codex_turn("c3", "idle"),
    }
    chat.work("a1", "first")
    chat.work("b2", "")
    chat.codex_turn("c3", "running")
    log = page.get_by_role("log")

    def rows() -> str:
        expect(log).to_contain_text(_ANSWER, timeout=60_000)
        expect(page.get_by_test_id("working-indicator")).to_have_count(0, timeout=20_000)
        return re.sub(r"\d+:\d\d", "", log.inner_text())

    shown: dict[str, set[str]] = {}
    for agent, end in ends.items():
        chat.answer(agent)
        page.goto(chat.url.replace(chat.session_id, chat.children[agent]))
        expect(page.get_by_test_id("working-indicator")).to_be_visible(timeout=60_000)
        end()
        live = rows()
        page.reload()
        shown[agent] = {live, rows()}
    assert shown["a1"] == shown["c3"] == shown["b2"]
    assert {agent: chat.stored_events(agent) for agent in ends} == {
        "b2": [],
        "a1": ["session.subagent.native-attempt-ended"],
        "c3": ["session.subagent.native-attempt-ended"],
    }
