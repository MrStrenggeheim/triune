# Modified for Triune.

"""Tests for :mod:`triune.onboarding.sandboxes.bootstrap`."""

from __future__ import annotations

import os
import shlex
import subprocess
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, ClassVar

import click
import pytest

from triune.onboarding.sandboxes import bootstrap as bootstrap_mod
from triune.onboarding.sandboxes.base import (
    RemoteCommandResult,
    SandboxLauncher,
)
from triune.onboarding.sandboxes.bootstrap import (
    DEFAULT_SANDBOX_NAME,
    bootstrap_sandbox_host,
    build_wheels,
    connect_sandbox_host,
    ship_wheels,
)

# ── Fake launcher plumbing ──────────────────────────────────


@dataclass
class _PutCall:
    """
    One recorded ``put`` invocation.

    :param local_path: Local file shipped.
    :param remote_path: Sandbox destination path.
    """

    local_path: Path
    remote_path: str


class _FakeLauncher(SandboxLauncher):
    """
    Recording :class:`SandboxLauncher` for bootstrap-flow tests.

    Every primitive appends a compact entry to :attr:`log` (for
    ordering assertions) and records its arguments in a typed list.
    """

    provider: ClassVar[str] = "fake"

    def __init__(self, *, exec_foreground_returncode: int = 0) -> None:
        self._exec_foreground_returncode = exec_foreground_returncode
        self.log: list[str] = []
        self.run_commands: list[str] = []
        self.puts: list[_PutCall] = []
        self.foreground_commands: list[str] = []

    def prepare(self) -> None:
        """Record the preflight call."""
        self.log.append("prepare")

    def provision(self, name: str) -> str:
        """Record provisioning and return a fixed id."""
        self.log.append(f"provision:{name}")
        return "sb-new"

    def attach(self, sandbox_id: str) -> None:
        """Record the attach call."""
        self.log.append(f"attach:{sandbox_id}")

    def keep_alive(self, sandbox_id: str) -> None:
        """Record the keep-alive call."""
        self.log.append(f"keep_alive:{sandbox_id}")

    def run(self, sandbox_id: str, command: str, *, check: bool = True) -> RemoteCommandResult:
        """Record the remote command and report success."""
        self.log.append(f"run:{command}")
        self.run_commands.append(command)
        return RemoteCommandResult(returncode=0, stdout="", stderr="")

    def put(self, sandbox_id: str, local_path: Path, remote_path: str) -> None:
        """Record the file upload."""
        self.log.append(f"put:{remote_path}")
        self.puts.append(_PutCall(local_path=local_path, remote_path=remote_path))

    def exec_foreground(self, sandbox_id: str, command: str) -> int:
        """Record the foreground command and return the canned code."""
        self.log.append(f"foreground:{command}")
        self.foreground_commands.append(command)
        return self._exec_foreground_returncode

    def wheel_install_command(self, remote_tgz_path: str) -> str:
        """Marker command proving the launcher hook supplied the pip line."""
        return f"FAKE-INSTALL {remote_tgz_path}"


