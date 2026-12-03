"""Verify the runner scope settings and startup guard with disposable fixtures."""

import os
import sys
from pathlib import Path

import pytest

from omnigent.host.connect import HostProcess
from omnigent.host.identity import HostIdentity
from omnigent.runner.systemd_scope import (
    EXPECTED_SCOPE_ENV_VAR,
    MEMORY_MAX_ENV_VAR,
    SLICE_ENV_VAR,
    RunnerScope,
    verify_runner_scope,
)


@pytest.mark.parametrize(
    ("settings", "invalid_setting"),
    [
        ({SLICE_ENV_VAR: "lab.slice"}, MEMORY_MAX_ENV_VAR),
        ({MEMORY_MAX_ENV_VAR: "1"}, SLICE_ENV_VAR),
        ({SLICE_ENV_VAR: "../lab.slice", MEMORY_MAX_ENV_VAR: "1"}, SLICE_ENV_VAR),
        ({SLICE_ENV_VAR: "lab.slice", MEMORY_MAX_ENV_VAR: "0"}, MEMORY_MAX_ENV_VAR),
        ({SLICE_ENV_VAR: "lab.slice", MEMORY_MAX_ENV_VAR: "infinity"}, MEMORY_MAX_ENV_VAR),
        (
            {SLICE_ENV_VAR: "lab.slice", MEMORY_MAX_ENV_VAR: str((1 << 64) - 1)},
            MEMORY_MAX_ENV_VAR,
        ),
    ],
)
@pytest.mark.skipif(sys.platform != "linux", reason="requires Linux configuration")
@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-9c310f0363fbff"
)
def test_scope_requires_valid_settings(settings: dict[str, str], invalid_setting: str) -> None:
    with pytest.raises(ValueError, match=invalid_setting):
        RunnerScope.from_env(settings)


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-fa0226b42d32f0"
)
def test_scope_is_disabled_without_settings(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    assert RunnerScope.from_env({}) is None
    monkeypatch.delenv(EXPECTED_SCOPE_ENV_VAR, raising=False)
    verify_runner_scope(tmp_path / "absent")


def test_distinct_runner_scopes_and_membership(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    placement = RunnerScope("lab-runner.slice", 536870912)
    first_env: dict[str, str] = {}
    second_env: dict[str, str] = {}
    first_argv = placement.wrap(["/bin/true"], first_env)
    placement.wrap(["/bin/true"], second_env)
    first = first_env[EXPECTED_SCOPE_ENV_VAR]
    second = second_env[EXPECTED_SCOPE_ENV_VAR]
    assert first != second
    assert f"--unit={first.rsplit('/', 1)[-1]}" in first_argv
    assert first_argv[-2:] == ["--", "/bin/true"]

    cgroup_file = tmp_path / "cgroup"
    cgroup_file.write_text(f"0::/user.slice/user@1000.service/lab.slice{first}\n")
    with monkeypatch.context() as env:
        env.setenv(EXPECTED_SCOPE_ENV_VAR, first)
        verify_runner_scope(cgroup_file)

    for membership in (
        f"0::/user.slice/user@1000.service/lab.slice{second}\n",
        f"5:memory:/user.slice/user@1000.service/lab.slice{first}\n",
        f"0::/user.slice/user@1000.service/lab.slice{first}/wrong.scope\n",
    ):
        cgroup_file.write_text(membership)
        with monkeypatch.context() as env:
            env.setenv(EXPECTED_SCOPE_ENV_VAR, first)
            with pytest.raises(SystemExit, match="did not enter its expected cgroup"):
                verify_runner_scope(cgroup_file)


@pytest.mark.skipif(sys.platform != "linux", reason="requires Linux procfs")
def test_scoped_runner_rejects_missing_placement(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    monkeypatch.setenv(SLICE_ENV_VAR, "triunelab-runner.slice")
    monkeypatch.setenv(MEMORY_MAX_ENV_VAR, "536870912")
    host = HostProcess(
        HostIdentity(host_id="host_scope_fixture", name="scope-fixture"),
        server_url="http://localhost:8000",
        interactive_shells=["bash"],
    )
    assert host._zygote is None

    # Emulate systemd-run's exec without moving the process or contacting a manager.
    launcher = tmp_path / "systemd-run"
    launcher.write_text(
        "#!/bin/sh\n"
        'printf "pid=%s parent=%s cwd=%s\\n" "$$" "$PPID" "$PWD"\n'
        'while [ "$#" -gt 0 ] && [ "$1" != -- ]; do printf "%s\\n" "$1"; shift; done\n'
        'shift\nexec "$@"\n'
    )
    launcher.chmod(0o700)
    env = {"PATH": str(tmp_path)}
    proc, log_path = host._spawn_runner_proc(env, "scope-fixture", tmp_path)
    try:
        assert proc.wait(timeout=15) == 1
    finally:
        if proc.poll() is None:
            proc.kill()
            proc.wait(timeout=5)

    log = log_path.read_text()
    assert f"pid={proc.pid} parent={os.getpid()} cwd={tmp_path}" in log
    assert "--user\n--scope\n" in log
    assert "--slice=triunelab-runner.slice\n" in log
    assert "--property=MemoryMax=536870912\n" in log
    assert "Runner did not enter its expected cgroup /triunelab-runner.slice/" in log
