# Modified for Triune.
"""A rejected Triune account bearer should surface actionable sign-in guidance."""

from __future__ import annotations

import json
import os
import subprocess
import sys
import threading
from collections.abc import Iterator
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import pytest

_REPO_ROOT = Path(__file__).resolve().parents[2]
_EDGE_ERROR = "Invalid access token: internal detail"

# Launch budget: agent bundle prep + pre-flight + session-create against a
# loopback stub — no runner ever comes online, so failure is fast; the
# ceiling only covers cold interpreter + import time on a loaded CI box.
_RUN_TIMEOUT_S = 120

_ENV_TO_CLEAR = (
    "ANTHROPIC_API_KEY",
    "OPENAI_API_KEY",
    "TRIUNE_DATA_DIR",
    "TRIUNE_CONFIG_HOME",
    "TRIUNE_REMOTE_AUTH_TOKEN",
    "TRIUNE_DATABASE_URI",
    "TRIUNE_RUNNER_TUNNEL_TOKEN",
    # Proxy vars would route the loopback stub through a proxy that can't
    # reach it (the CLI's clients pass trust_env for non-loopback URLs).
    "HTTP_PROXY",
    "HTTPS_PROXY",
    "http_proxy",
    "https_proxy",
)


class _AuthHandler(BaseHTTPRequestHandler):
    """Accept discovery and reject only the mounted session creation."""

    protocol_version = "HTTP/1.1"

    # Populated by the fixture: every request line seen, for assertions on
    # what the CLI actually sent (e.g. that the create POST happened).
    requests_seen: list[tuple[str, str, bool]] = []

    def _drain_body(self) -> None:
        length = int(self.headers.get("Content-Length") or 0)
        while length > 0:
            chunk = self.rfile.read(min(length, 65536))
            if not chunk:
                break
            length -= len(chunk)

    def _answer(self) -> None:
        self._drain_body()
        correct_token = self.headers.get("Authorization") == "Bearer revoked"
        type(self).requests_seen.append((self.command, self.path, correct_token))
        if self.command == "POST" and self.path == "/team/v1/sessions":
            payload = {"error": {"code": "unauthorized", "message": _EDGE_ERROR}}
            status = 401
        elif self.command == "GET" and self.path.startswith("/team/v1/"):
            payload = {"user_id": "user@example.test", "data": [], "hosts": []}
            status = 200
        elif self.command == "GET" and self.path == "/team/health":
            payload = {"status": "ok"}
            status = 200
        else:
            status, payload = 404, {}
        body = json.dumps(payload).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    do_GET = _answer
    do_POST = _answer
    do_PATCH = _answer
    do_PUT = _answer
    do_DELETE = _answer

    def log_message(self, fmt: str, *args: object) -> None:
        pass


@pytest.fixture
def auth_server() -> Iterator[str]:
    """Run a local server that rejects the stale Triune bearer."""
    _AuthHandler.requests_seen = []
    # Port 0 lets the OS pick a free port; read it back off the bound server.
    server = ThreadingHTTPServer(("127.0.0.1", 0), _AuthHandler)
    port = server.server_address[1]
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        yield f"http://127.0.0.1:{port}/team"
    finally:
        server.shutdown()
        server.server_close()
        thread.join(timeout=5)


@pytest.fixture
def expired_credential_home(tmp_path: Path, auth_server: str) -> Path:
    """Stage an unexpired local token that the server revoked."""
    home = tmp_path / "home"
    state = home / ".triune"
    state.mkdir(parents=True)
    (state / "auth_tokens.json").write_text(
        json.dumps({auth_server: {"token": "revoked", "expires_at": 4102444800}})
    )
    return home


@pytest.fixture
def agent_yaml(tmp_path: Path) -> Path:
    """Write the minimal agent spec the user launches."""
    path = tmp_path / "agent.yaml"
    path.write_text(
        "name: expired-credential-repro\n"
        "description: Minimal agent for the expired-credential launch repro.\n"
        "executor:\n"
        "  model: gpt-4o\n"
        "prompt: |\n"
        "  You are a test agent.\n"
    )
    return path


def _launch_env(home: Path) -> dict[str, str]:
    """Subprocess env: isolated HOME/state, no ambient creds, no proxies.

    :param home: The staged isolated home directory.
    :returns: Environment for the ``triune run`` subprocess.
    """
    env = os.environ.copy()
    for key in _ENV_TO_CLEAR:
        env.pop(key, None)
    env["HOME"] = str(home)
    env["TRIUNE_DATA_DIR"] = str(home / ".triune")
    env["NO_PROXY"] = "127.0.0.1,localhost"
    env["no_proxy"] = "127.0.0.1,localhost"
    env["TERM"] = "dumb"
    env["PYTHONPATH"] = os.pathsep.join(
        [
            str(_REPO_ROOT),
            str(_REPO_ROOT / "sdks" / "python-client"),
            str(_REPO_ROOT / "sdks" / "ui"),
            env.get("PYTHONPATH", ""),
        ]
    )
    return env


@pytest.mark.timeout(_RUN_TIMEOUT_S + 60)
def test_rejected_stored_credential_offers_reauth(
    auth_server: str,
    expired_credential_home: Path,
    agent_yaml: Path,
) -> None:
    """The CLI should prompt for sign-in without printing the server body."""
    proc = subprocess.run(
        [
            sys.executable,
            "-m",
            "triune.cli",
            "run",
            str(agent_yaml),
            "--server",
            auth_server,
            "-p",
            "hi",
        ],
        env=_launch_env(expired_credential_home),
        cwd=str(expired_credential_home),
        capture_output=True,
        text=True,
        timeout=_RUN_TIMEOUT_S,
    )
    output = proc.stdout + proc.stderr

    # The journey must fail (the credential IS invalid) — but gracefully.
    assert proc.returncode != 0, (
        f"launch unexpectedly succeeded against the rejecting edge:\n{output}"
    )

    # Never a crash-handler screen or raw traceback (the reported symptom).
    assert "Traceback (most recent call last)" not in output, (
        f"launch crashed with a traceback instead of a friendly error:\n{output}"
    )

    assert ("POST", "/team/v1/sessions", True) in _AuthHandler.requests_seen
    assert "triune login" in output, output
    assert _EDGE_ERROR not in output
