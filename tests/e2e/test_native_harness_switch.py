# Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
"""Exercise both native history converters, host and runners against a local provider."""

import json
import os
import shutil
import sys
from collections.abc import Iterator
from contextlib import contextmanager
from pathlib import Path
from uuid import uuid4

import httpx
import pytest

from dev.repro_env.runtime import write_model_config
from tests._helpers.host import Host, isolated_host
from tests._helpers.live_server import isolated_local_server
from tests._helpers.session import send_user_text
from tests.e2e.conftest import configure_mock_llm, get_mock_requests, set_fallback_mock_llm
from tests.e2e.test_codex_rotated_bridge_relaunch_e2e import _get, _wait
from tests.e2e.test_host_claude_native_e2e import _claude_native_agent_id
from tests.e2e.test_host_codex_native_e2e import _codex_native_agent_id, _poll_for_assistant_marker

# A loopback provider has no subscription login. Only the test host simulates that probe.
_TEST_HOST = """
from omnigent.host._daemon_entry import main
from omnigent.onboarding import harness_install
harness_install.check_default_claude_login = lambda env: True
main()
"""


@contextmanager
def native_switch_stack(
    tmp_path: Path, mock: str, *, web_dist: Path | None = None, extra_args: tuple[str, ...] = ()
) -> Iterator[tuple[httpx.Client, Host, Path]]:
    """Give native API and browser tests the same isolated host and provider setup."""
    for binary in ("claude", "codex", "tmux"):
        if shutil.which(binary) is None:
            pytest.skip(f"Requires {binary}")
    root = tmp_path / "config"
    write_model_config(root, mock, "claude-sonnet-4-20250514", "gpt-5.4-mini")
    config = json.loads((root / "config.yaml").read_text())
    base = {
        key: os.environ[key]
        for key in (
            "PATH",
            "LANG",
            "LC_ALL",
            "OMNIGENT_HARNESS_TMP_PARENT",
            "PYTHONDONTWRITEBYTECODE",
        )
        if key in os.environ
    }
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    env = {
        "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC": "1",
        "OMNIGENT_SKIP_ONBOARD": "1",
        "OMNIGENT_NO_UPDATE_CHECK": "1",
        "TERM": "xterm-256color",
    }
    set_fallback_mock_llm(mock, key="_policy_llm_", text='{"action":"allow","reason":""}')
    set_fallback_mock_llm(mock, key="default", text="Acknowledged.")
    with (
        isolated_local_server(
            tmp_path / "server",
            base_env=base,
            env={
                **env,
                **(
                    {"OMNIGENT_WEB_UI_DIST": str(web_dist)}
                    if web_dist
                    else {"OMNIGENT_SKIP_WEB_UI": "true"}
                ),
            },
            extra_args=extra_args,
        ) as url,
        isolated_host(
            tmp_path / "host",
            url,
            base_env=base,
            env=env,
            config=config,
            command=[sys.executable, "-c", _TEST_HOST, "--server", url],
        ) as host,
        httpx.Client(
            base_url=url,
            timeout=90,
            trust_env=False,
            headers={"x-omnigent-background-session-titles": "off"},
        ) as client,
    ):
        host.wait_online(client)
        yield client, host, workspace


@pytest.mark.posix_only
@pytest.mark.timeout(300)
def test_idle_native_switch_replays_intervening_turns(
    tmp_path: Path, isolated_mock_llm_server_url: str
) -> None:
    mock = isolated_mock_llm_server_url
    with native_switch_stack(tmp_path, mock) as (client, host, workspace):
        codex = _codex_native_agent_id(client)
        claude = _claude_native_agent_id(client)
        created = client.post(
            "/v1/sessions",
            json={"host_id": host.host_id, "agent_id": codex, "workspace": str(workspace)},
        )
        assert created.is_success, created.text
        session = created.json()["id"]
        path = f"/v1/sessions/{session}"

        def signed_out_profile(harness: str) -> str:
            profile = client.post(
                f"/v1/hosts/{host.host_id}/harnesses/{harness}/accounts",
                json={"name": "Unsigned"},
            )
            assert profile.status_code == 201, profile.text
            return profile.json()["id"]

        unsigned = {
            codex: signed_out_profile("codex-native"),
            claude: signed_out_profile("claude-native"),
        }
        history: list[str] = []
        agent = codex
        # Return immediately after readiness, then repeat with a turn in Claude.
        for targets in ((), (claude, codex), (claude,), (codex,)):
            if len(targets) == 1:
                # Both the current account and the target must be checked before retiring a runner.
                before = _get(client, path)
                for refused in (
                    client.put(
                        f"{path}/harness-account", json={"harness_account_id": unsigned[agent]}
                    ),
                    client.post(
                        f"{path}/switch-agent",
                        json={"agent_id": targets[0], "harness_account_id": unsigned[targets[0]]},
                    ),
                ):
                    assert refused.status_code == 409 and "Sign in" in refused.text, refused.text
                after = _get(client, path)
                assert after["agent_id"] == agent
                assert after["runner_id"] == before["runner_id"] and after["runner_id"]
                assert _get(client, f"{path}/harness-account")["harness_account_id"] is None
            for agent in targets:
                switched = client.post(
                    f"{path}/switch-agent",
                    json={
                        "agent_id": agent,
                        "harness_account_id": None,
                        "confirm_broader_permissions": True,
                    },
                )
                assert switched.is_success, switched.text
                assert switched.json()["session_id"] == session
                assert switched.json()["agent_id"] == agent

            prompt, reply = f"remember_{uuid4().hex}", f"answer_{uuid4().hex}"
            configure_mock_llm(mock, [{"text": reply}], key=prompt, match=prompt)
            set_fallback_mock_llm(mock, key=prompt, text=reply)
            send_user_text(client, session_id=session, text=prompt)
            _poll_for_assistant_marker(client, session_id=session, marker=reply, timeout=60)
            _wait(lambda: _get(client, path).get("status") == "idle", "idle session", 20)
            field = "input" if agent == codex else "messages"
            requests = [json.dumps(req.get(field)) for req in get_mock_requests(mock)]
            assert any(
                prompt in body and all(body.count(marker) == 1 for marker in history)
                for body in requests
            ), "A real CLI omitted or duplicated earlier turns"
            history.extend((prompt, reply))
            transcript = json.dumps(_get(client, f"{path}/items")["data"])
            assert all(transcript.count(marker) == 1 for marker in history)
