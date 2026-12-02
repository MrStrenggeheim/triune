# Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
"""Compare direct-runner shell inheritance with an explicit command scope."""

from __future__ import annotations

import os
import shlex
import signal
import subprocess
import sys
import time
from pathlib import Path
from unittest.mock import patch

COMMAND_UNIT = "triune-lab-command.scope"
SLICE = "triunelab-runner.slice"
FIXTURE_DONE = "RUNNER_COMMAND_FOLLOWUP verified"
MIB = 1024**2


def cgroup(pid: str | int = "self") -> str:
    return Path(f"/proc/{pid}/cgroup").read_text().strip().removeprefix("0::")


def cgroup_dir(group: str) -> Path:
    return Path("/sys/fs/cgroup") / group.lstrip("/")


def memory_limit(group: str) -> int:
    return int((cgroup_dir(group) / "memory.max").read_text())


def check_command_leaf(expected_group: str, limit: int, aggregate_limit: int) -> None:
    group = cgroup()
    assert group == expected_group, (group, expected_group)
    assert memory_limit(group) == limit
    assert (cgroup_dir(group) / "memory.swap.max").read_text().strip() == "0"
    assert memory_limit(group.rsplit("/", 1)[0]) == aggregate_limit
    print(f"RUNNER_AGGREGATE_COMMAND pid={os.getpid()} memory.max={limit} {group}")


def run_leaf(expected_cgroup: str) -> None:
    """Keep the memory event observable after the larger child is killed."""
    group = cgroup()
    assert group == expected_cgroup, (group, expected_cgroup)
    directory = cgroup_dir(group)
    assert (directory / "memory.max").read_text().strip() == str(64 * MIB)
    assert (directory / "memory.swap.max").read_text().strip() == "0"
    before = dict(
        line.split() for line in (directory / "memory.events.local").read_text().splitlines()
    )
    child = subprocess.run(
        [sys.executable, "-B", "-P", __file__, "allocate"], check=False, timeout=30
    )
    after = dict(
        line.split() for line in (directory / "memory.events.local").read_text().splitlines()
    )
    assert child.returncode == -signal.SIGKILL, child.returncode
    assert int(after["oom_kill"]) == int(before["oom_kill"]) + 1, (before, after)
    print(f"RUNNER_COMMAND_OOM {group} memory.max={64 * MIB} oom_kill={after['oom_kill']}")
    raise SystemExit(128 + signal.SIGKILL)


