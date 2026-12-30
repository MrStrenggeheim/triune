# Modified for Triune.
"""The same runner and Claude hook must accept a renewed Triune session token."""

from __future__ import annotations

import json
import os
import subprocess
import sys
import threading
import time
from collections.abc import Iterator
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import httpx
import pytest
import yaml

from tests._helpers.live_server import isolated_local_server
from tests._helpers.session import bundle_files, post_session_bundle

_REPO_ROOT = Path(__file__).resolve().parents[2]

_PYTHONPATH = os.pathsep.join(
    [
        str(_REPO_ROOT),
        str(_REPO_ROOT / "sdks" / "python-client"),
        str(_REPO_ROOT / "sdks" / "ui"),
        os.environ.get("PYTHONPATH", ""),
    ]
)

_HOOK_TIMEOUT_S = 180.0

_EXTERNAL_SID = "11111111-2222-4333-8444-555566667777"


def _localhost_env(extra: dict[str, str] | None = None) -> dict[str, str]:
    """Build a worktree subprocess environment without proxy settings."""
    env = {
        **os.environ,
        "PYTHONPATH": _PYTHONPATH,
        "NO_PROXY": "127.0.0.1,localhost",
        "no_proxy": "127.0.0.1,localhost",
    }
    for name in ("HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy"):
        env.pop(name, None)
    env.update(extra or {})
    return env


def _create_session(client: httpx.Client, base_url: str) -> str:
    """Register a minimal agent and return its session ID."""
    cfg = {
        "name": "cli-renewal-repro",
        "prompt": "You are a test agent.",
        "executor": {"harness": "openai-agents", "model": "gpt-4o-mini"},
    }
    data = yaml.safe_dump(cfg).encode()
    bundle_bytes = bundle_files({"cli-renewal-repro.yaml": data})
    resp = post_session_bundle(client.post, f"{base_url}/v1/sessions", bundle_bytes, timeout=30.0)
    resp.raise_for_status()
    return str(resp.json()["session_id"])


@pytest.fixture
def policy_proxy(tmp_path: Path) -> Iterator[tuple[str, str, list[str | None]]]:
    """Require each real hook request to carry the current bearer before forwarding."""
    with (
        isolated_local_server(tmp_path / "server") as upstream,
        httpx.Client(trust_env=False) as client,
    ):
        session_id = _create_session(client, upstream)
        path = f"/v1/sessions/{session_id}/policies/evaluate"
        seen: list[str | None] = []

        class PolicyHandler(BaseHTTPRequestHandler):
            def do_POST(self) -> None:
                if self.path != path:
                    self.send_error(404)
                    return
                body = self.rfile.read(int(self.headers["Content-Length"]))
                expected = "Bearer first" if not seen else "Bearer renewed"
                authorization = self.headers.get("Authorization")
                seen.append(authorization)
                if authorization != expected:
                    self.send_error(401)
                    return
                response = client.post(upstream + path, json=json.loads(body), timeout=10)
                self.send_response(response.status_code)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(response.content)))
                self.end_headers()
                self.wfile.write(response.content)

        with ThreadingHTTPServer(("127.0.0.1", 0), PolicyHandler) as server:
            thread = threading.Thread(target=server.serve_forever, daemon=True)
            thread.start()
            try:
                yield f"http://127.0.0.1:{server.server_port}", session_id, seen
            finally:
                server.shutdown()
                thread.join(timeout=5)


def _run_prompt_submit_hook(bridge_dir: Path, prompt: str) -> subprocess.CompletedProcess[bytes]:
    """Run the production ``UserPromptSubmit`` hook subprocess."""
    payload = json.dumps(
        {
            "hook_event_name": "UserPromptSubmit",
            "prompt": prompt,
            "session_id": _EXTERNAL_SID,
            "cwd": str(bridge_dir),
        }
    ).encode()
    return subprocess.run(
        [
            sys.executable,
            "-m",
            "triune.harnesses.claude_native.hook",
            "evaluate-policy",
            "--bridge-dir",
            str(bridge_dir),
        ],
        input=payload,
        capture_output=True,
        timeout=_HOOK_TIMEOUT_S,
        env=_localhost_env(),
    )


