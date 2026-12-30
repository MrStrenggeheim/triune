# Modified for Triune.
"""A native terminal should honor an exact model pin from the host's catalog.

Probe each CLI under the isolated runner home, then pin one served ID before binding.
A terminal on the provider default would hide a rejected pin, so check both
the terminal and the runner's fallback warning.
"""

from __future__ import annotations

import contextlib
import json
import os
import secrets
import shutil
import signal
import subprocess
import sys
import time
from collections.abc import Iterator
from dataclasses import dataclass
from pathlib import Path

import httpx
import pytest
from playwright.sync_api import Page, expect

from tests._helpers.live_server import find_free_port
from tests._helpers.native_session import create_native_session

_REPO_ROOT = Path(__file__).resolve().parents[3]

# Boot budget for the spawned server + runner pair.
_HEALTH_TIMEOUT_S = 90.0
# The launch-catalog probe boots the real CLI (codex app-server / claude -p);
# cold first runs on a loaded CI box need room.
_PROBE_TIMEOUT_S = 300.0
# Launch outcome budget: terminal auto-create includes its own catalog read
# (warmed by the probe above) plus the tmux/CLI boot on the fixed path.
_OUTCOME_TIMEOUT_S = 240.0

# The launch gate's silent-fallback warnings (runner/native/orchestration.py):
# a pin the gate cannot place on the catalog launches on the provider default
# and logs one of these instead of honoring the pick.
_FALLBACK_MARKERS = {
    "claude": "claude-native: model pick",
    "codex": "codex-native: model pick",
}

_ERROR_PILL = '[data-testid="error-pill"]'

# Proxy-blind client: CI forces an egress proxy via HTTP(S)_PROXY env vars
# that must not intercept loopback requests to the spawned server.
_client = httpx.Client(trust_env=False)


#: Ambient provider/credential variables that would otherwise leak into the
#: rig's provider resolution and catalog probe, making the journey depend on
#: the developer's or CI box's own configuration rather than the isolated
#: HOME / TRIUNE_CONFIG_HOME the rig sets up.
_AMBIENT_PROVIDER_ENV_PREFIXES = (
    "OPENAI_",
    "ANTHROPIC_",
    "TRIUNE_OPENAI_",
    "TRIUNE_ANTHROPIC_",
    "CLAUDE_",
    "CODEX_",
)


def _no_proxy_env() -> dict[str, str]:
    """Ambient env with loopback proxy-exempt and provider config stripped."""
    env = os.environ.copy()
    for var in list(env):
        if var.startswith(_AMBIENT_PROVIDER_ENV_PREFIXES):
            env.pop(var)
    for var in ("NO_PROXY", "no_proxy"):
        existing = env.get(var, "")
        env[var] = ",".join(filter(None, [existing, "127.0.0.1,localhost"]))
    return env


@dataclass
class _NativeRig:
    """A dedicated server + runner pair with an isolated home/config."""

    base_url: str
    runner_id: str
    env: dict[str, str]
    work: Path
    server_log: Path
    runner_log: Path