async def exercise_command_path() -> None:
    from omnigent.inner.datamodel import OSEnvSandboxSpec, OSEnvSpec
    from omnigent.inner.os_env import create_os_environment
    from omnigent.tools.builtins.os_env import SysOsShellTool

    runner_group = cgroup()
    slice_group = runner_group.rsplit("/", 1)[0]
    slice_name = Path(slice_group).name
    aggregate_max = os.environ.get("TRIUNE_LAB_AGGREGATE_MAX")
    command_max = int(os.environ.get("TRIUNE_LAB_COMMAND_MAX", str(64 * MIB)))
    command_unit = (
        f"{slice_name.removesuffix('.slice')}-command.scope" if aggregate_max else COMMAND_UNIT
    )
    assert runner_group.endswith(".scope"), runner_group
    if aggregate_max is None:
        assert slice_name == SLICE, runner_group
        subprocess.run(
            ["systemctl", "--user", "set-property", "--runtime", SLICE, "MemoryMax=384M"],
            check=True,
            timeout=15,
        )
    assert memory_limit(slice_group) == int(aggregate_max or 384 * MIB)

    environment = create_os_environment(OSEnvSpec(sandbox=OSEnvSandboxSpec(type="none")))
    assert environment is not None
    tool = SysOsShellTool(environment)
    membership_command = "printf '%s\\n' \"$PPID\"; exec /usr/bin/cat /proc/self/cgroup"
    try:
        baseline = await tool._invoke_async({"command": membership_command, "timeout": 30})
        assert baseline["exit_code"] == 0, baseline
        helper_pid, command_group = baseline["stdout"].splitlines()
        assert command_group == f"0::{runner_group}", baseline
        assert cgroup(helper_pid) == runner_group
        print(f"RUNNER_COMMAND_INHERITED runner={os.getpid()} helper={helper_pid} {runner_group}")

        expected_command_group = f"{slice_group}/{command_unit}"
        leaf_args = (
            ["check-leaf", expected_command_group, str(command_max), aggregate_max]
            if aggregate_max
            else ["leaf", expected_command_group]
        )
        command = shlex.join(
            [
                "/usr/bin/systemd-run",
                "--user",
                "--scope",
                "--quiet",
                "--collect",
                "--no-ask-password",
                "--expand-environment=no",
                f"--slice={slice_name}",
                f"--unit={command_unit}",
                "--property=OOMPolicy=continue",
                f"--property=MemoryMax={command_max}",
                "--property=MemorySwapMax=0",
                "--",
                sys.executable,
                "-B",
                "-P",
                __file__,
                *leaf_args,
            ]
        )
        result = await tool._invoke_async({"command": command, "timeout": 60})
        assert result["exit_code"] == (0 if aggregate_max else 137), result
        assert expected_command_group in result["stdout"], result
        print(result["stdout"].strip())
        print(f"RUNNER_COMMAND_RETURN exit_code={result['exit_code']}")

        followup = await tool._invoke_async({"command": membership_command, "timeout": 30})
        assert followup["exit_code"] == 0 and followup["stdout"] == baseline["stdout"], followup
        assert cgroup() == runner_group and cgroup(helper_pid) == runner_group
        print(f"{FIXTURE_DONE} runner={os.getpid()} helper={helper_pid}", flush=True)
    finally:
        environment.close()


def install_command_fixture() -> None:
    from omnigent.runner.transports.ws_tunnel import serve

    serve_tunnel = serve.serve_tunnel

    async def probe_then_serve(*args, **kwargs):
        # The real entrypoint has created its app, signal handlers and parent watchdog.
        await exercise_command_path()
        await serve_tunnel(*args, **kwargs)

    serve.serve_tunnel = probe_then_serve


def start_runner(label: str, fixture_env: dict[str, str]) -> tuple[subprocess.Popen[bytes], Path]:
    from omnigent.host.connect import HostProcess, _build_runner_env
    from omnigent.host.identity import HostIdentity

    url = "http://127.0.0.1:9"
    with patch.dict(os.environ, fixture_env):
        host = HostProcess(
            HostIdentity(host_id=f"guest-command-{label}", name="Runner command lab"),
            url,
            interactive_shells=["bash"],
        )
    assert host._zygote is None
    env = _build_runner_env(
        os.environ,
        server_url=url,
        runner_id=f"runner-lab-{label}",
        binding_token="disposable-lab-binding-token",
        initial_auth_token="disposable-lab-bearer",
        workspace=os.getcwd(),
        parent_pid=os.getpid(),
        host_owns_global_cleanup=True,
    )
    env.update(fixture_env)
    env["TRIUNE_LAB_NESTED_COMMAND"] = "1"
    proc, log = host._spawn_runner_proc(env, label, Path.cwd())
    assert isinstance(proc, subprocess.Popen)
    print(f"RUNNER_COMMAND_LAUNCHED runner={proc.pid} parent={os.getpid()}", flush=True)
    return proc, log


def wait_for_command(proc: subprocess.Popen[bytes], log: Path) -> None:
    deadline = time.monotonic() + 220
    while FIXTURE_DONE not in log.read_text(errors="replace"):
        assert proc.poll() is None, f"Runner exited with status {proc.returncode}"
        if time.monotonic() >= deadline:
            raise TimeoutError("Timed out waiting for the runner command fixture.")
        time.sleep(0.25)
    assert proc.poll() is None
    for line in log.read_text().splitlines():
        if line.startswith(("RUNNER_COMMAND_", "RUNNER_AGGREGATE_")):
            print(line, flush=True)


