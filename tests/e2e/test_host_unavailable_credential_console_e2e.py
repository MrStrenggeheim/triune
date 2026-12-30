# Modified for Triune.
"""Check that an unavailable provider credential does not crash host startup."""

from __future__ import annotations

import contextlib
import io
import json
import os
import re
import signal
import sys
import time
from pathlib import Path

import httpx
import pytest

pexpect = pytest.importorskip("pexpect")

_REPO_ROOT = Path(__file__).resolve().parents[2]

_ANSI_RE = re.compile(rb"\x1b\[[0-9;?]*[A-Za-z]")

_CONNECTED_RE = re.compile(rb"Connected as '[^']+' \(([0-9a-f]{32})\)")

_TRACEBACK_MARKERS = ("Traceback (most recent call last)", "CalledProcessError")


def _stage_home(home: Path) -> None:
    config = home / ".triune"
    config.mkdir()
    provider = {
        "kind": "gateway",
        "default": ["anthropic"],
        "anthropic": {
            "base_url": "http://127.0.0.1:1",
            "auth_command": "exit 1",
            "models": {"default": "claude-sonnet-4-6"},
        },
    }
    (config / "config.yaml").write_text(json.dumps({"providers": {"offline": provider}}))


def _host_env(home: Path) -> dict[str, str]:
    """Isolate the host from ambient API keys."""
    env = os.environ.copy()
    env["HOME"] = str(home)
    env["NO_COLOR"] = "1"
    env["TERM"] = "xterm"
    for var in [name for name in env if name.startswith(("ANTHROPIC_", "OPENAI_"))]:
        del env[var]
    env.pop("TRIUNE_DATA_DIR", None)
    env["TRIUNE_CONFIG_HOME"] = str(home / ".triune")
    pythonpath = [
        str(_REPO_ROOT),
        str(_REPO_ROOT / "sdks" / "python-client"),
        str(_REPO_ROOT / "sdks" / "ui"),
    ]
    if env.get("PYTHONPATH"):
        pythonpath.append(env["PYTHONPATH"])
    env["PYTHONPATH"] = os.pathsep.join(pythonpath)
    return env


def test_host_boot_with_unavailable_credential_keeps_terminal_traceback_free(
    live_server: str,
    http_client: httpx.Client,
    tmp_path: Path,
) -> None:
    """The host remains online and responds to a picker request."""
    home = tmp_path / "home"
    home.mkdir()
    _stage_home(home)

    child = pexpect.spawn(
        sys.executable,
        ["-m", "triune", "host", "--server", live_server, "--non-interactive", "--no-open"],
        env=_host_env(home),
        encoding=None,
        dimensions=(50, 200),
        timeout=120,
        cwd=str(tmp_path),
    )
    console = io.BytesIO()
    child.logfile_read = console
    try:
        child.expect(_CONNECTED_RE, timeout=120)
        host_id = child.match.group(1).decode()

        response = http_client.get(
            f"/v1/hosts/{host_id}/harnesses/claude-native/model-options", timeout=90
        )
        response.raise_for_status()
        assert "claude-sonnet-4-6" in response.text

        # Drain what the probe mirrored to the PTY after the barrier.
        deadline = time.monotonic() + 5.0
        while time.monotonic() < deadline:
            try:
                child.read_nonblocking(size=65536, timeout=1)
            except pexpect.TIMEOUT:
                continue
            except pexpect.EOF:
                break
    finally:
        with contextlib.suppress(OSError):
            child.kill(signal.SIGINT)
        with contextlib.suppress(pexpect.TIMEOUT, pexpect.EOF):
            child.expect(pexpect.EOF, timeout=15)
        child.close(force=True)

    output = _ANSI_RE.sub(b"", console.getvalue()).decode("utf-8", "replace")

    offending = [marker for marker in _TRACEBACK_MARKERS if marker in output]
    assert not offending, (
        "`triune host` spilled internal credential-resolver tracebacks onto the "
        f"terminal with an unavailable provider credential ({offending}):\n{output}"
    )