@pytest.fixture
def native_launch_rig(
    built_spa: None,
    tmp_path_factory: pytest.TempPathFactory,
    request: pytest.FixtureRequest,
) -> Iterator[_NativeRig]:
    """Spawn an isolated server + runner for the pinned-model launch journey.

    Isolated ``HOME`` / ``TRIUNE_CONFIG_HOME`` keep ambient provider
    config, CLI logins, and the developer's shared model-catalog store out
    of the rig, so the launch gate under test reads exactly the catalog the
    rig's own probe writes.

    :returns: The rig handle (base URL, runner id, subprocess env).
    """
    if request.config.getoption("--ui-base-url"):
        pytest.skip("pinned-model launch e2e requires an isolated spawned server")

    work = tmp_path_factory.mktemp("native_pin_launch")
    config_home = work / "config-home"
    home_dir = work / "home"
    state_dir = work / "codex-native-state"
    artifacts = work / "artifacts"
    for path in (config_home, home_dir, state_dir, artifacts):
        path.mkdir(parents=True, exist_ok=True)

    port = find_free_port()
    base_url = f"http://127.0.0.1:{port}"
    binding_token = secrets.token_urlsafe(32)

    from triune.runner.identity import token_bound_runner_id

    runner_id = token_bound_runner_id(binding_token)

    # sdks/ paths cover source-tree runs where the client/ui SDK packages are
    # importable from the repo rather than installed; harmless otherwise.
    pythonpath = os.pathsep.join(
        [
            str(_REPO_ROOT),
            str(_REPO_ROOT / "sdks" / "python-client"),
            str(_REPO_ROOT / "sdks" / "ui"),
            os.environ.get("PYTHONPATH", ""),
        ]
    )
    shared_env = {
        **_no_proxy_env(),
        "PYTHONPATH": pythonpath,
        "TRIUNE_CONFIG_HOME": str(config_home),
        "TRIUNE_CODEX_NATIVE_STATE_DIR": str(state_dir),
        "HOME": str(home_dir),
    }
    server_env = {**shared_env, "TRIUNE_RUNNER_TUNNEL_TOKEN": binding_token}
    runner_env = {
        **shared_env,
        "TRIUNE_RUNNER_ID": runner_id,
        "TRIUNE_RUNNER_TUNNEL_BINDING_TOKEN": binding_token,
        "TRIUNE_RUNNER_PARENT_PID": str(os.getpid()),
        "RUNNER_SERVER_URL": base_url,
    }

    server_log = work / "server.log"
    runner_log = work / "runner.log"
    server_handle = server_log.open("w")
    runner_handle = runner_log.open("w")
    server_proc: subprocess.Popen[bytes] | None = None
    runner_proc: subprocess.Popen[bytes] | None = None
    try:
        server_proc = subprocess.Popen(
            [
                sys.executable,
                "-m",
                "triune.cli",
                "server",
                "--host",
                "127.0.0.1",
                "--port",
                str(port),
                "--database-uri",
                f"sqlite:///{work}/test.db",
                "--artifact-location",
                str(artifacts),
            ],
            env=server_env,
            stdout=server_handle,
            stderr=subprocess.STDOUT,
            cwd=str(_REPO_ROOT),
        )
        runner_proc = subprocess.Popen(
            [sys.executable, "-m", "triune.runner._entry"],
            env=runner_env,
            stdout=runner_handle,
            stderr=subprocess.STDOUT,
            cwd=str(_REPO_ROOT),
        )

        deadline = time.monotonic() + _HEALTH_TIMEOUT_S
        online = False
        while time.monotonic() < deadline:
            if server_proc.poll() is not None or runner_proc.poll() is not None:
                break
            try:
                if _client.get(f"{base_url}/health", timeout=2).status_code == 200:
                    status = _client.get(f"{base_url}/v1/runners/{runner_id}/status", timeout=2)
                    if status.status_code == 200 and status.json().get("online"):
                        online = True
                        break
            except httpx.HTTPError:
                # The rig is still booting; retry until the deadline.
                time.sleep(0.5)
                continue
            time.sleep(0.5)
        if not online:
            raise RuntimeError(
                "pinned-model launch rig did not come online within "
                f"{_HEALTH_TIMEOUT_S:.0f}s.\nServer log:\n{server_log.read_text()[-3000:]}\n"
                f"Runner log:\n{runner_log.read_text()[-3000:]}"
            )

        yield _NativeRig(
            base_url=base_url,
            runner_id=runner_id,
            env=shared_env,
            work=work,
            server_log=server_log,
            runner_log=runner_log,
        )
    finally:
        for proc in (runner_proc, server_proc):
            if proc is not None and proc.poll() is None:
                proc.send_signal(signal.SIGTERM)
        for proc in (runner_proc, server_proc):
            if proc is not None:
                try:
                    proc.wait(timeout=10)
                except subprocess.TimeoutExpired:
                    proc.kill()
                    proc.wait(timeout=5)
        server_handle.close()
        runner_handle.close()


