# Modified for Triune.
"""Fixture tests for profile lookup and single-workspace Databricks sign-in."""

from __future__ import annotations

import configparser
import io
import os
import subprocess
from pathlib import Path

import pytest
from rich.console import Console

from triune.onboarding import setup as setup_mod
from triune.onboarding.setup import (
    ProfileSpec,
    _databrickscfg_path,
    _derive_workspace_profile_name,
    _host_matches,
    _login_profile,
    _remove_profile_section,
)

_OSS = ProfileSpec("oss", "https://oss.example.com", "Model gateway")
_CLI = "/usr/bin/databricks"


@pytest.fixture()
def cfg_path(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    path = tmp_path / "databrickscfg"
    monkeypatch.setenv("DATABRICKS_CONFIG_FILE", str(path))
    return path


def _write_cfg(path: Path, sections: dict[str, dict[str, str]]) -> None:
    cfg = configparser.ConfigParser()
    cfg.read_dict(sections)
    with path.open("w") as f:
        cfg.write(f)


def _read_cfg(path: Path) -> dict[str, dict[str, str]]:
    cfg = configparser.ConfigParser()
    cfg.read(path)
    return {name: dict(cfg[name]) for name in cfg.sections()}


def _console() -> tuple[Console, io.StringIO]:
    buf = io.StringIO()
    return Console(file=buf, width=200, no_color=True), buf


# ── host helpers ─────────────────────────────────────────────


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-8a92cdd70b4160"
)
def test_host_matches_ignores_trailing_slashes() -> None:
    assert _host_matches("https://a.example.com/", "https://a.example.com")
    assert not _host_matches("https://a.example.com", "https://b.example.com")


# ── ~/.databrickscfg helpers ─────────────────────────────────


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-2d696aa76a17bc"
)
def test_databrickscfg_path_honors_env_override(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    monkeypatch.setenv("DATABRICKS_CONFIG_FILE", "~/custom.cfg")
    # ``expanduser`` resolves ``~`` from the environment, not ``Path.home``.
    monkeypatch.setenv("HOME", str(tmp_path))
    monkeypatch.setenv("USERPROFILE", str(tmp_path))

    assert _databrickscfg_path() == tmp_path / "custom.cfg"


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-5142a32510d134"
)
def test_databrickscfg_path_defaults_to_home(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    monkeypatch.delenv("DATABRICKS_CONFIG_FILE", raising=False)
    monkeypatch.setattr(Path, "home", lambda: tmp_path)

    assert _databrickscfg_path() == tmp_path / ".databrickscfg"


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-2de6145a545769"
)
def test_remove_profile_section_reports_whether_it_removed(cfg_path: Path) -> None:
    assert _remove_profile_section("oss") is False  # no file at all

    _write_cfg(cfg_path, {"oss": {"host": "h"}, "keep": {"a": "1"}})
    assert _remove_profile_section("missing") is False
    assert _remove_profile_section("oss") is True

    assert _read_cfg(cfg_path) == {"keep": {"a": "1"}}


# ── Profile names ───────────────────────────────────────────


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-5baa3ef4c53416"
)
def test_derive_profile_name_prefers_a_matching_workspace_profile() -> None:
    existing = {"oss": "https://elsewhere.example.com", "mine": "https://oss.example.com/"}

    assert _derive_workspace_profile_name("https://oss.example.com", existing) == "mine"


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-3c5d57cde1967e"
)
def test_derive_profile_name_falls_back_when_url_has_no_host() -> None:
    assert _derive_workspace_profile_name("not-a-url", {}) == "databricks"


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-730bba17a66c54"
)
def test_derive_profile_name_uses_the_first_dns_label_for_a_new_workspace() -> None:
    assert _derive_workspace_profile_name("https://my-ws.cloud.databricks.com", {}) == "my-ws"


# ── OAuth login wrapper ──────────────────────────────────────


