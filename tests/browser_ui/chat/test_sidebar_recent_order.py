# Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
"""Exercise the sidebar's visible Recent order under interleaved wire updates."""

from time import time
from urllib.parse import parse_qs, urlparse

from playwright.sync_api import Locator, Page, Request, expect

from tests.browser_ui.chat._geometry_helpers import open_landing
from tests.browser_ui.chat.session_contract import list_payload
from tests.browser_ui.chat.test_harness_settings_journeys import _activate
from tests.browser_ui.chat.test_iteration6 import _evidence
from tests.browser_ui.chat.test_iteration6 import appearance as appearance
from tests.browser_ui.chat.test_overnight_performance import _TranscriptSocket
from tests.browser_ui.chat.test_unified_workspace import WorkspaceJourney, _capture
from tests.browser_ui.chat.test_unified_workspace import workspace_journey as workspace_journey


def test_sidebar_recent_order_changes_only_on_final_answers(
    page: Page,
    workspace_journey: WorkspaceJourney,
    appearance: tuple[str, str, str],
    output_path: str,
) -> None:
    first, second = workspace_journey.chats
    contract = first.contract
    transport = _TranscriptSocket(contract, workspace_journey.chats)
    first_id, second_id = first.session_id, second.session_id
    now = int(time())
    for session_id, age in ((first_id, 3_900), (second_id, 7_500)):
        transport.rows[session_id].update(
            created_at=now - age - 600, updated_at=now - age, sidebar_updated_at=now - age
        )
    pins = ("fixture-pin-one", "fixture-pin-two")
    for index, pin in enumerate(pins, start=1):
        transport.rows[pin] = {
            **transport.rows[first_id],
            "id": pin,
            "title": f"Pinned fixture {index}",
            "labels": {"omnigent.pinned": str(index)},
        }
        contract.json(f"/v1/sessions/{pin}/items", list_payload([]))
    new_id = "fixture-new-chat"
    contract.json(f"/v1/sessions/{new_id}/items", list_payload([]))

    def listing(request: Request) -> dict:
        query = parse_qs(urlparse(request.url).query)
        if query.get("pinned") == ["true"]:
            ids = pins
        elif query.get("visibility") == ["shared"]:
            ids = ()
        else:
            ids = tuple(sid for sid in (first_id, second_id, new_id) if sid in transport.rows)
        sort_by = query.get("sort_by", ["created_at"])[0]
        if sort_by == "updated_at" and query.get("sidebar") == ["roots"]:
            sort_by = "sidebar_updated_at"
        return list_payload(
            sorted((transport.rows[sid] for sid in ids), key=lambda row: -row[sort_by])
        )

    contract.json("/v1/sessions", listing)
    contract.json("/v1/info", {"single_user": True, "features": {"sidebar_grouping_ui": True}})
    page.add_init_script(
        "localStorage.setItem('omnigent:sidebar-view', JSON.stringify({show:['updated']}))"
    )
    assert page.viewport_size
    open_landing(page, first, dict(page.viewport_size))
    touch = appearance[0] == "phone"
    if touch:
        page.get_by_role("button", name="Open navigation", exact=True).tap()
    sidebar = page.get_by_role("complementary", name="Conversations")
    page.mouse.move(page.viewport_size["width"] - 6, 20)
    all_rows = sidebar.locator("[data-sidebar-session-id]:visible")
    expect(all_rows).to_have_count(4)
    page.wait_for_function(
        "() => !document.querySelector('[data-testid=sidebar-conversation-list]:hover')"
    )
    order: dict[str, list[str]] = {}

    def record(stage: str) -> None:
        order[stage] = all_rows.evaluate_all(
            "rows => rows.map(row => row.dataset.sidebarSessionId)"
        )

    def row(session_id: str) -> Locator:
        return sidebar.locator(f'[data-sidebar-session-id="{session_id}"]')

    def update(session_id: str, stage: str, age: int, **fields) -> None:
        label = row(session_id).get_by_test_id("session-row-updated")
        previous = label.inner_text()
        transport.rows[session_id].update(updated_at=now - age, **fields)
        transport.changed(session_id)
        expect(label).not_to_have_text(previous)
        record(stage)

    record("initial")
    _capture(page, output_path, "initial")
    running = {"own_status": "running", "descendant_running": False, "descendants": []}
    update(second_id, "second starts", 3_000, status="running", activity=running)
    update(first_id, "first starts", 2_400, status="running", activity=running)
    update(second_id, "second tool result", 1_800)
    expect(row(second_id).get_by_role("img", name="Session running", exact=True)).to_be_visible()
    _capture(page, output_path, "interleaved-work")
    update(first_id, "first text delta", 1_200)
    expect(row(first_id).get_by_role("img", name="Session running", exact=True)).to_be_visible()

    idle = {**running, "own_status": "idle"}
    update(second_id, "second cancelled", 900, status="idle", activity=idle)
    expect(row(second_id).get_by_role("img", name="Session running", exact=True)).to_have_count(0)
    update(second_id, "second starts again", 780, status="running", activity=running)
    update(
        second_id,
        "second final answer",
        660,
        status="idle",
        activity=idle,
        sidebar_updated_at=now - 660,
    )
    expect(row(second_id).get_by_role("img", name="Session running", exact=True)).to_have_count(0)
    _capture(page, output_path, "final-answer")
    update(first_id, "first still streaming", 420)
    expect(row(first_id).get_by_role("img", name="Session running", exact=True)).to_be_visible()
    settled_row = transport.rows[second_id]
    transport.rows[second_id] = {
        **settled_row,
        "updated_at": now - 900,
        "sidebar_updated_at": now - 7_500,
    }
    transport.changed(second_id)
    transport.rows[second_id] = settled_row
    update(first_id, "late pre-answer frame", 300)
    _capture(page, output_path, "after-late-frame")
    update(pins[0], "pinned final answer", 240, sidebar_updated_at=now - 240)

    transport.rows[new_id] = {
        **transport.rows[second_id],
        "id": new_id,
        "title": "New fixture chat",
        "created_at": now - 180,
        "updated_at": now - 180,
        "sidebar_updated_at": now - 180,
    }
    transport.changed(new_id)
    expect(row(new_id)).to_be_visible()
    record("new chat inserted")

    # Created remains an explicit alternative to updated ordering.
    more = sidebar.get_by_test_id("session-list-actions")
    menu = page.get_by_role("menuitem", name="Sort sessions by")
    if touch:
        more.tap()
        menu.tap()
    else:
        sidebar.get_by_role("button", name="Sessions", exact=True).hover()
        more.click()
        menu.hover()
    _activate(page.get_by_role("menuitemradio", name="Created", exact=True), touch)
    page.mouse.move(page.viewport_size["width"] - 6, 20)
    expect(all_rows.nth(3)).to_have_attribute("data-sidebar-session-id", first_id)
    record("created order")

    _evidence(output_path, "sidebar-order", order)
    initial = [*pins, first_id, second_id]
    final = [*pins, second_id, first_id]
    assert order == {
        "initial": initial,
        "second starts": initial,
        "first starts": initial,
        "second tool result": initial,
        "first text delta": initial,
        "second cancelled": initial,
        "second starts again": initial,
        "second final answer": final,
        "first still streaming": final,
        "late pre-answer frame": final,
        "pinned final answer": final,
        "new chat inserted": [*pins, new_id, second_id, first_id],
        "created order": [*pins, new_id, first_id, second_id],
    }