def check_runner() -> None:
    from omnigent.host.connect import HostProcess

    proc, log = start_runner("nested-command", {})
    try:
        wait_for_command(proc, log)
    finally:
        HostProcess._stop_runner_proc(proc)


def systemctl(*arguments: str) -> None:
    subprocess.run(["systemctl", "--user", *arguments], check=True, timeout=30)


def check_aggregates() -> None:
    from omnigent.host.connect import HostProcess

    fixtures = (("primary", 304 * MIB, 64 * MIB), ("sibling", 320 * MIB, 48 * MIB))
    unit_dir = Path(os.environ["XDG_RUNTIME_DIR"]) / "systemd" / "user"
    unit_dir.mkdir(parents=True, exist_ok=True)
    unit_files: list[Path] = []
    runners: list[subprocess.Popen[bytes]] = []
    runner_groups: list[str] = []
    runner_limit = 256 * MIB
    try:
        for label, aggregate_limit, _ in fixtures:
            unit_file = unit_dir / f"triunelab-{label}.slice"
            with unit_file.open("x") as handle:
                unit_files.append(unit_file)
                handle.write(f"[Slice]\nMemoryMax={aggregate_limit}\n")
        systemctl("daemon-reload")
        systemctl("start", *(unit_file.name for unit_file in unit_files))

        for (label, aggregate_limit, command_limit), unit_file in zip(
            fixtures, unit_files, strict=True
        ):
            proc, log = start_runner(
                label,
                {
                    "TRIUNE_RUNNER_SCOPE_SLICE": unit_file.name,
                    "TRIUNE_RUNNER_SCOPE_MEMORY_MAX_BYTES": str(runner_limit),
                    "TRIUNE_LAB_AGGREGATE_MAX": str(aggregate_limit),
                    "TRIUNE_LAB_COMMAND_MAX": str(command_limit),
                },
            )
            runners.append(proc)
            wait_for_command(proc, log)
            group = cgroup(proc.pid)
            runner_groups.append(group)
            parent = group.rsplit("/", 1)[0]
            assert parent.endswith(f"/{unit_file.name}"), group
            assert memory_limit(group) == runner_limit
            assert memory_limit(parent) == aggregate_limit
            assert not (cgroup_dir(parent) / "cgroup.procs").read_text().strip()
            print(
                f"RUNNER_AGGREGATE_OWNER {label} runner={proc.pid} memory.max={runner_limit} "
                f"aggregate.memory.max={aggregate_limit} {group}",
                flush=True,
            )

        primary, sibling = (Path(group).parent for group in runner_groups)
        assert primary != sibling and primary.parent == sibling.parent
        assert all(
            proc.poll() is None and cgroup(proc.pid) == group
            for proc, group in zip(runners, runner_groups, strict=True)
        )
        print(f"RUNNER_AGGREGATE_SIBLINGS verified {primary} {sibling}", flush=True)
    finally:
        for proc in reversed(runners):
            HostProcess._stop_runner_proc(proc)
        if unit_files:
            try:
                systemctl("stop", *(unit_file.name for unit_file in unit_files))
            finally:
                for unit_file in unit_files:
                    unit_file.unlink()
                systemctl("daemon-reload")
    assert all(not cgroup_dir(group).parent.exists() for group in runner_groups)
    print("RUNNER_AGGREGATE_CLEANUP verified", flush=True)


if __name__ == "__main__":
    if sys.argv[1:2] == ["leaf"]:
        run_leaf(sys.argv[2])
    elif sys.argv[1:2] == ["check-leaf"]:
        check_command_leaf(sys.argv[2], int(sys.argv[3]), int(sys.argv[4]))
    elif sys.argv[1:] == ["aggregate"]:
        check_aggregates()
    elif sys.argv[1:] == ["allocate"]:
        Path("/proc/self/oom_score_adj").write_text("1000")
        blocks = []
        for _ in range(24):
            block = bytearray(4 * MIB)
            for offset in range(0, len(block), os.sysconf("SC_PAGE_SIZE")):
                block[offset] = 1
            blocks.append(block)
    else:
        check_runner()
