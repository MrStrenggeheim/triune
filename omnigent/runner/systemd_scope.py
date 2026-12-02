"""Opt-in systemd scope for a directly spawned runner in the memory lab."""

from __future__ import annotations

import os
import re
import uuid
from collections.abc import Mapping
from dataclasses import dataclass
from pathlib import Path

from omnigent._platform import IS_LINUX

SLICE_ENV_VAR = "TRIUNE_RUNNER_SCOPE_SLICE"
MEMORY_MAX_ENV_VAR = "TRIUNE_RUNNER_SCOPE_MEMORY_MAX_BYTES"
EXPECTED_SCOPE_ENV_VAR = "TRIUNE_RUNNER_EXPECTED_SCOPE"


@dataclass(frozen=True)
class RunnerScope:
    slice_name: str
    memory_max_bytes: int

    @classmethod
    def from_env(cls, env: Mapping[str, str]) -> RunnerScope | None:
        """Read the host's lab settings, requiring an explicit finite limit."""
        slice_name = env.get(SLICE_ENV_VAR)
        memory_max = env.get(MEMORY_MAX_ENV_VAR)
        if slice_name is None and memory_max is None:
            return None
        if not IS_LINUX:
            raise ValueError("The runner systemd scope prototype requires Linux.")
        if (
            not slice_name
            or not re.fullmatch(r"[A-Za-z0-9_]+(?:-[A-Za-z0-9_]+)*\.slice", slice_name)
            or len(slice_name) > 255
        ):
            raise ValueError(f"{SLICE_ENV_VAR} must name a systemd slice.")
        if (
            not memory_max
            or not re.fullmatch(r"[1-9][0-9]{0,19}", memory_max)
            or int(memory_max) >= (1 << 64) - 1
        ):
            raise ValueError(f"{MEMORY_MAX_ENV_VAR} must be a positive finite byte count.")
        return cls(slice_name, int(memory_max))

    def wrap(self, argv: list[str], env: dict[str, str]) -> list[str]:
        """Enter a distinct scope before exec while retaining the host as parent."""
        unit = f"triune-runner-{uuid.uuid4().hex}.scope"
        env[EXPECTED_SCOPE_ENV_VAR] = f"/{self.slice_name}/{unit}"
        return [
            "systemd-run",
            "--user",
            "--scope",
            "--quiet",
            "--collect",
            "--no-ask-password",
            "--expand-environment=no",
            f"--slice={self.slice_name}",
            f"--unit={unit}",
            f"--property=MemoryMax={self.memory_max_bytes}",
            "--",
            *argv,
        ]


def verify_runner_scope(cgroup_file: Path = Path("/proc/self/cgroup")) -> None:
    """Exit before runner startup if systemd did not place the process."""
    expected = os.environ.pop(EXPECTED_SCOPE_ENV_VAR, None)
    if expected is None:
        return
    try:
        memberships = cgroup_file.read_text().splitlines()
    except OSError as exc:
        raise SystemExit(f"Cannot verify runner cgroup: {exc}") from exc
    for membership in memberships:
        if membership.startswith("0::") and membership[3:].endswith(expected):
            return
    raise SystemExit(f"Runner did not enter its expected cgroup {expected}.")
