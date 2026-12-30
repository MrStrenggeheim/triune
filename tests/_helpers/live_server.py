# Modified for Triune.
"""
Shared startup helpers for real ``triune.cli server`` subprocesses.

Use :func:`isolated_local_server` for single-user regression tests with a
temporary database and local header auth. It owns startup, health polling,
and teardown; callers retain their scenario-specific setup and assertions.
Use :func:`find_free_port` or :func:`reserve_port` for custom test servers.
"""

from __future__ import annotations

import os
import signal
import socket
import subprocess
import sys
import tarfile
import tempfile
import time
from collections.abc import Iterator, Mapping, Sequence
from contextlib import contextmanager
from pathlib import Path

import httpx

# Project root — this file lives at tests/_helpers/live_server.py.
_REPO_ROOT = Path(__file__).resolve().parents[2]


def find_free_port() -> int:
    """
    Find a free TCP port by binding to port 0.

    The port is released before this returns, so another listener can claim it
    first; use :func:`reserve_port` when other sockets bind in the meantime.

    :returns: An available port number, e.g. ``58234``.
    """
    with reserve_port() as sock:
        return sock.getsockname()[1]


@contextmanager
def reserve_port() -> Iterator[socket.socket]:
    """
    Hold a free loopback TCP port until the caller releases it.

    Close the yielded socket immediately before the owning process binds the
    port, so ephemeral listeners started earlier cannot be assigned it.

    :returns: A context manager yielding the bound socket; read the port from
        ``sock.getsockname()[1]``.
    """
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.bind(("127.0.0.1", 0))
        yield sock


def local_server_env(
    extra: dict[str, str], *, base_env: Mapping[str, str] | None = None
) -> dict[str, str]:
    """Use the local identity by default and apply explicit auth overrides last."""
    source = os.environ if base_env is None else base_env
    pythonpath = [
        str(_REPO_ROOT),
        str(_REPO_ROOT / "sdks" / "python-client"),
        str(_REPO_ROOT / "sdks" / "ui"),
        *filter(None, source.get("PYTHONPATH", "").split(os.pathsep)),
    ]
    env = {
        **source,
        "PYTHONPATH": os.pathsep.join(pythonpath),
        "NO_PROXY": "127.0.0.1,localhost",
        "no_proxy": "127.0.0.1,localhost",
        "TRIUNE_AUTH_ENABLED": "0",
        "TRIUNE_LOCAL_SINGLE_USER": "1",
    }
    for name in ("HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy"):
        env.pop(name, None)
    for name in list(env):
        if (
            name.startswith(("TRIUNE_OIDC_", "TRIUNE_DEBUG_LOG_"))
            or name.endswith(("_SECRET", "_API_KEY", "_TOKEN", "_CONFIG_PROFILE"))
            or name == "TRIUNE_AUTH_PROVIDER"
        ):
            env.pop(name, None)
    env.update(extra)
    return env


def isolated_process_env(
    home: Path, overrides: Mapping[str, str | None], base_env: Mapping[str, str] | None
) -> dict[str, str]:
    """Build an isolated runtime environment; None overrides remove inherited keys."""
    if {"HOME", "TRIUNE_DATA_DIR"} & overrides.keys():
        raise ValueError("HOME and TRIUNE_DATA_DIR are owned by the isolated stack")
    env = local_server_env({}, base_env=base_env)
    # Keep the suite's private harness root so this runtime never sweeps a live one.
    harness_tmp_parent = env.get("TRIUNE_HARNESS_TMP_PARENT")
    # A parent runner's identity, zygote FDs and logging paths cannot belong to
    # this fresh runtime. Tests opt into their required settings explicitly.
    for name in list(env):
        if name.startswith("TRIUNE") or name == "RUNNER_SERVER_URL":
            env.pop(name)
    if harness_tmp_parent is not None:
        env["TRIUNE_HARNESS_TMP_PARENT"] = harness_tmp_parent
    env.update(
        HOME=str(home),
        TRIUNE_DATA_DIR=str(home / ".triune"),
        TRIUNE_AUTH_ENABLED="0",
        TRIUNE_LOCAL_SINGLE_USER="1",
        TRIUNE_DISABLE_CATALOG_LOOKUP="1",
        TRIUNE_DISABLE_TELEMETRY="1",
    )
    for name, value in overrides.items():
        if value is None:
            env.pop(name, None)
        else:
            env[name] = value
    return env


def terminate_process(proc: subprocess.Popen[bytes] | subprocess.Popen[str] | None) -> None:
    """Reap a running child, escalating SIGTERM to SIGKILL after ten seconds."""
    if proc is None or proc.poll() is not None:
        return
    proc.send_signal(signal.SIGTERM)
    try:
        proc.wait(timeout=10)
    except subprocess.TimeoutExpired:
        proc.kill()
        proc.wait(timeout=5)


