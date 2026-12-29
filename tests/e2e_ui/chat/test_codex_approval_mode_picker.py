# Modified for Triune.
"""E2E: the Codex future-turn picker reads native-observed settings."""

from __future__ import annotations

import json
from urllib.parse import urlparse

import pytest
from playwright.sync_api import Page, Request, Route, expect

from tests.e2e_ui.conftest import fetch_with_retry

# Conversation-label key the server stamps after a confirmed switch.
_APPROVAL_MODE_LABEL_KEY = "triune.codex_native.next_turn_permissions_v1"


def _patch_session_as_codex_native(
    page: Page,
    session_id: str,
    *,
    approval_mode: str | None = None,
) -> list[dict]:
    """Accept versioned permission requests and report observations on the next GET."""
    requests: list[dict] = []

    def _handle(route: Route) -> None:
        nonlocal approval_mode
        request = route.request
        parsed = urlparse(request.url)
        if parsed.path not in {
            f"/v1/sessions/{session_id}",
            f"/v1/sessions/{session_id}/codex/next-turn-permissions/v1",
        }:
            route.continue_()
            return

        headers = {"content-type": "application/json"}
        if request.method == "GET":
            response = fetch_with_retry(route)
            payload = response.json()
            headers = {**response.headers, **headers}
        elif request.method == "POST" and parsed.path.endswith("/codex/next-turn-permissions/v1"):
            request_body = json.loads(request.post_data or "{}")
            requests.append(request_body)
            assert request_body["protocol"] == "codex-next-turn-permissions/v1"
            assert request_body["scope"] == "subsequent_turns"
            approval_mode = request_body["mode"]
            route.fulfill(
                status=200,
                headers=headers,
                body=json.dumps({**request_body, "status": "accepted"}),
            )
            return
        else:
            route.continue_()
            return

        labels = dict(payload.get("labels", {}))
        labels["triune.wrapper"] = "codex-native-ui"
        if approval_mode is not None:
            labels[_APPROVAL_MODE_LABEL_KEY] = approval_mode
        payload["labels"] = labels
        payload["harness"] = "codex"
        payload["llm_model"] = "gpt-5.5"
        route.fulfill(
            status=200,
            headers=headers,
            body=json.dumps(payload),
        )

    page.route("**/v1/sessions/**", _handle)
    return requests


@pytest.mark.parametrize("width", [390, 1440], ids=["phone", "desktop"])
def test_codex_native_approval_mode_switch_persists(
    page: Page,
    seeded_session: tuple[str, str],
    width: int,
) -> None:
    """Only native observations can change the displayed next-turn permissions."""
    base_url, session_id = seeded_session
    requests = _patch_session_as_codex_native(page, session_id)
    legacy_writes = []

    def check_request(request: Request) -> None:
        if (
            request.method == "PATCH"
            and urlparse(request.url).path == f"/v1/sessions/{session_id}"
        ):
            legacy_writes.append(request.post_data_json)

    page.on("request", check_request)
    page.set_viewport_size({"width": width, "height": 900})
    page.goto(f"{base_url}/c/{session_id}")

    def open_config() -> None:
        page.get_by_test_id("composer-config-gear").click()
        if width == 390:
            page.get_by_test_id("composer-agent-edit").click()

    open_config()
    picker = page.get_by_test_id("composer-permission-chip")
    expect(picker).to_be_visible(timeout=15_000)
    expect(picker).to_have_accessible_name("Permission mode")
    picker.click()
    options = page.get_by_test_id("composer-permission-menu").get_by_role("menuitemradio")
    expect(options).to_have_text(
        ["Ask for approval", "Approve for me", "Full Access", "Read Only"]
    )
    expect(page.get_by_role("menuitemradio", checked=True)).to_have_count(0)
    with page.expect_response(
        lambda response: (
            response.request.method == "POST"
            and urlparse(response.url).path
            == f"/v1/sessions/{session_id}/codex/next-turn-permissions/v1"
            and response.status == 200
        )
    ):
        page.get_by_test_id("composer-permission-option-approve-for-me").click()

    assert requests == [
        {
            "protocol": "codex-next-turn-permissions/v1",
            "scope": "subsequent_turns",
            "mode": "approve-for-me",
        }
    ]
    assert not legacy_writes
    expect(picker).to_be_enabled()
    expect(picker).to_have_accessible_name("Permission mode")
    page.reload()
    open_config()
    expect(picker).to_have_accessible_name("Permission mode: Approve for me")
    picker.click()
    expect(page.get_by_role("menuitemradio", checked=True)).to_have_text("Approve for me")


def test_codex_native_approval_mode_starts_from_label(
    page: Page,
    seeded_session: tuple[str, str],
) -> None:
    """A session with a stamped read-back label opens on that preset.

    Covers the TUI→web direction as the browser sees it: after a
    ``/permissions`` change inside Codex the server stamps
    ``triune.codex_native.next_turn_permissions_v1``, and the picker reflects it on
    load instead of the unset placeholder.

    :param page: Playwright page fixture.
    :param seeded_session: ``(base_url, session_id)`` for a real server-backed
        session; the browser snapshot is patched to a codex-native session
        already in ``full-access``.
    :returns: None.
    """
    base_url, session_id = seeded_session
    _patch_session_as_codex_native(page, session_id, approval_mode="full-access")

    page.goto(f"{base_url}/c/{session_id}")

    page.get_by_test_id("composer-config-gear").click()
    picker = page.get_by_test_id("composer-permission-chip")
    expect(picker).to_be_visible(timeout=15_000)
    expect(picker).to_contain_text("Full Access")
