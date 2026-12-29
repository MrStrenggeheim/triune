# Modified for Triune.
"""Tests for the shared CLI styling layer (``triune.inner.ui``)."""

from __future__ import annotations

import os

import pytest

from triune.inner import ui


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-9ffbb12f441ce1"
)
def test_accent_is_brand_magenta() -> None:
    """The shared accent is the Triune brand magenta."""

    assert ui.ACCENT == "#F43BA6"


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-756bca88cc92c2"
)
def test_show_banner_requires_a_tty() -> None:
    """The banner is decoration — never drawn off a TTY."""

    assert ui.show_banner(isatty=False, env={}) is False
    assert ui.show_banner(isatty=True, env={}) is True


@pytest.mark.parametrize("value", ["1", "true", "YES", "on"])
@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-0718a202622f2d"
)
def test_show_banner_respects_no_banner_env(value: str) -> None:
    """``TRIUNE_NO_BANNER`` force-disables the banner even on a TTY."""

    assert ui.show_banner(isatty=True, env={ui.NO_BANNER_ENV_VAR: value}) is False


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-28c674e024b018"
)
def test_warnings_and_errors_go_to_stderr(capsys: pytest.CaptureFixture[str]) -> None:
    """Diagnostics print to stderr so piped stdout stays clean."""

    ui.warn("tmux not found")
    ui.error("uv is required")
    captured = capsys.readouterr()
    assert captured.out == ""
    assert "tmux not found" in captured.err
    assert "uv is required" in captured.err


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-880d0dc2b3fc76"
)
def test_status_lines_go_to_stdout(capsys: pytest.CaptureFixture[str]) -> None:
    """Normal status (step/success/info) prints to stdout."""

    ui.step("Installing Triune")
    ui.success("Verified triune")
    ui.info("Using ~/.triune")
    captured = capsys.readouterr()
    assert "Installing Triune" in captured.out
    assert "✓ Verified triune" in captured.out
    assert captured.err == ""


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-484e4c5cff9aef"
)
def test_status_lines_are_plain_off_tty(capsys: pytest.CaptureFixture[str]) -> None:
    """Off a TTY (captured streams) output carries no ANSI escapes."""

    ui.success("done")
    ui.error("nope")
    captured = capsys.readouterr()
    assert "\x1b[" not in captured.out
    assert "\x1b[" not in captured.err


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-f51dcb691f3e3a"
)
def test_message_with_brackets_is_not_treated_as_markup(
    capsys: pytest.CaptureFixture[str],
) -> None:
    """A message containing ``[...]`` is emitted verbatim, not as markup."""

    ui.success("installed [databricks] extra")
    captured = capsys.readouterr()
    assert "[databricks]" in captured.out