@contextmanager
def isolated_local_server(
    tmp_path: Path,
    *,
    bootstrap: str = "from triune.cli import main\n\nmain()\n",
    poll_interval: float = 0.5,
    health_timeout: float = 120.0,
    env: Mapping[str, str | None] | None = None,
    base_env: Mapping[str, str] | None = None,
    extra_args: Sequence[str] = (),
    cwd: Path | None = None,
) -> Iterator[str]:
    """Run this checkout's server; yield its URL and retain server.log.

    Supply a bootstrap only when the scenario needs a fault installed before
    the CLI starts. Defaults to single-user header auth; env can override or
    remove defaults (None removes a key). Extra CLI args configure agents, etc.
    HOME and data belong to this server.
    """
    tmp_path.mkdir(parents=True, exist_ok=True)
    home = tmp_path / "server-home"
    home.mkdir(exist_ok=True)
    port = find_free_port()
    base_url = f"http://127.0.0.1:{port}"
    log_path = tmp_path / "server.log"
    with log_path.open("w") as log:
        proc = subprocess.Popen(
            [
                sys.executable,
                "-c",
                bootstrap,
                "server",
                "--host",
                "127.0.0.1",
                "--port",
                str(port),
                "--database-uri",
                f"sqlite:///{tmp_path / 'chat.db'}",
                "--artifact-location",
                str(tmp_path / "artifacts"),
                *extra_args,
            ],
            env=isolated_process_env(home, env or {}, base_env),
            cwd=cwd,
            stdout=log,
            stderr=subprocess.STDOUT,
        )
        try:
            deadline = time.monotonic() + health_timeout
            last = "not polled"
            with httpx.Client(trust_env=False) as client:
                while time.monotonic() < deadline:
                    assert proc.poll() is None, (
                        f"Server exited with code {proc.returncode} before becoming healthy.\n"
                        f"Server log tail:\n{log_path.read_text(errors='replace')[-4000:]}"
                    )
                    try:
                        resp = client.get(f"{base_url}/health", timeout=2.0)
                        if resp.status_code == 200:
                            break
                        last = f"HTTP {resp.status_code}"
                    except httpx.HTTPError as exc:
                        last = f"{type(exc).__name__}: {exc}"
                    time.sleep(poll_interval)
                else:
                    raise AssertionError(
                        f"{base_url}/health never became healthy: {last} "
                        f"(process exit code: {proc.poll()})\n"
                        f"Server log tail:\n{log_path.read_text(errors='replace')[-4000:]}"
                    )
            yield base_url
        finally:
            terminate_process(proc)


def upload_agent(client: httpx.Client, agent_dir: Path) -> str:
    """
    Tar+gzip an agent directory and upload via multipart
    ``POST /v1/sessions``.

    Creates a session with the bundled agent in one request, then
    fetches the agent name from the session agent endpoint. The
    session is a side effect but harmless for tests that only need
    the agent registered on the server.

    :param client: HTTP client pointed at the live server, e.g.
        ``httpx.Client(base_url="http://localhost:58234")``.
    :param agent_dir: Filesystem path to the agent bundle root
        (the directory containing ``config.yaml``), e.g.
        ``Path("/tmp/agent_bundle")``.
    :returns: The agent's name as the server reports it
        (used as the ``model`` field in subsequent
        ``/v1/responses`` calls). On 409 (agent already
        registered), returns ``agent_dir.name`` as the
        identifier — matches the existing e2e helper's behavior.
    """
    import json as _json

    with tempfile.NamedTemporaryFile(suffix=".tar.gz", delete=False) as tmp:
        with tarfile.open(tmp.name, "w:gz") as tar:
            tar.add(str(agent_dir), arcname=".")
        tmp_path = tmp.name
    try:
        with open(tmp_path, "rb") as f:
            resp = client.post(
                "/v1/sessions",
                data={"metadata": _json.dumps({})},
                files={
                    "bundle": (
                        "agent.tar.gz",
                        f,
                        "application/gzip",
                    ),
                },
            )
        if resp.status_code == 409:
            # Agent already registered (idempotent re-upload of
            # the same bundle). Return the directory name as the
            # identifier — matches the existing e2e helper.
            return agent_dir.name
        resp.raise_for_status()
        session_id = resp.json()["session_id"]
        agent_resp = client.get(f"/v1/sessions/{session_id}/agent")
        agent_resp.raise_for_status()
        return agent_resp.json()["name"]
    finally:
        os.unlink(tmp_path)
