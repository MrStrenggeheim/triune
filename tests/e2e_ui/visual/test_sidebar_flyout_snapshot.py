# Modified for Triune.
"""Visual-regression snapshot of a pinned session's project submenu.

Hover reveals the end of a clipped session title in place.
The desktop Move session flyout shows the current project and its folder icon.
Keep the same fixed clock, data and silent updates socket as the populated sidebar.
"""

from __future__ import annotations

import os
import re
from datetime import UTC, datetime

import pytest
from playwright.sync_api import Page, expect

_HOST_ID = "host_e2e"

# Anchored so it matches `/v1/sessions` (+ query) but NOT `/v1/sessions/projects`,
# the per-session `/v1/sessions/{id}/...` sub-paths, or the `?project=` /
# `?pinned=` filtered variants — same split as the populated-sidebar baseline.
_SESSIONS_RE = re.compile(r"/v1/sessions(\?(?!.*\b(?:project|pinned)=)[^/]*)?$")
_PROJECT_SESSIONS_RE = re.compile(r"/v1/sessions\?[^/]*\bproject=")
# Pinned list — `?pinned=true` drives the server-authoritative Pinned section.
_PINNED_SESSIONS_RE = re.compile(r"/v1/sessions\?[^/]*\bpinned=")
_PROJECTS_RE = re.compile(r"/v1/sessions/projects(?:\?.*)?$")
_FILESYSTEM_RE = re.compile(r"/v1/hosts/[^/]+/filesystem")

_AGENTS_BODY = {
    "data": [
        {
            "id": "ag_claude_e2e",
            "name": "claude-native-ui",
            "display_name": "Claude Code",
            "description": "Anthropic's coding agent",
            "harness": None,
            "skills": [],
        }
    ]
}
_HOSTS_BODY = {
    "hosts": [{"host_id": _HOST_ID, "name": "e2e-host", "owner": "e2e", "status": "online"}]
}
_EMPTY_LIST_BODY = {"object": "list", "data": [], "has_more": False}

# A fixed "now" (2024-01-02 00:00:00 UTC, epoch seconds); the pinned row's
# `updated_at` sits a whole hour before it so its relative pill is constant.
_NOW_S = 1_704_153_600
_HOUR = 3_600

_PINNED_ID = "conv_pinned"
_PROJECT = "Moonshot"
# Long enough to overflow the row with its actions visible.
_PINNED_TITLE = "Prototype the multi-model agent orchestration and routing layer end to end"


def _row(
    conv_id: str, title: str, *, updated_at: int, labels: dict[str, str] | None = None
) -> dict:
    """One session-list row; ``permission_level`` null (owner) so it lands on the
    "My sessions" slice on the local (loopback) test server."""
    return {
        "id": conv_id,
        "object": "conversation",
        "title": title,
        "created_at": updated_at,
        "updated_at": updated_at,
        "labels": labels or {},
        "permission_level": None,
        "status": "idle",
        "latest_error": "clear",
        "pending_elicitations_count": 0,
        "comments_count": 0,
        "archived": False,
        "git_branch": None,
    }


# Canonical pin label the client reads (the server collapses each viewer's
# per-user key back to this bare key on the wire); value is the epoch-ms pin time.
_PINNED_LABEL_KEY = "triune.pinned"
_PINNED_AT_MS = str(_NOW_S * 1000)

# One pinned, project-owned row: it carries the pin label (so it peels into the
# always-expanded "Pinned" section and the `?pinned=true` query returns it) and
# the project label (so Move session identifies the current project). It also appears
# in its project's `?project=` list.
_PINNED_ROW = _row(
    _PINNED_ID,
    _PINNED_TITLE,
    updated_at=_NOW_S - _HOUR,
    labels={"triune_project": _PROJECT, _PINNED_LABEL_KEY: _PINNED_AT_MS},
)
_SESSIONS_BODY = {
    "object": "list",
    "data": [_PINNED_ROW],
    "first_id": _PINNED_ID,
    "last_id": _PINNED_ID,
    "has_more": False,
}
# Both the per-project `?project=` list and the `?pinned=true` list return the
# same single row.
_PROJECT_SESSIONS_BODY = {
    "object": "list",
    "data": [_PINNED_ROW],
    "first_id": _PINNED_ID,
    "last_id": _PINNED_ID,
    "has_more": False,
}
_PINNED_SESSIONS_BODY = _PROJECT_SESSIONS_BODY
# One label-only project folder holding the pinned session.
_PROJECTS_BODY = [{"id": None, "name": _PROJECT}]


