# Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
"""Exercise the built picker against both native runners and a private model gateway."""

import json
import os
from contextlib import contextmanager
from pathlib import Path

import pytest
from playwright.sync_api import Browser, Locator, expect

from omnigent.server.execution_defaults import CODEX_ARGS
from tests._helpers.browser import user_page
from tests._helpers.session import send_user_text
from tests.e2e.conftest import _mock_llm_server_process, configure_mock_llm, get_mock_requests
from tests.e2e.test_codex_rotated_bridge_relaunch_e2e import _get, _wait
from tests.e2e.test_host_claude_native_e2e import _claude_native_agent_id
from tests.e2e.test_host_codex_native_e2e import _codex_native_agent_id, _poll_for_assistant_marker
from tests.e2e.test_native_harness_switch import native_switch_stack
from tests.e2e_ui.conftest import _BUILD_OUTPUT
from tests.helpers.ui_configuration import validate_native_claude_mock_routing


@pytest.mark.posix_only
@pytest.mark.timeout(300)
def test_idle_picker_round_trip_and_fork(
    browser: Browser, tmp_path: Path, claude_managed_settings: None
) -> None:
    dist = Path(os.environ.get("OMNIGENT_WEB_UI_DIST", _BUILD_OUTPUT)).resolve()
    assert (dist / "index.html").is_file(), "Build the SPA or set OMNIGENT_WEB_UI_DIST"
    reviewer = tmp_path / "review.yaml"
    reviewer.write_text(
        "name: release-review\nprompt: Review this release.\nexecutor:\n  harness: claude-native\n"
    )
    prompt, reply = "Remember the blue lantern.", "Blue lantern recorded."
    draft = "Unsent draft for the original chat"
    branch = "Confirm this message reached the separate conversation."
    answer = "Only the fork received this message."
    with contextmanager(_mock_llm_server_process)(tmp_path) as mock:
        validate_native_claude_mock_routing(mock)
        for text, response in ((prompt, reply), (branch, answer)):
            configure_mock_llm(mock, [{"text": response}], key=text, match=text)
        with (
            native_switch_stack(
                tmp_path, mock, web_dist=dist, extra_args=("--agent", str(reviewer))
            ) as (client, host, workspace),
            user_page(
                browser,
                headers={"x-omnigent-background-session-titles": "off"},
                viewport={"width": 1440, "height": 940},
            ) as page,
        ):
            codex, claude = _codex_native_agent_id(client), _claude_native_agent_id(client)
            created = client.post(
                "/v1/sessions",
                json={
                    "host_id": host.host_id,
                    "agent_id": codex,
                    "workspace": str(workspace),
                    "title": "Release check",
                    "terminal_launch_args": CODEX_ARGS["ask-for-approval"],
                },
            )
            created.raise_for_status()
            sid = created.json()["id"]
            path = f"/v1/sessions/{sid}"
            url = str(client.base_url).rstrip("/")
            send_user_text(client, session_id=sid, text=prompt)
            _poll_for_assistant_marker(client, session_id=sid, marker=reply, timeout=60)
            _wait(lambda: _get(client, path)["status"] == "idle", "idle Codex", 20)

            def sessions() -> set[str]:
                return {row["id"] for row in _get(client, "/v1/sessions?visibility=all")["data"]}

            baseline = sessions()
            page.goto(f"{url}/c/{sid}")
            expect(page.get_by_text(reply, exact=True)).to_be_visible()
            composer = page.get_by_role("textbox", name="Message the agent", exact=True)
            composer.fill(draft)
            picker = page.get_by_test_id("composer-config-gear")
            rows = page.locator('[role="menuitemcheckbox"][data-agent-id]')
            review = page.get_by_role("dialog", name="Allow broader permissions?")

            def menu(agent: str) -> None:
                expect(composer).to_be_enabled()
                expect(composer).to_have_value(draft)
                expect(picker).to_be_enabled()
                if not rows.first.is_visible():
                    picker.click()
                expect(row(agent)).to_have_attribute("aria-checked", "true")

            def row(agent: str) -> Locator:
                return page.locator(f'[data-agent-id="{agent}"][data-account-id="default"]')

            def switch(button: Locator, agent: str, *, ask: bool = False) -> None:
                with page.expect_response(f"{url}{path}/switch-agent", timeout=60000) as event:
                    button.click()
                result = event.value
                if ask:
                    assert (
                        result.status == 409
                        and result.json()["error"]["code"] == "permission_confirmation_required"
                    )
                    expect(review).to_be_visible()
                    return
                assert result.ok, result.text()
                assert result.json()["session_id"] == sid and result.json()["agent_id"] == agent
                expect(page).to_have_url(f"{url}/c/{sid}")
                if rows.first.is_visible():
                    page.keyboard.press("Escape")
                    expect(rows.first).not_to_be_visible()
                menu(agent)

            menu(codex)
            for cycle in range(3):
                switch(row(claude), claude)
                switch(row(codex), codex, ask=True)
                if cycle == 0:
                    runner = _get(client, path)["runner_id"]
                    review.get_by_role("button", name="Cancel").click()
                    menu(claude)
                    assert _get(client, path)["runner_id"] == runner
                    switch(row(codex), codex, ask=True)
                switch(review.get_by_role("button", name="Allow and switch"), codex)
                assert sessions() == baseline

            original = _get(client, f"{path}/items")["data"]
            target = rows.filter(has_text="Release-review")
            expect(target).to_contain_text("Fork…")
            target.click()
            dialog = page.get_by_test_id("fork-session-dialog")
            expect(dialog.get_by_test_id("fork-session-agent-select")).to_contain_text(
                "Release-review"
            )
            assert sessions() == baseline
            with page.expect_response(f"{url}{path}/fork") as fork:
                dialog.get_by_test_id("fork-session-submit").click()
            assert fork.value.status == 201, fork.value.text()
            child = fork.value.json()["id"]
            assert child not in baseline and sessions() == baseline | {child}
            expect(page).to_have_url(f"{url}/c/{child}")
            expect(composer).to_have_value("")
            expect(page.get_by_text(reply, exact=True).filter(visible=True)).to_be_visible()
            assert _get(client, f"/v1/sessions/{child}/agent")["name"].startswith("release-review")
            composer.fill(branch)
            page.get_by_role("button", name="Send", exact=True).click()
            expect(page.get_by_text(answer, exact=True).filter(visible=True)).to_be_visible(
                timeout=60000
            )
            requests = get_mock_requests(mock)
            assert draft not in json.dumps(requests)
            assert any(
                all(
                    json.dumps(req.get("messages")).count(marker) == 1
                    for marker in (prompt, reply, branch)
                )
                for req in requests
            )
            page.get_by_role("link", name="Release check", exact=True).click()
            expect(page).to_have_url(f"{url}/c/{sid}")
            expect(composer).to_have_value(draft)
            assert _get(client, f"{path}/items")["data"] == original
