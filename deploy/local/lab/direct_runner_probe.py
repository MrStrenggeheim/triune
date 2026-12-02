# Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
"""Exercise the actual direct runner entrypoint in the guest user manager."""

from __future__ import annotations

import json
import os
import select
import subprocess
import sys
import time
from pathlib import Path
from typing import IO

RUNNER_STARTUP_SECONDS = 150


def cgroup(pid: int) -> str:
    return Path(f"/proc/{pid}/cgroup").read_text().strip().removeprefix("0::")


def launch_runners() -> None:
    print("RUNNER_FIXTURE importing host launcher", file=sys.stderr, flush=True)
    from omnigent.host.connect import HostProcess, _build_runner_env
    from omnigent.host.identity import HostIdentity

    host = HostProcess(
        HostIdentity(host_id="guest-runner-lab", name="Runner memory lab"),
        "http://127.0.0.1:9",
        interactive_shells=["bash"],
    )
    assert host._zygote is None
    runners = []
    try:
        for label in ("first", "second"):
            env = _build_runner_env(
                os.environ,
                server_url="http://127.0.0.1:9",
                runner_id=f"runner-lab-{label}",
                binding_token="disposable-lab-binding-token",
                initial_auth_token="disposable-lab-bearer",
                workspace=os.getcwd(),
                parent_pid=os.getpid(),
                host_owns_global_cleanup=True,
            )
            # Start sequentially to bound simultaneous cold-import memory.
            proc, log = host._spawn_runner_proc(env, label, Path.cwd())
            runners.append(proc)
            print(f"RUNNER_LAUNCHED {label} pid={proc.pid}", file=sys.stderr, flush=True)
            deadline = time.monotonic() + RUNNER_STARTUP_SECONDS
            while "runner tunnel disconnected" not in log.read_text(errors="replace"):
                if proc.poll() is not None or time.monotonic() >= deadline:
                    raise RuntimeError(
                        f"Runner {label} failed to become ready:\n{log.read_text()}"
                    )
                time.sleep(0.25)
            print(json.dumps({"pid": proc.pid, "log": str(log)}), flush=True)
            if label == "first":
                assert sys.stdin.readline().strip() == "start-second"

        assert sys.stdin.readline().strip() == "stop-first"
        host._stop_runner_proc(runners[0])
        assert runners[0].returncode == 0, runners[0].returncode
        assert runners[1].poll() is None
        print("first-stopped", flush=True)

        assert sys.stdin.readline().strip() == "exit-parent"
        # Skip host cleanup to exercise the surviving runner's own watchdog.
        os._exit(0)
    finally:
        for proc in runners:
            host._stop_runner_proc(proc)


def receive(output: IO[str], timeout: int) -> str:
    ready, _, _ = select.select([output], [], [], timeout)
    if not ready:
        raise TimeoutError("Timed out waiting for the fixture parent.")
    line = output.readline().strip()
    if not line:
        raise RuntimeError("The fixture parent exited before reporting its result.")
    return line


def check_runners() -> None:
    with subprocess.Popen(
        [sys.executable, "-B", "-P", __file__, "parent"],
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        text=True,
    ) as parent:
        assert parent.stdin is not None and parent.stdout is not None
        try:
            check_lifecycle(parent.pid, parent.stdin, parent.stdout, parent)
        finally:
            if parent.poll() is None:
                parent.kill()


def check_lifecycle(
    parent_pid: int, commands: IO[str], output: IO[str], parent: subprocess.Popen[str]
) -> None:
    parent_group = cgroup(parent_pid)
    scopes = []
    runners = []
    for label in ("first", "second"):
        runner = json.loads(receive(output, RUNNER_STARTUP_SECONDS + 45))
        pid = runner["pid"]
        log = Path(runner["log"])
        group = cgroup(pid)
        assert group.startswith("/") and "/triunelab-runner.slice/triune-runner-" in group, group
        assert group.endswith(".scope") and group != parent_group, (group, parent_group)
        status = Path(f"/proc/{pid}/status").read_text()
        assert f"PPid:\t{parent_pid}\n" in status, status
        limit = Path("/sys/fs/cgroup") / group.lstrip("/") / "memory.max"
        memory_max = limit.read_text().strip()
        assert memory_max == os.environ["TRIUNE_RUNNER_SCOPE_MEMORY_MAX_BYTES"], memory_max
        scopes.append(group)
        runners.append((pid, log))
        print(
            f"RUNNER_PLACED {label} pid={pid} parent={parent_pid} memory.max={memory_max} {group}",
            flush=True,
        )
        if label == "first":
            commands.write("start-second\n")
            commands.flush()
    assert scopes[0] != scopes[1], scopes
    print(f"RUNNER_PARENT pid={parent_pid} {parent_group}", flush=True)

    commands.write("stop-first\n")
    commands.flush()
    assert receive(output, 20) == "first-stopped"
    first_pid, first_log = runners[0]
    second_pid, second_log = runners[1]
    assert not Path(f"/proc/{first_pid}").exists()
    assert "runner exiting: received SIGTERM" in first_log.read_text()
    assert cgroup(second_pid) == scopes[1]
    print(f"RUNNER_STOP verified pid={first_pid} sibling={second_pid}", flush=True)

    descriptor = os.pidfd_open(second_pid)
    try:
        commands.write("exit-parent\n")
        commands.flush()
        assert parent.wait(timeout=10) == 0
        exited, _, _ = select.select([descriptor], [], [], 15)
        assert exited and "runner exiting: parent process died" in second_log.read_text()
    finally:
        os.close(descriptor)
    print(f"RUNNER_PARENT_EXIT verified pid={second_pid}", flush=True)


if __name__ == "__main__":
    if sys.argv[1:] == ["parent"]:
        launch_runners()
    else:
        check_runners()