@pytest.mark.visual
@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-d7baa60a2545d5"
)
def test_pinned_project_flyout_matches_baseline(
    snapshot_page: Page,
    live_server: str,
    fulfill_json,
    settle_for_snapshot,
    assert_snapshot,
) -> None:
    """Reveal a long pinned title, then capture its current project in Move session.

    :param snapshot_page: page pinned to a fixed viewport + light palette.
    :param live_server: base URL of the spawned server serving the built SPA.
    :param fulfill_json: 200-JSON route helper (suite ``conftest.py``).
    :param settle_for_snapshot: fonts + caret settle, run before capture.
    :param assert_snapshot: visual-snapshot fixture (writes under
        ``--update-snapshots``, else compares).
    """
    page = snapshot_page

    # Freeze relative timestamps while allowing the title animation to run.
    page.clock.set_fixed_time(datetime.fromtimestamp(_NOW_S, tz=UTC))

    # Silence the session-updates socket so no live patch churns the row.
    page.route_web_socket(re.compile(r"/v1/sessions/updates"), lambda ws: None)

    page.route("**/v1/agents", lambda r: fulfill_json(r, _AGENTS_BODY))
    page.route("**/v1/hosts", lambda r: fulfill_json(r, _HOSTS_BODY))
    page.route("**/v1/skills?*", lambda r: fulfill_json(r, {"skills": []}))
    page.route("**/v1/hosts/*/mcp-servers*", lambda r: fulfill_json(r, {"mcp_servers": []}))
    page.route("**/v1/hosts/*/worktrees?*", lambda r: fulfill_json(r, _EMPTY_LIST_BODY))
    page.route(
        "**/v1/hosts/*/harnesses/*/model-options*", lambda r: fulfill_json(r, {"models": []})
    )
    page.route(
        re.compile(rf"/v1/sessions/{_PINNED_ID}(?:\?.*)?$"), lambda r: fulfill_json(r, _PINNED_ROW)
    )
    page.route(_FILESYSTEM_RE, lambda r: fulfill_json(r, _EMPTY_LIST_BODY))
    # Order matters: register the narrower project/pinned routes before the bare
    # list.
    page.route(_PROJECTS_RE, lambda r: fulfill_json(r, _PROJECTS_BODY))
    page.route(_PROJECT_SESSIONS_RE, lambda r: fulfill_json(r, _PROJECT_SESSIONS_BODY))
    page.route(_PINNED_SESSIONS_RE, lambda r: fulfill_json(r, _PINNED_SESSIONS_BODY))
    page.route(_SESSIONS_RE, lambda r: fulfill_json(r, _SESSIONS_BODY))

    # Seed the working-dir chip before the SPA boots. Pins are no longer a
    # localStorage pref — the Pinned section is driven by the `?pinned=true`
    # route stubbed above.
    page.add_init_script(
        f'window.localStorage.setItem("triune:recent-workspaces",'
        f' JSON.stringify({{"{_HOST_ID}": ["/work/repo"]}}));'
    )

    page.goto(f"{live_server}/")

    landing = page.get_by_test_id("new-chat-landing")
    expect(landing).to_be_visible(timeout=30_000)
    # Capture settled controls, not the composer's transient metadata spinners.
    expect(page.get_by_test_id("new-chat-landing-agent-select")).to_be_visible(timeout=30_000)
    expect(page.get_by_test_id("new-chat-landing-agent-select")).to_have_attribute(
        "aria-label", "Claude Code, unavailable", timeout=30_000
    )
    expect(page.get_by_test_id("new-chat-landing-workspace-chip")).to_be_visible()
    expect(page.get_by_test_id("new-chat-landing-workspace-loading")).to_be_hidden(timeout=30_000)
    expect(page.get_by_role("button", name=_PROJECT, exact=True)).to_be_visible()
    row = page.locator(f'[data-sidebar-session-id="{_PINNED_ID}"]')
    link = row.get_by_role("link", name=_PINNED_TITLE, exact=True)
    expect(link).to_be_visible(timeout=30_000)
    expect(link).to_have_attribute("href", f"/c/{_PINNED_ID}")

    # The clipped title scrolls inside its row and holds the last word in view.
    link.hover()
    title = link.get_by_text(_PINNED_TITLE, exact=True)
    page.wait_for_function(
        """text => {
            const track = text.getBoundingClientRect();
            const clip = text.parentElement.getBoundingClientRect();
            return track.left < clip.left && Math.abs(track.right - clip.right) < 1;
        }""",
        arg=title.element_handle(),
    )
    expect(page.get_by_test_id("pinned-project-flyout")).to_have_count(0)
    actions = row.get_by_test_id("conversation-actions")
    expect(actions).to_be_visible()
    actions.click()
    page.get_by_role("menuitem", name="Move session", exact=True).hover()
    remove = page.get_by_role("menuitem", name=f"Remove from {_PROJECT}", exact=True)
    flyout = page.get_by_role("menu").filter(has=remove)
    expect(flyout.get_by_role("menuitem", name=_PROJECT, exact=True)).to_be_visible()
    expect(remove).to_be_visible()
    flyout.evaluate("el => Promise.all(el.getAnimations().map(animation => animation.finished))")
    expect(flyout).to_be_in_viewport(ratio=1)

    # Allow Chromium to composite the page again after the menu animation.
    settle_for_snapshot(page)
    page.evaluate(
        "() => new Promise((resolve) => "
        "requestAnimationFrame(() => requestAnimationFrame(resolve)))"
    )

    # Full viewport with both the row actions and project flyout open.
    assert_snapshot(page)
