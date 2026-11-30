#!/usr/bin/python3
# Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
"""Apply the VPS security-upgrade deferral policy under the existing systemd lock."""

import argparse
import subprocess
import sys
import time
from pathlib import Path

ACTIVE = 76
RETRY = 75
DEADLINE_SECONDS = 72 * 60 * 60
STATE_FILE = Path("/var/lib/triune-security-upgrade/first-deferral")
APT_UPGRADE_STAMP = Path("/var/lib/apt/periodic/upgrade-stamp")
AGENT_PYTHON = "/home/agent/apps/omnigent/current/venv/bin/python"
APT_UPGRADE = ("/usr/lib/apt/apt.systemd.daily", "install")


def fetch_sessions(params):
    from omnigent.cli import _host_http_json

    response = _host_http_json(
        base_url="http://127.0.0.1:6767",
        method="GET",
        path="/v1/sessions",
        params={**params, "visibility": "all"},
        timeout_s=10,
    )
    if response.status_code != 200:
        raise ValueError("Session check returned an error")
    return response.body


def has_active_sessions(request=fetch_sessions):
    """Validate every page before declaring the server idle or active."""
    params = {"limit": 1000, "include_archived": "true", "kind": "any", "visibility": "all"}
    active = False
    cursors = set()
    while True:
        response = request(params)
        if (
            not isinstance(response, dict)
            or not isinstance(response.get("data"), list)
            or type(response.get("has_more")) is not bool
        ):
            raise ValueError("Invalid session list")
        for session in response["data"]:
            if not isinstance(session, dict):
                raise ValueError("Invalid session entry")
            pending = session.get("pending_elicitations_count")
            status = session.get("status")
            if (
                type(pending) is not int
                or pending < 0
                or status
                not in {
                    "idle",
                    "failed",
                    "running",
                    "waiting",
                    "starting",
                }
            ):
                raise ValueError("Unknown session activity")
            active |= bool(pending) or status not in {"idle", "failed"}
        if not response["has_more"]:
            return active
        cursor = response.get("last_id")
        if not response["data"] or not isinstance(cursor, str) or not cursor or cursor in cursors:
            raise ValueError("Invalid session cursor")
        cursors.add(cursor)
        params["after"] = cursor


def check_activity():
    """Run under the agent account so the server uses its existing identity."""
    deadline = time.monotonic() + 30
    try:
        while True:
            if has_active_sessions():
                return ACTIVE
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                return 0
            time.sleep(min(remaining, 5))
    except Exception as error:  # noqa: BLE001 - every probe failure must defer.
        print(f"Could not verify Triune activity ({type(error).__name__}).", file=sys.stderr)
        return RETRY


def should_install(status, state: Path, now: int) -> bool:
    """Start one persisted clock and keep it until an unattended upgrade completes."""
    if status == 0:
        return True
    if status != ACTIVE:
        return False
    state.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    try:
        first = int(state.read_text(encoding="utf-8"))
        if first < 0 or first > now:
            return False
    except FileNotFoundError:
        temporary = state.with_suffix(".new")
        temporary.write_text(f"{now}\n", encoding="utf-8")
        temporary.replace(state)
        return False
    return now - first >= DEADLINE_SECONDS


def upgrade_stamp():
    try:
        return APT_UPGRADE_STAMP.stat().st_mtime_ns
    except FileNotFoundError:
        return 0


def run_upgrade():
    try:
        probe = subprocess.run(
            [
                "/usr/sbin/runuser",
                "-u",
                "agent",
                "--",
                "/usr/bin/env",
                "HOME=/home/agent",
                AGENT_PYTHON,
                str(Path(__file__).resolve()),
                "--check",
            ],
            check=False,
            timeout=120,
        )
        install = should_install(probe.returncode, STATE_FILE, int(time.time()))
    except (OSError, ValueError, subprocess.TimeoutExpired) as error:
        print(f"Could not read the upgrade window ({type(error).__name__}).", file=sys.stderr)
        return RETRY
    if not install:
        print("Maintenance deferred. Retry in 15 minutes.", file=sys.stderr)
        return RETRY
    if probe.returncode == ACTIVE:
        print(
            "The 72-hour Triune deferral expired. Proceeding with security upgrades.", flush=True
        )
    try:
        before = upgrade_stamp()
        result = subprocess.run(APT_UPGRADE, check=False)
        # The daily apt script can return 0 when it skips or fails unattended-upgrade.
        if result.returncode == 0 and STATE_FILE.exists():
            if upgrade_stamp() > before:
                STATE_FILE.unlink()
            else:
                print("Apt did not advance the upgrade stamp. Keeping the deferral window.")
    except OSError as error:
        print(f"Could not run or verify apt ({type(error).__name__}).", file=sys.stderr)
        return RETRY
    return result.returncode


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--check", action="store_true")
    sys.exit(check_activity() if parser.parse_args().check else run_upgrade())
