# Modified for Triune.
"""Inspect the actual skill index each wrapped harness submits to the mock."""

from __future__ import annotations

import json
import shutil
from pathlib import Path

import httpx
import yaml

from tests.e2e.conftest import (
    configure_mock_llm,
    create_runner_bound_session,
    get_mock_requests,
    poll_session_until_terminal,
    send_user_message_to_session,
    upload_agent,
)


def skill_prompt(
    client: httpx.Client, runner_id: str, fixture: str, tmp_path: Path, endpoint: str
) -> str:
    """Return only the model request for this turn, excluding unrelated background tasks."""
    source = Path(__file__).resolve().parents[1] / "resources" / "agents" / fixture
    bundle = shutil.copytree(source, tmp_path / fixture)
    spec = bundle / f"{fixture}.yaml"
    config = yaml.safe_load(spec.read_text())
    config["executor"]["auth"] = {"type": "provider", "name": "e2e-mock"}
    spec.write_text(yaml.safe_dump(config))
    agent = upload_agent(client, bundle)
    session_id = create_runner_bound_session(client, agent_name=agent, runner_id=runner_id)
    marker = f"skill-probe-{session_id}"
    configure_mock_llm(endpoint, [{"text": "Skill probe completed"}], key=marker, match=marker)
    response_id = send_user_message_to_session(
        client, session_id=session_id, content=f"List all available skill names. {marker}"
    )
    body = poll_session_until_terminal(
        client, session_id=session_id, response_id=response_id, timeout=120
    )
    assert body["status"] == "completed", body.get("error")
    requests = [json.dumps(request) for request in get_mock_requests(endpoint)]
    prompts = [request for request in requests if marker in request]
    assert prompts, "The model received no request containing the skill probe"
    return prompts[0]
