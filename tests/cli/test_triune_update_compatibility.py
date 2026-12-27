# Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
"""Exercise the tracked console entry points without building or installing a package."""

import os
import subprocess
import sys
import tomllib
from pathlib import Path
from unittest.mock import patch

import httpx
import pytest
from rich.console import Console

from omnigent import update_check
from omnigent.update_check import TRIUNE_UPDATE_GUIDANCE

ROOT = Path(__file__).resolve().parents[2]
LAUNCHERS = ("triune", "omnigent", "omni")
LEGACY_OPTIONS = (
    "--force",
    "--pre",
    "--nightly",
    "--extra",
    "host",
    "--extra",
    "server",
    "--target-version",
    "0.1.1",
)


def test_legacy_update_helpers_stay_offline_and_never_execute(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    """Direct callers must get the same protection as the console entry points."""
    monkeypatch.delenv("OMNIGENT_NO_UPDATE_CHECK", raising=False)
    monkeypatch.setattr(update_check, "_CACHE_DIR", tmp_path)
    monkeypatch.setattr(update_check, "_CACHE_FILE", tmp_path / ".update_check.json")
    with (
        patch.object(httpx, "get") as get,
        patch.object(subprocess, "run") as run,
        patch.object(subprocess, "Popen") as spawn,
    ):
        update_check.maybe_show_update_notice()
        update_check.refresh_update_cache()
        update_check._spawn_background_refresh()
        assert update_check.fetch_latest_version(include_prereleases=True, attempts=2) is None
        assert update_check._latest_nightly_version() is None
        assert capsys.readouterr() == ("", "")
        assert not update_check._CACHE_FILE.exists()

        console = Console(stderr=True, width=500)
        assert update_check._run_upgrade_command("example-installer", console) == -1
        assert capsys.readouterr() == ("", f"{TRIUNE_UPDATE_GUIDANCE}\n")
        get.assert_not_called()
        run.assert_not_called()
        spawn.assert_not_called()


@pytest.fixture(scope="module")
def console_scripts(tmp_path_factory: pytest.TempPathFactory) -> Path:
    scripts = tomllib.loads((ROOT / "pyproject.toml").read_text())["project"]["scripts"]
    directory = tmp_path_factory.mktemp("console-scripts")
    for name in LAUNCHERS:
        module, entry_point = scripts[name].split(":")
        (directory / name).write_text(
            "import sys\n"
            "def audit(event, args):\n"
            "    if event in ('socket.connect', 'socket.getaddrinfo', 'subprocess.Popen', "
            "'os.exec', 'os.posix_spawn', 'os.system'):\n"
            "        print(f'Unexpected CLI side effect: {event}', file=sys.stderr)\n"
            "        raise AssertionError(event)\n"
            "sys.addaudithook(audit)\n"
            f"from {module} import {entry_point}\n"
            f"sys.exit({entry_point}())\n"
        )
    return directory


@pytest.mark.parametrize("name", LAUNCHERS)
@pytest.mark.parametrize("command", ["upgrade", "update"])
@pytest.mark.parametrize(
    "options, exit_code",
    [
        ((), 1),
        (("--check",), 0),
        (("--dry-run", *LEGACY_OPTIONS), 0),
        (LEGACY_OPTIONS, 1),
    ],
)
def test_source_update_compatibility(
    console_scripts: Path,
    tmp_path: Path,
    name: str,
    command: str,
    options: tuple[str, ...],
    exit_code: int,
) -> None:
    result = subprocess.run(
        [sys.executable, console_scripts / name, command, *options],
        cwd=ROOT,
        env={
            "HOME": str(tmp_path),
            "PATH": os.defpath,
            "PYTHONPATH": str(ROOT),
            "XDG_CACHE_HOME": str(tmp_path / "cache"),
            "XDG_CONFIG_HOME": str(tmp_path / "config"),
            "XDG_DATA_HOME": str(tmp_path / "data"),
            "XDG_STATE_HOME": str(tmp_path / "state"),
        },
        capture_output=True,
        text=True,
        timeout=30,
        check=False,
    )
    assert result.returncode == exit_code, (result.stdout, result.stderr)
    if exit_code == 0:
        assert result.stdout == f"{TRIUNE_UPDATE_GUIDANCE}\n"
        assert result.stderr == ""
    else:
        assert result.stdout == ""
        assert result.stderr == f"Error: {TRIUNE_UPDATE_GUIDANCE}\n"
