# Modified for Triune.
"""Recorded native-command projection through the real Activity panel."""

from __future__ import annotations

import json
import subprocess

import httpx
from playwright.sync_api import Page, expect

from tests._helpers.polling import poll_until


def test_activity_keeps_commands_without_shell_identity_in_history(
    page: Page, seeded_session: tuple[str, str]
) -> None:
    base, session_id = seeded_session
    commands = (
        ("turn-a", "printf first-output"),
        ("turn-a", "printf failure-output; exit 7"),
        ("turn-b", "printf first-output"),
    )
    with httpx.Client(base_url=base, timeout=30) as client:
        for index, (turn, command) in enumerate(commands):
            result = subprocess.run(
                ["sh", "-c", command], capture_output=True, text=True, check=False
            )
            call_id = f"shell-{index}"
            for kind, data in (
                (
                    "function_call",
                    {
                        "name": "exec_command",
                        "agent": "codex-native-ui",
                        "call_id": call_id,
                        "arguments": json.dumps({"cmd": command}),
                    },
                ),
                (
                    "function_call_output",
                    {
                        "call_id": call_id,
                        "output": json.dumps(
                            {"exit_code": result.returncode, "stdout": result.stdout}
                        ),
                    },
                ),
            ):
                response = client.post(
                    f"/v1/sessions/{session_id}/events",
                    json={
                        "type": "external_conversation_item",
                        "data": {"item_type": kind, "item_data": data, "response_id": turn},
                    },
                )
                assert response.status_code == 202, response.text
        poll_until(
            lambda: (
                len(
                    [
                        row
                        for row in client.get(f"/v1/sessions/{session_id}/activity").json()["data"]
                        if row["state"] == "exited" and row.get("turn_id") in {"turn-a", "turn-b"}
                    ]
                )
                == 3
            ),
            timeout_s=15,
            interval_s=0.1,
        )

    page.goto(f"{base}/c/{session_id}")
    page.get_by_test_id("header-conversation-actions").click()
    page.get_by_role("menuitem", name="Open activity resources").click()
    shells = page.get_by_role("list", name="Shells", exact=True)
    expect(shells.locator("li")).to_have_count(0)
    history = page.get_by_role("list", name="Commands", exact=True)
    disclosure = history.get_by_role(
        "button", name="Expand activity · Commands without a recorded shell"
    )
    expect(disclosure).to_have_attribute("aria-expanded", "false")
    disclosure.press("Enter")
    command_rows = history.get_by_role("button", name="printf first-output", exact=True)
    expect(command_rows).to_have_count(2)
    failed = history.get_by_role("button", name="printf failure-output; exit 7", exact=True)
    expect(failed).to_have_attribute("aria-expanded", "false")
    expect(history.locator("[data-tool-section]")).to_have_count(0)
    failed.press("Enter")
    expect(history.locator('[data-tool-section="input"]')).to_contain_text("printf failure-output")
    expect(history.locator('[data-tool-section="output"]')).to_contain_text("failure-output")
    command_rows.first.click()
    command_rows.nth(1).click()
    expect(history.get_by_text("Exit code: 7", exact=True)).to_be_visible()
    output_boxes = history.locator('[data-tool-section="output"]')
    expect(output_boxes.locator("pre").filter(has_text="failure-output")).to_be_visible()
    expect(history.get_by_text("Exit code: 0", exact=True)).to_have_count(2)
    expect(output_boxes.locator("pre").filter(has_text="first-output")).to_have_count(2)