# ── build_wheels ────────────────────────────────────────────


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-d5623c5fcfa2ba"
)
def test_build_wheels_rebuilds_over_stale_tarball(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    """
    A pre-existing tarball must NOT short-circuit the build — the
    sandbox must always get the current checkout's code. (An earlier
    existence-based cache forced users to reason about a
    --rebuild-wheels flag, with silently shipping stale code as the
    failure mode.)
    """
    monkeypatch.setattr(bootstrap_mod.shutil, "which", lambda name: f"/fake/{name}")
    tgz = tmp_path / "wheels.tgz"
    tgz.write_bytes(b"stale-cache")

    def _fake_run(argv: list[str], **kwargs: Any) -> subprocess.CompletedProcess[str]:
        """Stand-in uv build that writes a fresh wheel into out-dir."""
        out_dir = Path(argv[argv.index("--out-dir") + 1])
        (out_dir / "pkg-1.0-py3-none-any.whl").write_bytes(b"fresh")
        return subprocess.CompletedProcess(args=argv, returncode=0)

    monkeypatch.setattr(bootstrap_mod.subprocess, "run", _fake_run)
    build_wheels(repo_root=tmp_path, tgz_path=tgz)
    # The stale bytes are gone — the tarball was rebuilt from fresh wheels.
    assert tgz.read_bytes() != b"stale-cache"


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-d2e21d865dad7c"
)
def test_build_wheels_invokes_uv_for_each_package(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    """
    Each entry in :data:`WHEEL_PACKAGE_PATHS` must trigger a separate
    ``uv build`` invocation in the correct working directory.
    """
    monkeypatch.setattr(bootstrap_mod.shutil, "which", lambda name: f"/fake/{name}")
    tgz = tmp_path / "wheels.tgz"

    @dataclass
    class _UvCall:
        """Captured cwd + argv from a fake uv build invocation."""

        argv: list[str] = field(default_factory=list)
        cwd: str = ""

    captured: list[_UvCall] = []

    def _fake_run(argv: list[str], **kwargs: Any) -> subprocess.CompletedProcess[str]:
        """Stand-in that captures cwd + writes a fake wheel into out-dir."""
        captured.append(_UvCall(argv=argv, cwd=str(kwargs.get("cwd"))))
        # uv writes wheels to the staging dir — fake one per call so
        # the tarball-packing step has something to pick up.
        out_dir = Path(argv[argv.index("--out-dir") + 1])
        (out_dir / f"pkg{len(captured)}-1.0-py3-none-any.whl").write_bytes(b"fake")
        return subprocess.CompletedProcess(args=argv, returncode=0)

    monkeypatch.setattr(bootstrap_mod.subprocess, "run", _fake_run)
    build_wheels(repo_root=tmp_path, tgz_path=tgz, pypi_proxy=None)
    # 3 cwds = 3 packages built (sdks/python-client, sdks/ui, .). If we see
    # 2, the root package build was dropped; if 1, only the first SDK ran.
    cwds_relative = [Path(c.cwd).relative_to(tmp_path).as_posix() for c in captured]
    assert cwds_relative == ["sdks/python-client", "sdks/ui", "."]
    # Tarball was actually produced (proves the pack step ran).
    assert tgz.exists()


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-1c89a6656fc5c5"
)
def test_build_wheels_raises_when_uv_missing(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    """Clear remediation when uv isn't installed."""
    monkeypatch.setattr(bootstrap_mod.shutil, "which", lambda name: None)
    with pytest.raises(click.ClickException) as exc:
        build_wheels(repo_root=tmp_path, tgz_path=tmp_path / "wheels.tgz")
    assert "astral.sh/uv/install.sh" in str(exc.value)


# ── ship_wheels ─────────────────────────────────────────────


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-6b9c4cec291c24"
)
def test_ship_wheels_puts_installs_and_persists_path(tmp_path: Path) -> None:
    """
    Ship must perform exactly three remote steps in order: upload the
    tarball, run the LAUNCHER-SUPPLIED install command (image-specific
    pip flags live behind the launcher hook), then persist
    ``~/.local/bin`` on the sandbox PATH.
    """
    wheels_tgz = tmp_path / "oa-wheels.tgz"
    wheels_tgz.write_bytes(b"")
    launcher = _FakeLauncher()

    ship_wheels(launcher, "sb-1", wheels_tgz=wheels_tgz)

    assert launcher.puts == [_PutCall(local_path=wheels_tgz, remote_path="/tmp/oa-wheels.tgz")]
    # The marker command proves ship used launcher.wheel_install_command
    # with the shipped tarball path — if a generic pip line appears
    # instead, the provider's image-specific flags were bypassed.
    assert launcher.run_commands[0] == "FAKE-INSTALL /tmp/oa-wheels.tgz"
    # PATH persistence makes `triune` resolvable for later
    # `bash -lc` foreground runs.
    assert ".local/bin" in launcher.run_commands[1]
    # Upload must precede install (can't install a tarball that isn't
    # there yet).
    assert launcher.log.index("put:/tmp/oa-wheels.tgz") < launcher.log.index(
        "run:FAKE-INSTALL /tmp/oa-wheels.tgz"
    )


# ── connect_sandbox_host ────────────────────────────────────


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-513ad8bfdd8ee6"
)
def test_connect_runs_bare_host_command() -> None:
    """Keep the mount path and pass it as one shell argument."""
    launcher = _FakeLauncher()
    server_url = "https://app.example.com/reverse-proxy/team$1"
    connect_sandbox_host(launcher, "sb-1", server_url=server_url)
    [command] = launcher.foreground_commands
    assert shlex.split(command) == ["triune", "host", "--server", server_url]
    assert shlex.quote(server_url) in command


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-4412c2810ccb98"
)
def test_connect_sets_host_name_before_connecting() -> None:
    """
    When ``host_name`` is set, connect must (a) edit the sandbox's
    ``~/.triune/config.yaml`` to use that name, and (b) THEN run
    ``triune host``. Order matters — the host reads config.yaml at
    startup.
    """
    launcher = _FakeLauncher()
    connect_sandbox_host(
        launcher,
        "sb-1",
        server_url="https://app.example.com",
        host_name="shivam-sandbox-1",
    )
    # The name edit is a python one-liner over config.yaml.
    name_command = launcher.run_commands[0]
    assert "python3" in name_command
    assert "shivam-sandbox-1" in name_command
    assert "config.yaml" in name_command
    # The edit lands before the host starts (which reads config.yaml).
    name_entry = next(entry for entry in launcher.log if entry.startswith("run:python3"))
    foreground_entry = next(entry for entry in launcher.log if entry.startswith("foreground:"))
    assert launcher.log.index(name_entry) < launcher.log.index(foreground_entry)


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-4ecc50b8fa36d1"
)
def test_connect_raises_on_nonzero_exit() -> None:
    """Foreground host failure must surface with the sandbox id."""
    launcher = _FakeLauncher(exec_foreground_returncode=1)
    with pytest.raises(click.ClickException) as exc:
        connect_sandbox_host(
            launcher,
            "sb-1",
            server_url="https://app.example.com",
        )
    # Error must include the sandbox id so multi-sandbox debugging is
    # feasible.
    assert "sb-1" in str(exc.value)


