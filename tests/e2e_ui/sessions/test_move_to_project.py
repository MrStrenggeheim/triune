# Modified for Triune.
"""Browser e2e for moving a session into a project from the sidebar.

Drives the real move flow the ``useConversations`` unit tests cover in
isolation: open the session row's context menu, pick *Add to project* →
a first-class project, and assert the row regroups from the flat
**Sessions** section into the (auto-expanded) project folder — then that
the membership actually committed server-side (``project_id`` on
``GET /v1/sessions/{id}``). The sidebar paints the move optimistically,
so the visual regroup must not wait on the PATCH round-trip, but the
end state must be the server's.
"""

from __future__ import annotations

import contextlib
import re
import time
import uuid
from pathlib import Path

import httpx
import pytest
from playwright.sync_api import Page, expect

from tests._helpers.session import post_session_bundle
from tests.e2e_ui.conftest import _build_hello_world_bundle


@pytest.mark.parametrize("gesture", ["keyboard", "mouse-retry"])
def test_projects_header_creates_and_files_session(
    page: Page, seeded_session_pair: tuple[str, str, str], tmp_path: Path, gesture: str
) -> None:
    base, source, sibling = seeded_session_pair
    title = f"Design review {source[:6]}"
    session_url = f"{base}/v1/sessions/{source}"
    projects_url = f"{base}/v1/projects"
    existing = None
    expected_name = title
    if gesture == "mouse-retry":
        response = httpx.post(projects_url, json={"name": title})
        response.raise_for_status()
        existing = response.json()["id"]
        expected_name = title + " (2)"
    httpx.patch(session_url, json={"title": title}).raise_for_status()
    page.goto(f"{base}/c/{sibling}")
    link = page.locator(f'[data-sidebar-session-id="{source}"] a').first
    header = page.locator("[data-sidebar-drop=projects-header]")
    outline = page.locator('[data-sidebar-outline-for="projects-header"]')
    writes = []
    page.on(
        "request",
        lambda r: (
            writes.append(r.url)
            if (r.method, r.url) in {("PATCH", session_url), ("POST", projects_url)}
            else None
        ),
    )

    def drag_to(target):
        link.hover()
        source_box = link.bounding_box()
        target_box = target.bounding_box()
        assert source_box and target_box
        x, y = source_box["x"] + 20, source_box["y"] + source_box["height"] / 2
        page.mouse.move(x, y)
        page.mouse.down()
        page.mouse.move(x + 15, y, steps=4)
        page.mouse.move(
            target_box["x"] + target_box["width"] * 0.7,
            target_box["y"] + target_box["height"] / 2,
            steps=12,
        )

    drag_to(header)
    expect(outline).to_be_visible()
    page.locator("aside").first.screenshot(path=tmp_path / "header-hover.png")
    page.keyboard.press("Escape")
    page.mouse.up()
    expect(outline).to_have_count(0)
    assert writes == []

    if gesture == "keyboard":
        link.press("Space")
        expect(
            header.get_by_role("button", name="Projects", exact=True)
        ).to_have_accessible_description("Create project")
        for _ in range(10):
            page.keyboard.press("ArrowUp")
            if outline.count():
                break
    else:
        page.route(
            session_url,
            lambda route: (
                route.fulfill(status=503) if route.request.method == "PATCH" else route.fallback()
            ),
        )
        drag_to(header)
    expect(outline).to_be_visible()
    with page.expect_response(
        lambda r: r.request.method == "POST" and r.url == projects_url
    ) as created:
        if gesture == "keyboard":
            page.keyboard.press("Space")
        else:
            page.mouse.up()
    project = created.value.json()
    try:
        assert project["name"] == expected_name
        folder = page.locator(f'[data-sidebar-drop-name="{expected_name}"]')
        if gesture == "mouse-retry":
            expect(
                page.get_by_text("Drop the session on that folder to retry filing.", exact=False)
            ).to_be_visible()
            assert httpx.get(session_url).json()["project_id"] is None
            page.unroute(session_url)
            drag_to(folder.locator("[data-project-order-name]"))
            page.mouse.up()
        expect(folder.locator(link)).to_be_visible()
        page.reload()
        expect(folder.locator(link)).to_be_visible()
        assert httpx.get(session_url).json()["project_id"] == project["id"]
        assert writes == [projects_url, session_url] + (
            [session_url] if gesture == "mouse-retry" else []
        )
        page.locator("aside").first.screenshot(path=tmp_path / "filed-after-reload.png")
    finally:
        httpx.delete(f"{projects_url}/{project['id']}").raise_for_status()
        if existing:
            httpx.delete(f"{projects_url}/{existing}").raise_for_status()


def _seed_session(base_url: str, *, title: str) -> str:
    """Create an unfiled session with a unique *title*; return its id."""
    create_resp = post_session_bundle(
        httpx.post, f"{base_url}/v1/sessions", _build_hello_world_bundle(), timeout=30.0
    )
    create_resp.raise_for_status()
    session_id = create_resp.json()["session_id"]
    httpx.patch(
        f"{base_url}/v1/sessions/{session_id}",
        json={"title": title},
        timeout=10.0,
    ).raise_for_status()
    return session_id


def test_move_session_into_project_regroups_sidebar_row(
    page: Page,
    live_server: str,
) -> None:
    """Add-to-project moves the row into the folder and persists server-side."""
    uniq = uuid.uuid4().hex[:6]
    project_name = f"E2E Move {uniq}"
    title = f"e2e-move-{uniq}"

    project_resp = httpx.post(
        f"{live_server}/v1/projects",
        json={"name": project_name},
        timeout=10.0,
    )
    project_resp.raise_for_status()
    project_id = project_resp.json()["id"]
    session_id = _seed_session(live_server, title=title)
    try:
        page.goto(live_server)
        row = page.get_by_text(title, exact=True).first
        expect(row).to_be_visible()

        # Context menu → "Add to project" flyout → pick the seeded project.
        row.click(button="right")
        submenu = page.get_by_role("menuitem", name="Add to project")
        expect(submenu).to_be_visible()
        submenu.hover()
        target = page.get_by_role("menuitem", name=project_name)
        expect(target).to_be_visible()
        target.click()

        # The row regroups into the auto-expanded project folder…
        folder_section = page.locator("section").filter(
            has=page.get_by_role("button", name=re.compile(f"^{re.escape(project_name)}"))
        )
        expect(folder_section.get_by_text(title, exact=True)).to_be_visible()
        # …and leaves the flat Sessions section (moved, not duplicated).
        sessions_section = page.locator("section").filter(
            has=page.get_by_role("button", name="Sessions", exact=True)
        )
        expect(sessions_section.get_by_text(title, exact=True)).to_have_count(0)

        # The optimistic paint must converge to a committed membership.
        deadline = time.monotonic() + 10.0
        filed_under: str | None = None
        while time.monotonic() < deadline:
            snapshot = httpx.get(f"{live_server}/v1/sessions/{session_id}", timeout=10.0)
            snapshot.raise_for_status()
            filed_under = snapshot.json().get("project_id")
            if filed_under == project_id:
                break
            time.sleep(0.2)
        assert filed_under == project_id

        # The row stays in the folder after the reconcile refetches land.
        expect(folder_section.get_by_text(title, exact=True)).to_be_visible()
    finally:
        with contextlib.suppress(httpx.HTTPError):
            httpx.delete(f"{live_server}/v1/sessions/{session_id}", timeout=10.0)
        with contextlib.suppress(httpx.HTTPError):
            httpx.delete(f"{live_server}/v1/projects/{project_id}", timeout=10.0)
