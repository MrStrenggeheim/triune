# Modified for Triune.
"""Verify how a pinned session reveals its title and current project on desktop.

Use the real project and session APIs through the sidebar.
After reload the pinned row must still resolve its project by ID in Move session.
"""

from __future__ import annotations

import uuid

from playwright.sync_api import Locator, Page, expect


def _open_actions(row: Locator) -> None:
    row.hover()
    row.get_by_role("button", name="Conversation actions").click()


def test_pinned_project_row_hover_shows_project_name(
    page: Page,
    seeded_session: tuple[str, str],
) -> None:
    """Hover a clipped pinned title and discover its project through the row menu."""
    base_url, session_id = seeded_session
    session_url = f"{base_url}/v1/sessions/{session_id}"
    title = f"Investigate the pinned session title ending in {uuid.uuid4().hex[:8]}"
    project = f"Project {uuid.uuid4().hex[:6]}"
    assert page.request.patch(session_url, data={"title": title}).ok
    page.goto(f"{base_url}/c/{session_id}")

    row = page.locator(f'[data-sidebar-session-id="{session_id}"]')
    expect(row.get_by_role("link", name=title, exact=True)).to_be_visible(timeout=30_000)

    page.get_by_role("button", name="Projects", exact=True).hover()
    page.get_by_role("button", name="New project", exact=True).click()
    page.get_by_placeholder("Project name…").fill(project)
    with page.expect_response(
        lambda r: r.request.method == "POST" and r.url == f"{base_url}/v1/projects"
    ) as created:
        page.get_by_test_id("new-project-confirm").click()
    assert created.value.ok, created.value.status
    project_id = created.value.json()["id"]
    folder = page.locator('[data-sidebar-drop="project"]').filter(
        has=page.get_by_role("button", name=project, exact=True)
    )
    expect(folder).to_be_visible()

    # Wait for each server write because the sidebar updates optimistically.
    _open_actions(row)
    page.get_by_role("menuitem", name="Add to project", exact=True).hover()
    with page.expect_response(
        lambda r: r.request.method == "PATCH" and r.url == session_url
    ) as moved:
        page.get_by_role("menuitem", name=project, exact=True).click()
    assert moved.value.ok, moved.value.status
    assert moved.value.json()["project_id"] == project_id
    project_row = folder.locator(row)
    expect(project_row).to_be_visible()

    _open_actions(project_row)
    with page.expect_response(
        lambda r: r.request.method == "PATCH" and r.url == session_url
    ) as pinned:
        page.get_by_role("menuitem", name="Pin", exact=True).click()
    assert pinned.value.ok, pinned.value.status
    assert pinned.value.json()["project_id"] == project_id
    expect(project_row).to_have_count(0)
    pinned_section = page.locator("section").filter(
        has=page.get_by_role("button", name="Pinned", exact=True)
    )
    pinned_row = pinned_section.locator(row)
    link = pinned_row.get_by_role("link", name=title, exact=True)
    expect(link).to_be_visible()
    page.reload()
    expect(link).to_be_visible()
    expect(folder).to_be_visible()
    expect(link).to_have_attribute("href", f"/c/{session_id}")

    # The full accessible name remains on the link while the title scrolls in place.
    link.hover()
    text = link.get_by_text(title, exact=True)
    page.wait_for_function(
        """text => {
            const track = text.getBoundingClientRect();
            const clip = text.parentElement.getBoundingClientRect();
            return track.left < clip.left && Math.abs(track.right - clip.right) < 1;
        }""",
        arg=text.element_handle(),
    )
    expect(page.get_by_test_id("pinned-project-flyout")).to_have_count(0)
    _open_actions(pinned_row)
    expect(page.get_by_role("menuitem", name="Unpin", exact=True)).to_be_visible()
    page.get_by_role("menuitem", name="Move session", exact=True).hover()
    expect(page.get_by_role("menuitem", name=project, exact=True)).to_be_visible()
    expect(page.get_by_role("menuitem", name=f"Remove from {project}", exact=True)).to_be_visible()