# ── bootstrap_sandbox_host orchestration ────────────────────


def _bootstrap_kwargs(tmp_path: Path) -> dict[str, Any]:
    """Shared orchestrator arguments."""
    return {
        "sandbox_name": DEFAULT_SANDBOX_NAME,
        "server_url": "https://app.example.com",
        "repo_root": tmp_path,
    }


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-2f9814a74eefdb"
)
def test_bootstrap_runs_steps_in_order_and_returns_provisioned_id(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    """
    The orchestrator must invoke its steps in the documented order.
    The wheel and ship steps are replaced with recorders (their
    bodies are covered by their own tests); the launcher records its
    own primitives.
    """
    launcher = _FakeLauncher()

    def _record_build(repo_root: Path, **kwargs: Any) -> None:
        """Record the build step with its proxy source."""
        launcher.log.append(f"build:{kwargs['pypi_proxy']}")

    def _record_ship(launcher_arg: Any, sid: str, **kwargs: Any) -> None:
        """Record the ship step."""
        launcher.log.append(f"ship:{sid}")

    monkeypatch.setattr(bootstrap_mod, "build_wheels", _record_build)
    monkeypatch.setattr(bootstrap_mod, "ship_wheels", _record_ship)

    sid = bootstrap_sandbox_host(launcher, sandbox_id=None, **_bootstrap_kwargs(tmp_path))

    # Provisioned sandbox id is threaded through to downstream steps.
    assert sid == "sb-new"
    assert launcher.log == [
        "prepare",
        f"provision:{DEFAULT_SANDBOX_NAME}",
        "keep_alive:sb-new",
        "build:None",
        "ship:sb-new",
    ], f"Step order is contract. Got: {launcher.log}"


def test_bootstrap_rejects_workspace_selector_before_provisioning(tmp_path: Path) -> None:
    launcher = _FakeLauncher()
    kwargs = _bootstrap_kwargs(tmp_path)
    kwargs["server_url"] = "https://app.example.com/team?o=123"
    with pytest.raises(ValueError):
        bootstrap_sandbox_host(launcher, sandbox_id=None, **kwargs)
    assert launcher.log == []


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-82bb53325571bb"
)
def test_bootstrap_works_without_port_forwarding(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    launcher = _FakeLauncher()
    assert not launcher.capabilities.local_port_forward
    monkeypatch.setattr(bootstrap_mod, "build_wheels", lambda repo_root, **kwargs: None)
    monkeypatch.setattr(bootstrap_mod, "ship_wheels", lambda launcher_arg, sid, **kwargs: None)

    sid = bootstrap_sandbox_host(
        launcher,
        sandbox_id=None,
        **_bootstrap_kwargs(tmp_path),
    )
    assert sid == "sb-new"
    # The provider-side steps all ran despite the missing capability.
    assert "prepare" in launcher.log
    assert "keep_alive:sb-new" in launcher.log


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-c21987906b9a4b"
)
def test_bootstrap_attaches_to_existing_sandbox(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    """
    Re-ship flow: when sandbox_id is set, provision is skipped and
    attach refreshes the provider's handle on the existing sandbox.
    """
    launcher = _FakeLauncher()
    monkeypatch.setattr(bootstrap_mod, "build_wheels", lambda repo_root, **kwargs: None)
    monkeypatch.setattr(bootstrap_mod, "ship_wheels", lambda launcher_arg, sid, **kwargs: None)

    sid = bootstrap_sandbox_host(
        launcher,
        sandbox_id="existing-sb",
        **_bootstrap_kwargs(tmp_path),
    )
    assert sid == "existing-sb"
    # Critical invariant: the attach flow must never provision — that
    # would create a fresh sandbox on every re-ship of an existing one.
    assert not any(entry.startswith("provision") for entry in launcher.log), launcher.log
    assert "attach:existing-sb" in launcher.log
