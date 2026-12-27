# Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
"""Private execution settings through a real host, runner and local Responses provider."""

import json
import os
import shutil
from pathlib import Path
from uuid import uuid4

import httpx
import pytest

from dev.repro_env.runtime import write_model_config
from tests._helpers.host import isolated_host
from tests._helpers.live_server import isolated_local_server
from tests._helpers.session import send_user_text
from tests.e2e.conftest import configure_mock_llm, get_mock_requests, set_fallback_mock_llm
from tests.e2e.test_codex_rotated_bridge_relaunch_e2e import _get, _wait
from tests.e2e.test_host_codex_native_e2e import _poll_for_assistant_marker
from tests.server.helpers import build_agent_bundle

pytestmark = [pytest.mark.posix_only, pytest.mark.timeout(240)]
_MODEL = "gpt-5.5"
_DEFAULTS = "/v1/execution-defaults"


@pytest.fixture
def custom_agent(tmp_path: Path, isolated_mock_llm_server_url: str):
    for binary in ("codex", "tmux"):
        if shutil.which(binary) is None:
            pytest.skip(f"Requires {binary}")
    mock = isolated_mock_llm_server_url
    root = tmp_path / "config"
    write_model_config(root, mock, "claude-sonnet-4-20250514", "gpt-5.4-mini")
    config = json.loads((root / "config.yaml").read_text())
    base = {key: os.environ[key] for key in ("PATH", "LANG", "LC_ALL") if key in os.environ}
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    env = {
        "OMNIGENT_SKIP_ONBOARD": "1",
        "OMNIGENT_NO_UPDATE_CHECK": "1",
        "OMNIGENT_FEATURES": "automations_v2",
        "TERM": "xterm-256color",
    }
    set_fallback_mock_llm(mock, key="_policy_llm_", text='{"action":"allow","reason":""}')
    set_fallback_mock_llm(mock, key="default", text="Acknowledged.")
    with (
        isolated_local_server(tmp_path / "server", base_env=base, env=env) as url,
        isolated_host(tmp_path / "host", url, base_env=base, env=env, config=config) as host,
        httpx.Client(
            base_url=url,
            timeout=90,
            trust_env=False,
            headers={"x-omnigent-background-session-titles": "off"},
        ) as client,
    ):
        host.wait_online(client)
        bundle = build_agent_bundle(
            "reviewer",
            executor={"type": "omnigent", "config": {"harness": "claude-sdk"}},
            include_llm=False,
        )
        installed = client.post("/v1/agents", files={"bundle": ("agent.tar.gz", bundle)})
        assert installed.is_success, installed.text
        agent = installed.json()["id"]
        linked = client.post(
            "/v1/harness-identities",
            json={
                "harness": "codex-native",
                "host_id": host.host_id,
                "account_id": None,
                "name": "Studio",
            },
        )
        assert linked.is_success, linked.text
        settings = {
            "harness": "codex-native",
            "account": linked.json()["identities"][0]["id"],
            "model": _MODEL,
            "effort": "high",
            "speed": "priority",
            "approval": "read-only",
        }
        saved = client.put(_DEFAULTS, json={"agent_id": agent, "defaults": settings})
        assert saved.is_success, saved.text
        assert _get(client, _DEFAULTS)["agents"][agent] == settings
        yield (
            client,
            {"agent_id": agent, "host_id": host.host_id, "workspace": str(workspace)},
            settings,
        )


def test_custom_defaults_survive_runner_relaunch(
    custom_agent, isolated_mock_llm_server_url: str
) -> None:
    client, launch, settings = custom_agent
    mock = isolated_mock_llm_server_url
    created = client.post("/v1/sessions", json=launch)
    assert created.is_success, created.text
    session = created.json()["id"]
    path = f"/v1/sessions/{session}"

    def turn(phase: str, history: tuple[str, ...] = ()):
        prompt, reply = f"{phase}_{uuid4().hex}", f"answer_{uuid4().hex}"
        configure_mock_llm(mock, [{"text": reply}], key=prompt, match=prompt)
        set_fallback_mock_llm(mock, key=prompt, text=reply)
        send_user_text(client, session_id=session, text=prompt)
        _poll_for_assistant_marker(client, session_id=session, marker=reply, timeout=60)
        _wait(lambda: _get(client, path).get("status") == "idle", "idle session", 20)
        snapshot = _get(client, path)
        assert snapshot["harness"] == settings["harness"]
        assert snapshot["model_override"] == _MODEL
        assert snapshot["reasoning_effort"] == "high"
        assert snapshot["codex_service_tier"] == settings["speed"]
        assert "read-only" in snapshot["terminal_launch_args"]
        assert _get(client, path + "/harness-account")["harness_account_id"] is None
        sent = [req for req in get_mock_requests(mock) if prompt in json.dumps(req.get("input"))]
        assert sent and sent[0]["model"] == _MODEL
        assert sent[0]["reasoning"]["effort"] == "high"
        # A custom provider offers no Fast tier. Keep the saved choice but do
        # not request a paid tier from a provider that didn't advertise it.
        assert sent[0].get("service_tier") != "priority"
        assert all(json.dumps(sent[0]["input"]).count(marker) == 1 for marker in history)
        return snapshot["runner_id"], (prompt, reply)

    runner, first_turn = turn("first")
    clear = {"agent_id": launch["agent_id"], "defaults": {}}
    denied = client.put(_DEFAULTS, json=clear)
    assert (
        denied.status_code == 409
        and denied.json()["error"]["code"] == "permission_confirmation_required"
    )
    client.put(_DEFAULTS, json={**clear, "confirm_broader_permissions": True}).raise_for_status()
    client.post(path + "/events", json={"type": "stop_session"}).raise_for_status()
    _wait(lambda: not _get(client, f"/v1/runners/{runner}/status")["online"], "runner stop")
    resumed, _ = turn("resumed", first_turn)
    assert resumed != runner
