# Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
"""Verify the old stable-update entry point against a disposable legacy installation."""

import shutil
import sqlite3
import subprocess
import sys
from pathlib import Path

import pytest

from tests.deploy.test_local_release import _executable
from tests.deploy.test_local_release import deployment as deployment

FORWARDER = Path(__file__).resolve().parents[2] / "deploy/local/omnigent-stable-update"
LAUNCHERS = ("triune", "omnigent", "omni")


@pytest.fixture
def stable_command(deployment):
    _, _, _, env, updater = deployment
    launcher = updater.with_name(FORWARDER.name)
    forwarder = FORWARDER.read_text().replace("/usr/local/sbin/triune-stable-update", str(updater))
    _executable(launcher, forwarder)
    return ["/usr/bin/flock", "--wait", "1", env["LOCK_PATH"], launcher]


@pytest.mark.parametrize(
    "mode, status, active_release", [("success", 0, "candidate"), ("start-fail", 1, "previous")]
)
def test_stable_forwarder_switches_and_restores_copied_state(
    deployment, stable_command, mode: str, status: int, active_release: str
) -> None:
    app, database, log, env, updater = deployment
    copied_state = updater.parent / "copied-state"
    copied_database = copied_state / database.name
    shutil.copy2(database, copied_database)
    conversation = bytes.fromhex("42" * 16)
    item = bytes.fromhex("43" * 16)
    message = '{"role":"user","content":"Synthetic legacy conversation"}'
    with sqlite3.connect(copied_database) as connection:
        connection.execute("INSERT INTO conversations VALUES (?, ?)", (1, conversation))
        connection.execute(
            "INSERT INTO conversation_items VALUES (?, ?, ?, ?, ?, ?)",
            (1, conversation, item, 123, 1, message),
        )
    shutil.copy2(copied_database, database)

    home = Path(env["HOME"])
    bin_dir = home / ".local/bin"
    legacy_bin = home / ".local/share/uv/tools/omnigent/bin"
    for name in LAUNCHERS:
        _executable(legacy_bin / name, f"#!/bin/sh\nprintf '%s\\n' 'legacy:{name}'\n")
        (bin_dir / name).symlink_to(legacy_bin / name)
        assert subprocess.check_output([bin_dir / name], text=True) == f"legacy:{name}\n"
        for release in ("previous", "candidate"):
            _executable(
                app / "releases" / release / "venv/bin" / name,
                f"#!/bin/sh\nprintf '%s\\n' '{release}:{name}'\n",
            )

    preview = subprocess.run(
        [*stable_command, "--check"],
        env=dict(env, MODE=mode),
        capture_output=True,
        text=True,
        timeout=10,
    )
    assert (preview.returncode, preview.stdout, preview.stderr) == (
        0,
        f"Would restart sessions and deploy {app / 'releases/candidate'}.\n",
        "",
    )
    assert "systemctl" not in log.read_text()
    assert not (app / "backups").exists()
    assert (app / "current").resolve() == app / "releases/previous"

    result = subprocess.run(
        stable_command, env=dict(env, MODE=mode), capture_output=True, text=True, timeout=20
    )
    assert result.returncode == status, (result.stdout, result.stderr)
    if status:
        assert "Restoring the prior code and saved application state." in result.stderr
        assert Path(env["FAILED_START"]).is_file()
    else:
        assert "Deployed candidate." in result.stdout
        assert not (app / "pending").exists()
    assert (app / "current").resolve() == app / "releases" / active_release
    for name in LAUNCHERS:
        executable = bin_dir / name
        assert executable.readlink() == app / "current/venv/bin" / name
        assert subprocess.check_output([executable], text=True) == f"{active_release}:{name}\n"

    (snapshot,) = (app / "backups").iterdir()
    assert (snapshot / "complete").is_file()
    for state_dir in (database.parent, snapshot):
        for name in ("config.yaml", "auth_tokens.json"):
            assert (state_dir / name).read_bytes() == (copied_state / name).read_bytes()
        with sqlite3.connect(state_dir / database.name) as connection:
            assert connection.execute("PRAGMA integrity_check").fetchall() == [("ok",)]
            assert connection.execute("SELECT value FROM state").fetchall() == [("original",)]
            assert connection.execute("SELECT * FROM conversations").fetchall() == [
                (1, conversation)
            ]
            assert connection.execute("SELECT * FROM conversation_items").fetchall() == [
                (1, conversation, item, 123, 1, message)
            ]


def test_stable_forwarder_reports_legacy_distribution_from_fallback(
    deployment, stable_command
) -> None:
    app, _, log, env, _ = deployment
    (app / "pending").unlink()
    (app / "current/venv/bin/python").unlink()
    legacy = Path(env["HOME"]) / ".local/share/uv/tools/omnigent"
    distribution = legacy / "metadata/omnigent-0.8.0.dist-info"
    distribution.mkdir(parents=True)
    (distribution / "METADATA").write_text("Name: omnigent\nVersion: 0.8.0\n")
    _executable(
        legacy / "bin/python",
        '#!/bin/sh\nPYTHONPATH="$LEGACY_METADATA" exec "$TEST_PYTHON" -P -S "$@"\n',
    )

    result = subprocess.run(
        [*stable_command, "--check"],
        env=dict(env, LEGACY_METADATA=str(distribution.parent), TEST_PYTHON=sys.executable),
        capture_output=True,
        text=True,
        timeout=10,
        check=True,
    )
    assert result.stdout.splitlines() == [
        "No custom release staged; the running installation stays unchanged.",
        "Installed workspace package: 0.8.0.",
        "Update the Triune main checkout, then run omni-custom build and stage.",
    ]
    assert result.stderr == ""
    assert not log.exists()
    assert not (app / "backups").exists()
