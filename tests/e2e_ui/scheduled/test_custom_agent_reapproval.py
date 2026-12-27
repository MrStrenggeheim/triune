# Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
"""Only a fresh review releases a paused automation after a custom agent changes."""

import json
from pathlib import Path
from uuid import uuid4

import pytest
from playwright.sync_api import Page, expect

from omnigent.stores.scheduled_task_store.sqlalchemy_store import SqlAlchemyScheduledTaskStore
from tests.e2e.conftest import (
    configure_mock_llm,
    get_mock_requests,
)
from tests.e2e.conftest import (
    isolated_mock_llm_server_url as isolated_mock_llm_server_url,
)
from tests.e2e.test_codex_rotated_bridge_relaunch_e2e import _get, _wait
from tests.e2e.test_custom_agent_execution_defaults import _DEFAULTS
from tests.e2e.test_custom_agent_execution_defaults import custom_agent as custom_agent
from tests.e2e.test_host_codex_native_e2e import _poll_for_assistant_marker


@pytest.mark.posix_only
@pytest.mark.timeout(240)
@pytest.mark.usefixtures("built_spa")
def test_paused_custom_automation_requires_fresh_consent(
    page: Page, custom_agent, tmp_path: Path, isolated_mock_llm_server_url: str
) -> None:
    client, launch, settings = custom_agent
    mock = isolated_mock_llm_server_url
    task_id = uuid4().hex
    path = f"/v1/scheduled-tasks/{task_id}"
    prompt, reply = f"manual_{uuid4().hex}", f"answer_{uuid4().hex}"
    configure_mock_llm(mock, [{"text": reply}], key=prompt, match=prompt)
    # Seed paused from the very first write. Never arm a timer.
    store = SqlAlchemyScheduledTaskStore(f"sqlite:///{tmp_path / 'server' / 'chat.db'}")
    store.create(
        task_id,
        "Review",
        prompt,
        "FREQ=DAILY;BYHOUR=9;BYMINUTE=0",
        None,
        timezone="UTC",
        state="paused",
        **launch,
    )
    elevated = {**settings, "approval": "full-access"}
    client.put(
        _DEFAULTS,
        json={
            "agent_id": launch["agent_id"],
            "defaults": elevated,
            "confirm_broader_permissions": True,
        },
    ).raise_for_status()
    initial = client.patch(path, json={"execution_overrides": {}})
    assert initial.status_code == 409
    current = initial.json()["error"]["review"]
    assert current["approval"] == "full-access"
    approve = {
        "execution_overrides": {},
        "confirm_broader_permissions": True,
        "permission_revision": current["revision"],
    }
    client.patch(path, json=approve).raise_for_status()
    client.patch(
        f"/v1/agents/{launch['agent_id']}", json={"description": "Revised reviewer"}
    ).raise_for_status()
    client.post(path + "/run").raise_for_status()
    _wait(lambda: _get(client, path)["last_run_status"] == "failed", "blocked launch", 30)
    [blocked] = _get(client, path + "/runs")["runs"]
    assert blocked["error_code"] == "permission_confirmation_required", blocked
    assert blocked["conversation_id"] is None
    assert prompt not in json.dumps(get_mock_requests(mock))
    page.goto(str(client.base_url.join("/tasks")))
    row = page.get_by_test_id("scheduled-task-row").filter(has_text="Review")
    row.hover()
    row.get_by_test_id("task-row-menu").click()
    page.get_by_test_id("task-edit").click()
    dialog = page.get_by_test_id("create-scheduled-task-dialog")
    expect(dialog.get_by_role("alert")).to_contain_text("permissions need review")
    dialog.get_by_test_id("create-scheduled-task-submit").click()
    review = page.get_by_role("dialog", name="Allow broader permissions?")
    expect(review).to_contain_text("Full Access")
    client.patch(
        f"/v1/agents/{launch['agent_id']}", json={"description": "Revised again during review"}
    ).raise_for_status()
    review.get_by_role("button", name="Allow and save").click()
    expect(review.get_by_role("alert")).to_contain_text("changed")
    review.get_by_role("button", name="Cancel").click()
    expect(dialog).to_be_visible()
    denied = client.patch(path, json={"execution_overrides": {}})
    assert denied.status_code == 409
    dialog.get_by_test_id("create-scheduled-task-submit").click()
    review.get_by_role("button", name="Allow and save").click()
    expect(dialog).to_be_hidden()
    assert _get(client, path)["state"] == "paused"
    row.hover()
    row.get_by_test_id("task-row-menu").click()
    page.get_by_test_id("task-run-now").click()
    session = _wait(lambda: _get(client, path)["last_run_conversation_id"], "approved launch", 30)
    _poll_for_assistant_marker(client, session_id=session, marker=reply, timeout=60)
    snapshot = _get(client, f"/v1/sessions/{session}")
    assert "danger-full-access" in snapshot["terminal_launch_args"]
    assert snapshot["model_override"] == settings["model"]
    assert snapshot["reasoning_effort"] == settings["effort"]
    assert snapshot["codex_service_tier"] == settings["speed"]
    assert _get(client, path)["state"] == "paused"
    assert len(_get(client, path + "/runs")["runs"]) == 2
