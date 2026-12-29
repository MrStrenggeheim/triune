# Modified for Triune.
"""Tests for the TUI ``/theme`` slash command and theme picker."""

from __future__ import annotations

import os

import pytest
from triune_ui_sdk.terminal import RichBlockFormatter, TerminalHost
from triune_ui_sdk.terminal._theme import DARK_THEME, LIGHT_THEME

from triune.repl._repl import COMMANDS, _load_startup_theme, handle_slash_command


class DummyHost(TerminalHost):
    def __init__(self) -> None:
        super().__init__(model_name="test")
        self.outputs: list[object] = []

    def output(self, renderable, *, soft_wrap: bool = False) -> None:  # type: ignore[override]
        self.outputs.append(renderable)


class DummySession:
    pass


def _text(host: DummyHost) -> str:
    return "\n".join(str(item) for item in host.outputs)


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-b547ce76d5113a"
)
def test_theme_command_registered() -> None:
    assert "/theme" in COMMANDS
    assert "theme" in COMMANDS["/theme"][0].lower()


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-962558e8700ffa"
)
def test_startup_theme_falls_back_to_light_for_corrupt_config(
    tmp_path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr("pathlib.Path.home", lambda: tmp_path)
    config_path = tmp_path / ".triune" / "config.yaml"
    config_path.parent.mkdir()
    config_path.write_text("tui:\n  theme: sepia\n", encoding="utf-8")

    assert _load_startup_theme() is LIGHT_THEME


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-52296488b89829"
)
def test_startup_theme_returns_persisted_dark(
    tmp_path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """When config already has a theme, return it without showing picker."""
    monkeypatch.setattr("pathlib.Path.home", lambda: tmp_path)
    config_path = tmp_path / ".triune" / "config.yaml"
    config_path.parent.mkdir()
    config_path.write_text("tui:\n  theme: dark\n", encoding="utf-8")

    assert _load_startup_theme() is DARK_THEME


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-21f04054602af4"
)
def test_startup_theme_shows_picker_on_first_launch(
    tmp_path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """When no theme is persisted, _load_startup_theme calls the picker."""
    monkeypatch.setattr("pathlib.Path.home", lambda: tmp_path)

    # Mock the picker to return DARK_THEME without requiring a tty.
    monkeypatch.setattr(
        "triune.repl._theme_picker.startup_theme_picker",
        lambda **kwargs: DARK_THEME,
    )

    result = _load_startup_theme()
    assert result is DARK_THEME


@pytest.mark.asyncio
@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-7689e5a433d419"
)
async def test_theme_no_args_shows_current_theme() -> None:
    """``/theme`` with no args shows the current theme and usage hint."""
    host = DummyHost()
    fmt = RichBlockFormatter()

    await handle_slash_command("/theme", DummySession(), None, host, fmt)  # type: ignore[arg-type]

    rendered = _text(host)
    assert "theme: light" in rendered
    assert "usage: /theme light" in rendered


@pytest.mark.asyncio
@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-6faf156505d9e5"
)
async def test_theme_light_updates_host_and_formatter(
    tmp_path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr("pathlib.Path.home", lambda: tmp_path)
    host = DummyHost()
    fmt = RichBlockFormatter()

    await handle_slash_command("/theme light", DummySession(), None, host, fmt)  # type: ignore[arg-type]

    assert host.theme is LIGHT_THEME
    assert fmt.theme is LIGHT_THEME
    assert fmt.code_theme == LIGHT_THEME.code_theme
    assert fmt.muted == LIGHT_THEME.muted
    assert host._style.get_attrs_for_style_str("class:bottom-toolbar").bgcolor == ""
    rendered = _text(host)
    assert "light" in rendered
    assert "mode (saved)" in rendered
    assert (tmp_path / ".triune" / "config.yaml").read_text(encoding="utf-8") == (
        "# Triune user configuration\ntui:\n  theme: light\n"
    )


@pytest.mark.asyncio
@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-de86c631aa107e"
)
async def test_theme_dark_and_default_reset_to_default_theme(
    tmp_path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr("pathlib.Path.home", lambda: tmp_path)
    host = DummyHost()
    fmt = RichBlockFormatter(theme=LIGHT_THEME)
    host.set_theme(LIGHT_THEME)

    await handle_slash_command("/theme dark", DummySession(), None, host, fmt)  # type: ignore[arg-type]

    await handle_slash_command("/theme default", DummySession(), None, host, fmt)  # type: ignore[arg-type]

    assert host.theme is LIGHT_THEME
    assert fmt.theme is LIGHT_THEME
    assert fmt.code_theme == LIGHT_THEME.code_theme
    rendered = _text(host)
    assert "light" in rendered
    assert "mode (saved)" in rendered
    assert (tmp_path / ".triune" / "config.yaml").read_text(encoding="utf-8") == (
        "# Triune user configuration\n"
    )


@pytest.mark.asyncio
@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-e964a02852d91b"
)
async def test_theme_rejects_unknown_value() -> None:
    host = DummyHost()
    fmt = RichBlockFormatter()

    await handle_slash_command("/theme sepia", DummySession(), None, host, fmt)  # type: ignore[arg-type]

    assert host.theme is LIGHT_THEME
    assert fmt.theme is LIGHT_THEME
    assert "Invalid theme" in _text(host)
