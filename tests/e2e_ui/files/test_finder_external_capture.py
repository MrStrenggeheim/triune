"""Authorized answer captures open real patches without crossing turns or actors."""

from __future__ import annotations

import json
import re
from pathlib import Path

import httpx
import pytest
from playwright.sync_api import Browser, Page, expect

from tests._helpers.browser import user_page
from tests.e2e_ui.files.test_workbench_ownership import (
    Ownership,
    _seed_confirmed_prompt,
)
from tests.e2e_ui.files.test_workbench_ownership import ownership as ownership


@pytest.mark.parametrize("mixed", [True, False], ids=["mixed", "all-outside"])
@pytest.mark.parametrize("opening", ["same", "beside"])
def test_answer_external_capture_keeps_scope_and_turn(
    page: Page,
    browser: Browser,
    ownership: Ownership,
    tmp_path: Path,
    output_path: str,
    mixed: bool,
    opening: str,
) -> None:
    """Owners see captured external patches; editors see only scoped nonempty diffs."""
    chat = ownership.chats[0]
    client = ownership.client
    resources = f"/v1/sessions/{chat}/resources/environments/default"
    external = tmp_path / "owner-only.txt"
    assert not external.exists()
    screenshots = Path(output_path)
    screenshots.mkdir(parents=True, exist_ok=True)
    live_reads: list[str] = []
    page.on(
        "request",
        lambda request: (
            live_reads.append(request.url)
            if "/filesystem/" in request.url and external.name in request.url
            else None
        ),
    )

    def post(turn: str, kind: str, data: dict) -> None:
        client.post(
            f"/v1/sessions/{chat}/events",
            json={
                "type": "external_conversation_item",
                "data": {
                    "item_type": kind,
                    "item_data": data,
                    "response_id": f"codex_{turn}",
                    "source_id": f"external-qa:{turn}:{kind}:{data.get('role', '')}",
                },
            },
        ).raise_for_status()

    def patch(path: str, before: str, after: str) -> str:
        return (
            f"diff --git a/{path} b/{path}\n--- a/{path}\n+++ b/{path}\n"
            f"@@ -1 +1 @@\n-{before}\n+{after}\n"
        )

    for turn, before in [
        ("unconfirmed", "original"),
        ("first", "original"),
        ("none", ""),
        ("second", "first"),
    ]:
        if turn == "unconfirmed":
            post(
                turn,
                "message",
                {
                    "role": "user",
                    "user_authored": False,
                    "content": [{"type": "input_text", "text": "Unconfirmed input"}],
                },
            )
        else:
            _seed_confirmed_prompt(
                chat, f"codex_{turn}", f"Review {turn}", f"external-qa:{turn}:message:user"
            )
        if turn != "none":
            call = f"codex_turn_diff_{turn}"
            post(
                turn,
                "function_call",
                {
                    "agent": "codex-native-ui",
                    "name": "turn_diff",
                    "call_id": call,
                    "arguments": "{}",
                },
            )
            receipt = patch(str(external), f"external-{before}", f"external-{turn}")
            if mixed or turn == "first":
                receipt += patch("same.txt", f"inside-{before}", f"inside-{turn}")
            post(turn, "function_call_output", {"call_id": call, "output": receipt})
        post(
            turn,
            "message",
            {
                "role": "assistant",
                "agent": "codex-native-ui",
                "phase": "final_answer",
                "content": [{"type": "output_text", "text": f"Finished {turn}"}],
            },
        )

    # The strongest non-owner grant must not inherit the owner's absolute-path access.
    editor_email = "finder-editor@example.test"
    client.put(
        f"/v1/sessions/{chat}/permissions",
        json={
            "user_id": editor_email,
            "level": 2,
        },
    ).raise_for_status()
    with httpx.Client(
        base_url=ownership.base,
        headers={"X-Forwarded-Email": editor_email},
        trust_env=False,
        timeout=30,
    ) as editor:
        scoped_response = editor.get(
            resources + "/changes",
            params={
                "source": "agent",
                "baseline": "last_turn",
                "turn_id": "codex_second",
            },
        )
        assert scoped_response.status_code == 200, scoped_response.text
        scoped = scoped_response.json()
        assert {row["path"] for row in scoped["data"]} == ({"same.txt"} if mixed else set())
        assert str(external) not in json.dumps(scoped)
        denied = editor.get(
            resources + "/agent-diff",
            params={
                "path": str(external),
                "baseline": "last_turn",
                "turn_id": "codex_second",
            },
        )
        assert denied.status_code == 403
        assert "external-first" not in denied.text and "external-second" not in denied.text

    page.set_viewport_size({"width": 1440, "height": 960})
    page.add_init_script(f"localStorage.setItem('triune:file-opening','{opening}')")
    page.goto(f"{ownership.base}/c/{chat}")
    no_edit = page.locator('[data-message-id="codex_none"]')
    expect(no_edit.get_by_role("button", name="View changes")).to_have_count(0)
    for turn, before in [("second", "first"), ("first", "original"), ("second", "first")]:
        page.get_by_role("tab", name="ownership-a", exact=True).click()
        answer = page.locator(f'[data-message-id="codex_{turn}"]')
        answer.hover()
        page.screenshot(path=str(screenshots / f"answer-before-open-{turn}.png"))
        expect(answer.get_by_role("button", name="View changes")).to_be_visible(timeout=20_000)
        answer.get_by_role("button", name="View changes").click()
        finder = page.get_by_role("tabpanel", name="Finder", exact=True).filter(visible=True)
        expect(finder.get_by_role("button", name="Changes", exact=True)).to_have_attribute(
            "aria-pressed", "true"
        )
        page.screenshot(path=str(screenshots / f"finder-before-selection-{turn}.png"))
        viewer = page.get_by_test_id("file-viewer").filter(visible=True)
        expect(viewer).to_be_visible(timeout=20_000)
        # A patch is already rendered before any explicit file selection.
        expect(viewer).to_contain_text(re.compile(rf"-(?:inside|external)-{before}"))
        expect(viewer).to_contain_text(re.compile(rf"\+(?:inside|external)-{turn}"))
        page.screenshot(path=str(screenshots / f"automatic-patch-{turn}.png"))
        external_row = finder.get_by_text(external.name, exact=True)
        expect(external_row).to_be_visible(timeout=20_000)
        external_row.click()
        expect(viewer).to_contain_text(f"-external-{before}", timeout=20_000)
        expect(viewer).to_contain_text(f"+external-{turn}")
        page.screenshot(path=str(screenshots / f"selected-{turn}.png"))
        page.reload()
        expect(viewer).to_contain_text(f"-external-{before}", timeout=20_000)
        expect(viewer).to_contain_text(f"+external-{turn}")
        page.screenshot(path=str(screenshots / f"reloaded-{turn}.png"))

    unconfirmed = page.locator('[data-message-id="codex_unconfirmed"]')
    expect(unconfirmed.get_by_role("button", name="View changes")).to_have_count(0)
    with user_page(
        browser,
        headers={"X-Forwarded-Email": editor_email},
        viewport={"width": 1440, "height": 960},
    ) as restricted:

        def capture_availability(response):
            return "/changes?" in response.url and "capture_turn_ids=" in response.url

        with restricted.expect_response(capture_availability) as availability:
            restricted.goto(f"{ownership.base}/c/{chat}")
        assert availability.value.status == 200
        available = availability.value.json()["available_turn_ids"]
        assert (scoped["turn_id"] in available) == mixed
        answer = restricted.locator('[data-message-id="codex_second"]')
        answer.hover()
        if mixed:
            expect(answer.get_by_role("button", name="View changes")).to_be_visible(timeout=20_000)
            answer.get_by_role("button", name="View changes").click()
            finder = restricted.get_by_role("tabpanel", name="Finder", exact=True).filter(
                visible=True
            )
            expect(finder).not_to_contain_text(external.name)
            expect(finder).not_to_contain_text("external-first")
            expect(finder).not_to_contain_text("external-second")
            viewer = restricted.get_by_test_id("file-viewer").filter(visible=True)
            expect(viewer).to_contain_text("+inside-second", timeout=20_000)
            expect(viewer).not_to_contain_text("external-")
        else:
            expect(answer.get_by_role("button", name="View changes")).to_have_count(0)
            with restricted.expect_response(capture_availability):
                restricted.reload()
            expect(answer.get_by_role("button", name="View changes")).to_have_count(0)
        restricted.screenshot(path=str(screenshots / "editor-scoped-finder.png"))

    # Age an already selected capture without depending on transcript pagination.
    for index in range(21):
        later = f"later-{index}"
        _seed_confirmed_prompt(
            chat,
            f"codex_{later}",
            f"No-edit request {index}",
            f"external-qa:{later}:message:user",
        )
        post(
            later,
            "message",
            {
                "role": "assistant",
                "agent": "codex-native-ui",
                "phase": "final_answer",
                "content": [{"type": "output_text", "text": f"Finished {later}"}],
            },
        )
    page.reload()
    viewer = page.get_by_test_id("file-viewer").filter(visible=True)
    expect(viewer).to_contain_text("-external-first", timeout=20_000)
    expect(viewer).to_contain_text("+external-second")
    expect(viewer).not_to_contain_text("later-")
    page.screenshot(path=str(screenshots / "older-than-chat-window.png"))
    assert not live_reads, f"Captured external patch triggered live filesystem reads: {live_reads}"