def _probe_launch_catalog(harness: str, rig: _NativeRig) -> list[dict[str, object]]:
    """Probe the rig host's launchable catalog through the production path.

    Runs :func:`codex_launch_catalog` / :func:`claude_launch_catalog` in a
    subprocess carrying the rig's isolated env, so the probe writes the same
    shared catalog-store file the terminal launch will read (one probe, one
    catalog — no fingerprint drift).

    :param harness: ``"codex"`` or ``"claude"``.
    :param rig: The spawned rig (supplies HOME/config env).
    :returns: The catalog rows, e.g. ``[{"id": "gpt-5.5", "model": "gpt-5.5"}]``.
    """
    out_path = rig.work / f"{harness}-catalog.json"
    if harness == "codex":
        script = (
            "import asyncio, json, sys\n"
            "from triune.harnesses.codex_native.app_server import codex_launch_catalog\n"
            "rows = asyncio.run(codex_launch_catalog())\n"
            "open(sys.argv[1], 'w').write(json.dumps(rows or []))\n"
        )
    else:
        script = (
            "import asyncio, json, sys\n"
            "from triune.harnesses.claude_native.main import (\n"
            "    claude_launch_catalog,\n"
            "    resolve_native_claude_config,\n"
            ")\n"
            "cfg = resolve_native_claude_config(spec=None)\n"
            "rows = asyncio.run(claude_launch_catalog(cfg))\n"
            "open(sys.argv[1], 'w').write(json.dumps(rows or []))\n"
        )
    subprocess.run(
        [sys.executable, "-c", script, str(out_path)],
        env=rig.env,
        cwd=str(_REPO_ROOT),
        check=True,
        timeout=_PROBE_TIMEOUT_S,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )
    rows = json.loads(out_path.read_text())
    if not rows:
        pytest.skip(f"{harness} launch-catalog probe returned no rows on this host")
    return rows


def _served_model(harness: str, rows: list[dict[str, object]]) -> str:
    """Choose a concrete wire ID, preferring the picker ID for Codex."""
    if harness == "codex":
        for row in rows:
            row_id = str(row.get("id") or row.get("model") or "")
            if row_id.startswith("gpt-"):
                return row_id
        pytest.skip("codex launch catalog lists no gpt-* model")
    for row in rows:
        model = str(row.get("model") or "")
        if model.startswith("claude-"):
            return model
    pytest.skip("claude launch catalog lists no claude-* model")


def _create_unbound_native_session(base_url: str, harness: str) -> str:
    """Register the native wrapper agent and create its session, unbound.

    Mirrors the conftest ``_create_native_codex_session`` /
    ``_create_native_claude_session`` factories (the exact terminal-first
    spec + wrapper labels the ``triune codex`` / ``triune claude`` CLIs
    ship) but does NOT bind the runner: the journey under test pins the
    session's model before the bind-triggered terminal auto-create runs,
    matching a session created against a spec/orchestrator pin.

    :param base_url: Spawned server base URL.
    :param harness: ``"codex"`` or ``"claude"``.
    :returns: The new session/conversation id.
    """
    created = create_native_session(
        _client,
        base_url,
        harness=harness,
        metadata={"workspace": str(_REPO_ROOT)},
    )
    return str(created["session_id"])


def _session_terminal_exists(base_url: str, session_id: str) -> bool:
    """Whether a terminal resource has registered for *session_id*."""
    resources = _client.get(f"{base_url}/v1/sessions/{session_id}/resources", timeout=5.0)
    if resources.status_code != 200:
        return False
    payload = resources.json()
    rows = payload.get("data") if isinstance(payload, dict) else payload
    if not isinstance(rows, list):
        return False
    return any(isinstance(row, dict) and row.get("type") == "terminal" for row in rows)