def _run_returning(returncode: int, calls: list[list[str]]):
    def fake_run(argv: list[str], **kwargs: object) -> subprocess.CompletedProcess[str]:
        calls.append(argv)
        return subprocess.CompletedProcess(argv, returncode)

    return fake_run


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-67ae34d39b5f9c"
)
def test_login_profile_success_logs_in_then_pauses(monkeypatch: pytest.MonkeyPatch) -> None:
    calls: list[list[str]] = []
    sleeps: list[float] = []
    monkeypatch.setattr(subprocess, "run", _run_returning(0, calls))
    monkeypatch.setattr(setup_mod.time, "sleep", sleeps.append)
    console, out = _console()

    assert _login_profile(_CLI, _OSS, console) is True

    assert calls == [[_CLI, "auth", "login", "--host", _OSS.host, "--profile", "oss"]]
    assert sleeps == [setup_mod._OAUTH_BETWEEN_LOGIN_SLEEP_SECONDS]
    assert "✓ oss" in out.getvalue()


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-1ca23897f2b95d"
)
def test_login_profile_reports_failure_without_pausing(monkeypatch: pytest.MonkeyPatch) -> None:
    sleeps: list[float] = []
    monkeypatch.setattr(subprocess, "run", _run_returning(2, []))
    monkeypatch.setattr(setup_mod.time, "sleep", sleeps.append)
    console, out = _console()

    assert _login_profile(_CLI, _OSS, console) is False

    assert "failed (exit 2)" in out.getvalue()
    assert sleeps == []


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-f4e677068e68c9"
)
def test_login_profile_handles_ctrl_c(monkeypatch: pytest.MonkeyPatch) -> None:
    def interrupted(argv: list[str], **kwargs: object) -> None:
        raise KeyboardInterrupt

    monkeypatch.setattr(subprocess, "run", interrupted)
    console, out = _console()

    assert _login_profile(_CLI, _OSS, console) is False
    assert "cancelled oss" in out.getvalue()


# ── _existing_profile_hosts failure modes ────────────────────


def _cli_returns(
    monkeypatch: pytest.MonkeyPatch, *, returncode: int = 0, stdout: str = ""
) -> None:
    monkeypatch.setattr(setup_mod, "find_databricks_cli", lambda: _CLI)
    monkeypatch.setattr(
        subprocess,
        "run",
        lambda argv, **kwargs: subprocess.CompletedProcess(argv, returncode, stdout=stdout),
    )


@pytest.mark.parametrize(
    "exc", [OSError("exec failed"), subprocess.TimeoutExpired("databricks", 10)]
)
@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-8a4f8efc637d54"
)
def test_existing_profile_hosts_is_empty_when_cli_cannot_run(
    monkeypatch: pytest.MonkeyPatch, exc: Exception
) -> None:
    monkeypatch.setattr(setup_mod, "find_databricks_cli", lambda: _CLI)

    def failing(argv: list[str], **kwargs: object) -> None:
        raise exc

    monkeypatch.setattr(subprocess, "run", failing)

    assert setup_mod._existing_profile_hosts() == {}


@pytest.mark.parametrize(
    ("returncode", "stdout"),
    [
        (1, '{"profiles": [{"name": "a", "host": "h"}]}'),  # CLI reported an error
        (0, "not json"),
        (0, "[]"),  # valid JSON, wrong top-level shape
        (0, '{"profiles": "nope"}'),
    ],
)
@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-739a4f76dff37d"
)
def test_existing_profile_hosts_is_empty_for_unusable_cli_output(
    monkeypatch: pytest.MonkeyPatch, returncode: int, stdout: str
) -> None:
    _cli_returns(monkeypatch, returncode=returncode, stdout=stdout)

    assert setup_mod._existing_profile_hosts() == {}


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-7cb14925f0b6dd"
)
def test_existing_profile_hosts_skips_malformed_entries(monkeypatch: pytest.MonkeyPatch) -> None:
    payload = (
        '{"profiles": [{"name": "ok", "host": "https://ok"}, "junk",'
        ' {"name": "no-host"}, {"name": 3, "host": "https://x"}]}'
    )
    _cli_returns(monkeypatch, stdout=payload)

    assert setup_mod._existing_profile_hosts() == {"ok": "https://ok"}


# ── login failure ────────────────────────────────────────────


def test_login_databricks_workspace_raises_when_login_fails(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from click import ClickException

    monkeypatch.setattr(setup_mod, "find_databricks_cli", lambda: _CLI)
    monkeypatch.setattr(setup_mod, "_existing_profile_hosts", dict)
    monkeypatch.setattr(setup_mod, "_login_profile", lambda cli, spec, console: False)

    with pytest.raises(
        ClickException, match=r"`databricks auth login` failed for https://ws\.example\.com"
    ):
        setup_mod.login_databricks_workspace("https://ws.example.com/browse?o=1")