def test_prompt_survives_stored_token_rotation_mid_session(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    policy_proxy: tuple[str, str, list[str | None]],
) -> None:
    """Exercise both sides of token rotation on the same live relay."""
    from triune.cli_auth import open_server_client, store_token
    from triune.harnesses.claude_native.bridge import (
        prepare_bridge_dir,
        start_tool_relay,
        write_active_session_id,
    )
    from triune.runner._entry import _make_auth_token_factory, _RunnerAuth

    fake_home = tmp_path / "home"
    fake_home.mkdir()
    monkeypatch.setenv("HOME", str(fake_home))
    monkeypatch.setenv("TRIUNE_DATA_DIR", str(fake_home / ".triune"))
    monkeypatch.setenv("TRIUNE_CONFIG_HOME", str(fake_home / ".triune"))
    monkeypatch.delenv("TRIUNE_AUTH_PROVIDER", raising=False)
    monkeypatch.setenv("TRIUNE_AUTH_ENABLED", "0")
    monkeypatch.setenv("TRIUNE_LOCAL_SINGLE_USER", "1")
    for name in list(os.environ):
        if name.startswith("TRIUNE_RUNNER"):
            monkeypatch.delenv(name)
    monkeypatch.delenv("RUNNER_SERVER_URL", raising=False)

    import asyncio

    base_url, session_id, seen = policy_proxy
    relay = None
    policy_client = None
    loop = asyncio.new_event_loop()
    loop_thread = threading.Thread(target=loop.run_forever, daemon=True)
    loop_thread.start()
    try:
        store_token(base_url, "first", "user@example.test", time.time() + 3600)
        factory = _make_auth_token_factory(base_url)
        assert factory is not None
        assert factory() == "first"

        policy_client = open_server_client(
            base_url,
            auth=_RunnerAuth(factory, server_url=base_url),
            timeout=httpx.Timeout(5.0, read=None),
            follow_redirects=False,
        )

        bridge_dir = prepare_bridge_dir(session_id, workspace=tmp_path)

        async def _noop_tool(name: str, arguments: dict[str, object]) -> dict[str, object]:
            del name, arguments
            return {}

        relay = start_tool_relay(
            bridge_dir=bridge_dir,
            tools=[],
            tool_executor=_noop_tool,
            loop=loop,
            policy_client=policy_client,
            session_id=session_id,
        )
        write_active_session_id(bridge_dir, session_id)

        control = _run_prompt_submit_hook(bridge_dir, "hello before the renewal")
        assert seen == ["Bearer first"]
        assert control.returncode == 0 and not control.stdout.strip(), (
            "Control leg (before the renewal) unexpectedly blocked the prompt -- the "
            "server/relay/auth chain is unhealthy, so the post-renewal leg would prove "
            f"nothing. hook returncode={control.returncode} "
            f"stdout={control.stdout.decode()!r} "
            f"stderr={control.stderr.decode()!r}"
        )

        store_token(base_url, "renewed", "user@example.test", time.time() + 3600)
        after = _run_prompt_submit_hook(bridge_dir, "hello after renewal")
        assert seen == ["Bearer first", "Bearer renewed"]
        assert factory() == "renewed"
        fresh_factory = _make_auth_token_factory(base_url)
        assert fresh_factory is not None and fresh_factory() == "renewed"
        assert after.returncode == 0 and not after.stdout.strip(), (
            f"hook returncode={after.returncode} stdout={after.stdout.decode()!r}\n"
            f"hook stderr={after.stderr.decode().strip()!r}"
        )
    finally:
        try:
            if relay is not None:
                relay.close()
            if policy_client is not None:
                asyncio.run_coroutine_threadsafe(policy_client.aclose(), loop).result(timeout=10)
        finally:
            loop.call_soon_threadsafe(loop.stop)
            loop_thread.join(timeout=5)
            assert not loop_thread.is_alive()
            loop.close()