def _session_launch_error(base_url: str, session_id: str) -> str | None:
    """The session's persisted launch-failure detail, if any.

    A launch abort publishes ``session.status: failed`` whose error the
    server persists as reload-visible labels projected into the snapshot's
    ``last_task_error`` — the durable, user-facing failure record.

    :returns: The failure message when the launch recorded one, else ``None``.
    """
    snapshot = _client.get(f"{base_url}/v1/sessions/{session_id}", timeout=5.0)
    if snapshot.status_code != 200:
        return None
    error = snapshot.json().get("last_task_error")
    if isinstance(error, dict):
        message = str(error.get("message") or "")
        if message:
            return message
    return None


@pytest.mark.timeout(900)
@pytest.mark.parametrize("harness", ["codex", "claude"])
def test_catalog_pin_survives_native_launch(
    page: Page,
    native_launch_rig: _NativeRig,
    harness: str,
) -> None:
    """A model chosen from the launch catalog survives terminal creation."""
    if shutil.which(harness) is None:
        pytest.skip(f"{harness} CLI is required for the native pinned-model launch e2e")

    rig = native_launch_rig

    # The host's own launchable catalog, probed through the production
    # store path (also warms the store the launch gate will read).
    rows = _probe_launch_catalog(harness, rig)
    pin = _served_model(harness, rows)
    catalog_ids = [(row.get("id"), row.get("model")) for row in rows]

    session_id = _create_unbound_native_session(rig.base_url, harness)
    patch = _client.patch(
        f"{rig.base_url}/v1/sessions/{session_id}",
        json={"model_override": pin},
        timeout=10.0,
    )
    patch.raise_for_status()

    try:
        # Step 3: open the session in the web app, then let the runner bind
        # — the bind triggers the native terminal auto-create, i.e. the
        # launch whose gate is under test.
        page.goto(f"{rig.base_url}/c/{session_id}")
        bind = _client.patch(
            f"{rig.base_url}/v1/sessions/{session_id}",
            json={"runner_id": rig.runner_id},
            timeout=10.0,
        )
        bind.raise_for_status()

        # Outcome: the terminal registers (launch proceeded), or the launch
        # failure lands in the session's durable failure record.
        gate_error: str | None = None
        launched = False
        deadline = time.monotonic() + _OUTCOME_TIMEOUT_S
        while time.monotonic() < deadline:
            gate_error = _session_launch_error(rig.base_url, session_id)
            if gate_error is not None:
                break
            if _session_terminal_exists(rig.base_url, session_id):
                launched = True
                break
            time.sleep(2.0)

        if gate_error is not None:
            # Let the SPA render the failure the user sees (the error pill
            # driven by the ``session.status: failed`` edge) so a recorded
            # run ends on the observable outcome; never mask the primary
            # assertion if the pill lags.
            with contextlib.suppress(AssertionError):
                expect(page.locator(_ERROR_PILL).first).to_be_visible(timeout=30_000)
            pytest.fail(
                f"native {harness} terminal launch failed for a pin that denotes a "
                f"served model: pin={pin!r}, rows={catalog_ids}. Launch error: {gate_error}"
            )

        assert launched, (
            f"native {harness} terminal neither launched nor hit the model gate "
            f"within {_OUTCOME_TIMEOUT_S:.0f}s (pin={pin!r}, catalog={catalog_ids}).\n"
            f"Runner log tail:\n{rig.runner_log.read_text()[-3000:]}"
        )

        # A fallback is logged before the terminal registers.
        runner_log = rig.runner_log.read_text()
        assert _FALLBACK_MARKERS[harness] not in runner_log, (
            f"native {harness} terminal launched, but on the provider default: "
            f"the gate could not place the pin {pin!r} on the catalog.\n"
            f"Runner log tail:\n{runner_log[-3000:]}"
        )
        snapshot = _client.get(f"{rig.base_url}/v1/sessions/{session_id}", timeout=10.0)
        snapshot.raise_for_status()
        assert snapshot.json()["model_override"] == pin
    finally:
        with contextlib.suppress(httpx.HTTPError):
            _client.delete(f"{rig.base_url}/v1/sessions/{session_id}", timeout=10.0)
