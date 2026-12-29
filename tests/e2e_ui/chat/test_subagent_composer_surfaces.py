# Modified for Triune.
"""The sub-agent composer identifies its recipient in the idle placeholder."""

from __future__ import annotations

import json
import re

import pytest
from playwright.sync_api import Page, Route, expect

from tests.e2e_ui.conftest import fetch_with_retry


@pytest.mark.parametrize("width", [390, 1000])
@pytest.mark.parametrize("dark", [False, True], ids=["light", "dark"])
def test_subagent_composer_names_recipient(
    page: Page,
    seeded_session_pair: tuple[str, str, str],
    width: int,
    dark: bool,
) -> None:
    """Keep the placeholder and rounded composer across viewport sizes and themes."""
    base_url, session_id, parent_id = seeded_session_pair

    def as_child(route: Route) -> None:
        response = fetch_with_retry(route)
        payload = response.json()
        payload.update(parent_session_id=parent_id, title="Explore universe repo structure")
        route.fulfill(response=response, json=payload)

    page.route(re.compile(rf"/v1/sessions/{session_id}(?:\?.*)?$"), as_child)
    page.set_viewport_size({"width": width, "height": 800})
    page.add_init_script(
        f"localStorage.setItem('web-theme', {json.dumps('dark' if dark else 'light')})"
    )
    page.goto(f"{base_url}/c/{session_id}")
    composer = page.get_by_placeholder("Message sub-agent Explore universe repo structure…")
    bar = page.locator("[data-composer-card]")
    expect(composer).to_be_visible(timeout=30_000)
    expect(page.get_by_test_id("composer-subagent-tray")).to_have_count(0)
    assert page.locator("html").evaluate("el => el.classList.contains('dark')") == dark
    assert bar.evaluate("el => parseFloat(getComputedStyle(el).borderTopLeftRadius)") > 0
