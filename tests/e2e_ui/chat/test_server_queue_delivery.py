"""Verify durable follow-ups from the real composer with the sending browser closed.

SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
"""

from __future__ import annotations

import json
import os
from pathlib import Path
from uuid import uuid4

import httpx
import pytest
from playwright.sync_api import BrowserType, Response, Route, expect

from tests._helpers.polling import poll_until
from tests._helpers.server_runner import server_runner
from tests.e2e.conftest import (
    configure_mock_llm,
    create_runner_bound_session,
    get_mock_requests,
    register_inline_agent,
)
from tests.e2e.test_message_queue_closed_client import _UPLOADED_AGENT_BOOTSTRAP
from tests.e2e_ui.chat.test_always_steer import (
    _record_message_posts,
    _release_gate,
    _send,
    _wait_for_gate,
)


@pytest.mark.parametrize("retry", [False, True], ids=["accepted", "retry"])
@pytest.mark.timeout(150)
def test_composer_delivers_after_browser_exit(
    tmp_path: Path,
    built_spa: None,
    mock_llm_server_url: str,
    browser_type: BrowserType,
    browser_type_launch_args: dict,
    output_path: str,
    retry: bool,
) -> None:
    mock = mock_llm_server_url
    model = f"closed-composer-{uuid4().hex}"
    direct = "Hold this first composer turn."
    followup = "Read the attached queue note."
    reply = "The queued turn finished."
    attachment = b"synthetic queued attachment"
    evidence = Path(output_path)
    evidence.mkdir(parents=True, exist_ok=True)
    configure_mock_llm(
        mock, [{"block": True, "text": "First turn finished."}, {"text": reply}], key=model
    )
    dist = Path(__file__).resolve().parents[3] / "omnigent/server/static/web-ui"
    with (
        server_runner(
            tmp_path / "stack",
            server_bootstrap=_UPLOADED_AGENT_BOOTSTRAP,
            server_env={"OMNIGENT_WEB_UI_DIST": os.environ.get("OMNIGENT_WEB_UI_DIST", str(dist))},
        ) as stack,
        httpx.Client(base_url=stack.base_url, trust_env=False, timeout=10) as observer,
    ):
        stack.start_runner(env={"OPENAI_AGENTS_DISABLE_TRACING": "1"})
        agent = register_inline_agent(
            observer,
            name=model,
            harness="openai-agents",
            model=model,
            profile="",
            prompt="Answer briefly.",
            mock_llm_base_url=f"{mock}/v1",
        )
        session_id = create_runner_bound_session(
            observer, agent_name=agent, runner_id=stack.runner_id
        )
        url = f"{stack.base_url}/c/{session_id}"
        api = f"/v1/sessions/{session_id}"
        queue_url = f"{stack.base_url}{api}/queued-messages"
        receipts: list[int] = []
        attempted_ids: list[str] = []

        def capture_receipt(response: Response) -> None:
            if response.url == queue_url and response.request.method == "POST":
                receipts.append(response.status)
                attempted_ids.append(response.request.post_data_json["stableId"])

        def queued_rows() -> list[dict]:
            return observer.get(queue_url).raise_for_status().json()["data"]

        with browser_type.launch(**browser_type_launch_args) as sender:
            profile = sender.new_context()
            page = profile.new_page()
            page.on("response", capture_receipt)
            direct_posts = _record_message_posts(page, session_id)
            page.goto(url)
            expect(page.get_by_label("Message the agent")).to_be_visible(timeout=30_000)
            open_tab = profile.new_page()
            with open_tab.expect_response(
                lambda response: response.url == queue_url and response.request.method == "GET"
            ) as initial_queue:
                open_tab.goto(url)
            assert initial_queue.value.json()["data"] == []
            open_strip = open_tab.get_by_test_id("composer-queued-strip")
            expect(open_strip).to_have_count(0)
            _send(page, direct)
            _wait_for_gate(page, mock)
            expect(open_tab.locator('[data-role="user"]').filter(has_text=direct)).to_be_visible()
            if retry:

                def refuse_post(route: Route) -> None:
                    if route.request.method == "POST":
                        route.fulfill(status=503, json={"detail": "Temporary queue failure"})
                    else:
                        route.continue_()

                page.route(queue_url, refuse_post)
            page.locator('.chat-composer-form input[type="file"]').first.set_input_files(
                {"name": "note.txt", "mimeType": "text/plain", "buffer": attachment}
            )
            _send(page, followup)
            strip = page.get_by_test_id("composer-queued-strip")
            expect(strip).to_contain_text(followup)
            expect(strip).to_contain_text("note.txt")
            if retry:
                retry_button = strip.get_by_role("button", name="Retry queued message")
                expect(retry_button).to_be_visible()
                assert queued_rows() == []
                page.screenshot(path=evidence / "retry.png")
                page.unroute(queue_url, refuse_post)
                retry_button.click()
            expect(strip).not_to_contain_text("Saving…")
            queued = queued_rows()
            page.screenshot(path=evidence / "before-close.png")
            assert direct_posts == [direct]
            if queued:
                expect(open_strip).to_contain_text(followup, timeout=30_000)
                expect(open_strip).to_contain_text("note.txt")
                # Browser.new_page creates an independent context with empty local storage.
                other_tab = sender.new_page()
                other_tab.goto(url)
                other_strip = other_tab.get_by_test_id("composer-queued-strip")
                expect(other_strip).to_contain_text(followup, timeout=30_000)
                expect(other_strip).to_contain_text("note.txt")
                other_tab.screenshot(path=evidence / "pending-in-new-client.png")

        assert not sender.is_connected()
        _release_gate(mock)

        def items() -> list[dict]:
            response = observer.get(api + "/items", params={"limit": 1000})
            return response.raise_for_status().json()["data"]

        def delivered() -> bool:
            return any(
                row.get("role") == "assistant" and reply in json.dumps(row) for row in items()
            )

        try:
            # Only the mock provider is polled until the second turn reaches it.
            poll_until(lambda: len(get_mock_requests(mock, key=model)) >= 2, timeout_s=30)
            poll_until(delivered, timeout_s=30)
        finally:
            # Take these observations before any new tab can reconnect or drain the queue.
            saved = items()
            model_calls = get_mock_requests(mock, key=model)
            with browser_type.launch(**browser_type_launch_args) as reader:
                fresh = reader.new_page()
                fresh.goto(url)
                users = fresh.locator('[data-role="user"]')
                expect(users.filter(has_text=direct)).to_be_visible(timeout=30_000)
                bubble = users.filter(has_text=followup)
                if len(model_calls) == 2:
                    expect(bubble).to_have_count(1)
                    expect(
                        bubble.get_by_role("button", name="note.txt", exact=True)
                    ).to_be_visible()
                    expect(fresh.get_by_test_id("composer-queued-strip")).to_have_count(0)
                fresh.screenshot(path=evidence / "fresh-client.png")
                print(
                    f"queue POST statuses={receipts}, rows before close={len(queued)}, "
                    f"mock turns before reopening={len(model_calls)}, "
                    f"fresh follow-ups={bubble.count()}"
                )
        assert receipts == ([503, 201] if retry else [201])
        [accepted] = queued
        assert accepted["serverState"] == "accepted" and accepted["text"] == followup
        assert not accepted["dispatching"], "Retry must preserve the after-turn queue"
        assert set(attempted_ids) == {accepted["stableId"]}
        assert len(model_calls) == 2 and followup in json.dumps(model_calls[1])
        [first, second] = [row for row in saved if row.get("role") == "user"]
        assert direct in json.dumps(first) and followup in json.dumps(second)
        assert second["id"] == accepted["stableId"]
        [file_id] = [part["file_id"] for part in second["content"] if part["type"] == "input_file"]
        content = observer.get(f"{api}/resources/files/{file_id}/content")
        assert content.raise_for_status().content == attachment
        assert queued_rows() == []
        assert len(get_mock_requests(mock, key=model)) == 2
