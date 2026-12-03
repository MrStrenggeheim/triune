"""Parent turn admission with a live independently dispatched child."""

import json

import httpx
import pytest

from tests._helpers.polling import poll_until
from tests.e2e.conftest import (
    configure_mock_llm,
    create_runner_bound_session,
    get_mock_requests,
    release_mock_gate,
    reset_mock_llm,
    send_user_message_to_session,
)
from tests.e2e.test_subagent_autowake_e2e import (
    _session_items_blob,
    _sys_session_send_tool_call,
)
from tests.e2e.test_subagent_autowake_e2e import (
    autowake_test_agent as autowake_test_agent,
)


@pytest.mark.parametrize("overlap", [False, True], ids=["idle-parent", "busy-parent"])
def test_user_then_child_resumes_released_parent(
    http_client: httpx.Client,
    live_runner_id: str,
    mock_llm_server_url: str,
    autowake_test_agent: tuple[str, str, str],
    overlap: bool,
) -> None:
    agent, parent, child = autowake_test_agent
    mock = mock_llm_server_url
    reset_mock_llm(mock)
    configure_mock_llm(mock, [{"block": True, "text": "child-result-7921"}], key=child)
    configure_mock_llm(
        mock,
        [
            {"tool_calls": [_sys_session_send_tool_call("researcher", "audit", "Inspect it")]},
            {"text": "Dispatched the audit."},
            {"text": "Answered the intervening question.", "block": overlap},
            {"tool_calls": [{"call_id": "collect", "name": "sys_read_inbox", "arguments": "{}"}]},
            {"text": "Collected the audit."},
        ],
        key=parent,
    )
    session = create_runner_bound_session(http_client, agent_name=agent, runner_id=live_runner_id)

    def idle_after(text: str) -> bool:
        response = http_client.get(f"/v1/sessions/{session}")
        response.raise_for_status()
        snapshot = response.json()
        return snapshot["status"] == "idle" and text in json.dumps(snapshot["items"])

    send_user_message_to_session(http_client, session_id=session, content="Dispatch the audit.")
    try:
        poll_until(lambda: get_mock_requests(mock, key=child))
        poll_until(lambda: idle_after("Dispatched the audit."))
        send_user_message_to_session(
            http_client, session_id=session, content="An unrelated question"
        )
        if overlap:
            poll_until(lambda: len(get_mock_requests(mock, key=parent)) == 3)
            release_mock_gate(mock)  # The child was gated first.
            poll_until(
                lambda: "Subagent results available" in _session_items_blob(http_client, session)
            )
            assert len(get_mock_requests(mock, key=parent)) == 3
        else:
            poll_until(lambda: idle_after("Answered the intervening question."))
            assert "child-result-7921" not in _session_items_blob(http_client, session)
    finally:
        release_mock_gate(mock)
    poll_until(lambda: idle_after("Collected the audit."))
    requests = get_mock_requests(mock, key=parent)
    assert len(requests) == 5
    assert "child-result-7921" in json.dumps(requests[-1])
