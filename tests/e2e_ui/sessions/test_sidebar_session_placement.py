# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
# Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
"""Real-browser placement of ordinary sessions through the real API."""

from __future__ import annotations

import re

import httpx
import pytest
from playwright.sync_api import Locator, Page, Request, expect

from tests.e2e_ui.conftest import _server_state

PARENT_LABEL = "omnigent.sidebar.parent_id"


def _row(page: Page, session_id: str) -> Locator:
    return page.locator(f'[data-sidebar-session-id="{session_id}"]')


def _snapshot(base_url: str, session_id: str) -> dict:
    response = httpx.get(f"{base_url}/v1/sessions/{session_id}", timeout=10)
    response.raise_for_status()
    return response.json()


def _center(row: Locator) -> tuple[float, float]:
    box = row.bounding_box()
    assert box is not None
    return box["x"] + box["width"] / 2, box["y"] + box["height"] / 2


def _drag_to_center(page: Page, source: Locator, target: Locator) -> None:
    expect(source).to_be_visible()
    expect(target).to_be_visible()
    x, y = _center(source.get_by_role("link"))
    page.mouse.move(x, y)
    page.mouse.down()
    page.mouse.move(x + 12, y, steps=4)
    page.mouse.move(*_center(target), steps=12)
    # Allow the native browser dragover / sensor update to settle before release.
    page.wait_for_timeout(200)


def _expect_child(page: Page, source: Locator, target: Locator) -> None:
    disclosure = target.get_by_role("button", name=re.compile(r"(Expand|Collapse) subchats"))
    expect(disclosure).to_be_visible(timeout=30_000)
    if disclosure.get_attribute("aria-expanded") == "false":
        disclosure.click()
    expect(disclosure).to_have_attribute("aria-expanded", "true")
    group_id = disclosure.get_attribute("aria-controls")
    assert group_id
    expect(page.locator(f'[id="{group_id}"]').locator(source)).to_be_visible()
    assert source.evaluate(
        "el => parseFloat(getComputedStyle(el).marginInlineStart)"
    ) > target.evaluate("el => parseFloat(getComputedStyle(el).marginInlineStart)")


@pytest.mark.timeout(300)
def test_top_level_session_placement_round_trip(
    page: Page, seeded_session_pair: tuple[str, str, str]
) -> None:
    base_url, source_id, target_id = seeded_session_pair
    restart = _server_state.get("restart_server")
    if not callable(restart):
        pytest.skip("requires the locally spawned restartable server")
    source = _row(page, source_id)
    target = _row(page, target_id)
    initial = {sid: _snapshot(base_url, sid) for sid in (source_id, target_id)}
    for snapshot in initial.values():
        assert not snapshot.get("parent_session_id")
        assert not (snapshot.get("labels") or {}).get(PARENT_LABEL)

    writes: list[tuple[str, str | None]] = []

    def record_placement(request: Request) -> None:
        if request.method == "PATCH" and request.url.endswith("/placement"):
            writes.append((request.url, request.post_data))

    page.on("request", record_placement)
    page.goto(f"{base_url}/c/{target_id}")
    expect(source).to_be_visible(timeout=30_000)
    expect(target).to_be_visible()
    assert _center(source)[0] == _center(target)[0]

    _drag_to_center(page, source, target)
    highlighted = target.get_attribute("data-placement-over")
    with page.expect_response(
        lambda response: (
            response.request.method == "PATCH"
            and response.url.endswith(f"/v1/sessions/{source_id}/placement")
        ),
        timeout=5_000,
    ) as placement:
        page.mouse.up()
    assert highlighted == "true"
    assert placement.value.status == 204
    assert placement.value.request.post_data_json == {"parent_id": target_id}
    assert len(writes) == 1
    saved = _snapshot(base_url, source_id)
    assert saved["labels"][PARENT_LABEL] == target_id
    assert saved.get("parent_session_id") == initial[source_id].get("parent_session_id")
    assert saved.get("branch") == initial[source_id].get("branch")

    _expect_child(page, source, target)
    previous_pid = _server_state["pid"]
    restart()
    assert _server_state["pid"] != previous_pid
    assert _snapshot(base_url, source_id)["labels"][PARENT_LABEL] == target_id
    page.reload()
    _expect_child(page, source, target)

    _drag_to_center(page, target, source)
    assert source.get_attribute("data-placement-over") is None
    page.mouse.up()
    expect(page.locator('[data-placement-over="true"]')).to_have_count(0)
    page.wait_for_timeout(300)
    assert len(writes) == 1, writes
    assert _snapshot(base_url, source_id)["labels"][PARENT_LABEL] == target_id
    assert not (_snapshot(base_url, target_id).get("labels") or {}).get(PARENT_LABEL)


def test_self_drop_and_cancel_do_not_write_placement(
    page: Page, seeded_session_pair: tuple[str, str, str]
) -> None:
    base_url, source_id, target_id = seeded_session_pair
    source = _row(page, source_id)
    target = _row(page, target_id)
    initial = {sid: _snapshot(base_url, sid) for sid in (source_id, target_id)}
    writes: list[str] = []

    def record_placement(request: Request) -> None:
        if request.method == "PATCH" and request.url.endswith("/placement"):
            writes.append(request.url)

    page.on("request", record_placement)
    page.goto(f"{base_url}/c/{target_id}")
    expect(source).to_be_visible(timeout=30_000)
    expect(target).to_be_visible()

    _drag_to_center(page, source, source)
    assert source.get_attribute("data-placement-over") is None
    page.mouse.up()
    expect(page.locator('[data-placement-over="true"]')).to_have_count(0)
    page.wait_for_timeout(300)
    assert not writes

    _drag_to_center(page, source, target)
    expect(target).to_have_attribute("data-placement-over", "true")
    page.keyboard.press("Escape")
    page.mouse.up()
    expect(page.locator('[data-placement-over="true"]')).to_have_count(0)
    page.wait_for_timeout(300)
    assert not writes
    for sid, snapshot in initial.items():
        assert _snapshot(base_url, sid).get("labels") == snapshot.get("labels")
