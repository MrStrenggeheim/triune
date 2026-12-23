"""A real structured edit must be captured in its own session workspace."""

from __future__ import annotations

import json
import uuid
from pathlib import Path

import httpx

from tests._helpers.operator_agents import post_operator_session
from tests._helpers.polling import poll_until
from tests._helpers.session import bind_session_runner, bundle_files, send_user_text
from tests.e2e_ui.conftest import _server_state, configure_mock_llm


def test_structured_edit_capture_stays_in_session_registry(
    live_server: str,
    mock_llm_server_url: str,
    tmp_path: Path,
) -> None:
    """The actual tool's disk edit and recorded before/after use the same registry."""
    workspace = tmp_path / "finder-workspace"
    workspace.mkdir()
    target = workspace / "report.txt"
    target.write_text("original report\n")
    model = f"finder-capture-{uuid.uuid4().hex}"
    spec = f"""spec_version: 1
name: finder_capture
prompt: Follow the configured tool sequence.
executor:
  model: {model}
  config:
    harness: openai-agents
os_env:
  type: caller_process
  cwd: {workspace}
  sandbox:
    type: none
"""
    configure_mock_llm(
        mock_llm_server_url,
        [
            {
                "tool_calls": [
                    {
                        "name": "sys_os_edit",
                        "arguments": json.dumps(
                            {
                                "path": "report.txt",
                                "oldText": "original",
                                "newText": "first",
                            }
                        ),
                    }
                ]
            },
            {"text": "FIRST_CAPTURE_DONE"},
        ],
        key=model,
    )
    with httpx.Client(base_url=live_server, trust_env=False, timeout=30) as client:
        created = post_operator_session(
            client.post,
            "/v1/sessions",
            bundle_files({"config.yaml": spec.encode()}),
            metadata={"workspace": str(workspace), "title": "Finder structured capture QA"},
        ).raise_for_status()
        chat = created.json()["session_id"]
        try:
            bind_session_runner(client.patch, live_server, chat, str(_server_state["runner_id"]))
            send_user_text(client, session_id=chat, text="Revise the original report")
            poll_until(
                lambda: target.read_text() == "first report\n",
                timeout_s=60,
                interval_s=0.1,
            )
            resources = f"/v1/sessions/{chat}/resources/environments/default"
            capture = {}

            def captured():
                nonlocal capture
                capture = (
                    client.get(
                        resources + "/changes",
                        params={
                            "source": "agent",
                            "baseline": "last_turn",
                        },
                    )
                    .raise_for_status()
                    .json()
                )
                return bool(capture["data"])

            poll_until(captured, timeout_s=15, interval_s=0.2)
            assert [entry["path"] for entry in capture["data"]] == ["report.txt"]
            detail = (
                client.get(
                    resources + "/agent-diff",
                    params={
                        "path": "report.txt",
                        "baseline": "last_turn",
                        "turn_id": capture["turn_id"],
                    },
                )
                .raise_for_status()
                .json()
            )
            assert (detail["before"], detail["after"]) == ("original report\n", "first report\n")
            assert detail["turn_id"] == capture["turn_id"]
        finally:
            client.delete(f"/v1/sessions/{chat}").raise_for_status()
