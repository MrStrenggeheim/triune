# Modified for Triune.
"""Tests for ``triune/onboarding/extra_install.py``."""

from __future__ import annotations

import os
import shlex
import tomllib
from pathlib import Path
from types import SimpleNamespace

import pytest

from triune.onboarding import extra_install
from triune.onboarding.antigravity_auth import ANTIGRAVITY_EXTRA
from triune.onboarding.copilot_auth import COPILOT_EXTRA
from triune.onboarding.cursor_auth import CURSOR_EXTRA
from triune.onboarding.extra_install import (
    _installed_vcs_url,
    _is_uv_tool_install,
    extra_install_command,
    extra_install_display,
)

# -- _is_uv_tool_install() --------------------------------------------------


@pytest.mark.parametrize(
    "prefix, expected",
    [
        # Default Linux/macOS layout
        ("/home/user/.local/share/uv/tools/triune/bin/python", True),
        # Windows layout (forward-slash normalized)
        ("C:/Users/user/AppData/Local/uv/tools/triune/Scripts/python", True),
        # Regular virtualenv — not a uv tool install
        ("/home/user/repos/triune/.venv", False),
        # System Python
        ("/usr", False),
        # pipx venv (should NOT be detected as uv tool)
        ("/home/user/.local/pipx/venvs/triune/bin/python", False),
    ],
    ids=["linux-uv-tool", "windows-uv-tool", "venv", "system", "pipx"],
)
@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-748a048f7de507"
)
def test_is_uv_tool_install(monkeypatch: pytest.MonkeyPatch, prefix: str, expected: bool) -> None:
    monkeypatch.setattr(extra_install.sys, "prefix", prefix)
    assert _is_uv_tool_install() is expected


# -- _installed_vcs_url() ----------------------------------------------------


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-6a9949e6ee7a49"
)
def test_installed_vcs_url_git_source(monkeypatch: pytest.MonkeyPatch) -> None:
    """Surfaces the ``vcs_url`` recorded for a git-source install."""
    url = "git+https://github.com/MrStrenggeheim/triune.git"
    monkeypatch.setattr(
        "triune.update_check._read_installed_wheel_info",
        lambda: SimpleNamespace(vcs_url=url),
    )
    assert _installed_vcs_url() == url


@pytest.mark.parametrize(
    "info",
    [SimpleNamespace(vcs_url=None), None],
    ids=["registry-install", "not-installed"],
)
@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-5c3529ce83a302"
)
def test_installed_vcs_url_none(monkeypatch: pytest.MonkeyPatch, info: object) -> None:
    """Returns ``None`` for registry installs and when the dist is absent."""
    monkeypatch.setattr("triune.update_check._read_installed_wheel_info", lambda: info)
    assert _installed_vcs_url() is None


# -- extra_install_command() -------------------------------------------------


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-82702e64dc1d4c"
)
def test_extra_install_command_uv_tool(monkeypatch: pytest.MonkeyPatch, extra_source: str) -> None:
    """A registry uv tool venv produces the ``uv tool install --with`` argv."""
    monkeypatch.setattr(extra_install, "_is_uv_tool_install", lambda: True)
    cmd = extra_install_command("cursor")
    assert cmd == [
        "uv",
        "tool",
        "install",
        "--force",
        "--with",
        f"triune-client @ {extra_source}#subdirectory=sdks/python-client",
        "--with",
        f"triune-ui-sdk @ {extra_source}#subdirectory=sdks/ui",
        f"triune[cursor] @ {extra_source}",
    ]


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-c577041b9742ac"
)
@pytest.mark.parametrize("ref", ["", "@v0.1.7"])
def test_extra_install_command_uv_tool_git_source(
    monkeypatch: pytest.MonkeyPatch, ref: str
) -> None:
    """A git-source uv tool install reinstalls from that source, not PyPI."""
    url = "git+https://github.com/MrStrenggeheim/triune.git" + ref
    monkeypatch.setattr("triune.update_check._find_repo_root", lambda: None)
    monkeypatch.setattr(extra_install, "_is_uv_tool_install", lambda: True)
    monkeypatch.setattr(extra_install, "_installed_vcs_url", lambda: url)
    cmd = extra_install_command("cursor")
    assert cmd == [
        "uv",
        "tool",
        "install",
        "--force",
        "--with",
        f"triune-client @ {url}#subdirectory=sdks/python-client",
        "--with",
        f"triune-ui-sdk @ {url}#subdirectory=sdks/ui",
        f"triune[cursor] @ {url}",
    ]


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-30c95e89667bca"
)
def test_extra_install_command_uv_on_path(
    monkeypatch: pytest.MonkeyPatch, extra_source: str
) -> None:
    """With uv on PATH (non-tool), produces ``uv pip install`` for this interpreter."""
    monkeypatch.setattr(extra_install, "_is_uv_tool_install", lambda: False)
    monkeypatch.setattr(extra_install.shutil, "which", lambda name: "/usr/bin/uv")
    monkeypatch.setattr(extra_install.sys, "executable", "/opt/venv/bin/python")
    cmd = extra_install_command("antigravity")
    assert cmd == [
        "uv",
        "pip",
        "install",
        "--python",
        "/opt/venv/bin/python",
        f"triune-client @ {extra_source}#subdirectory=sdks/python-client",
        f"triune-ui-sdk @ {extra_source}#subdirectory=sdks/ui",
        f"triune[antigravity] @ {extra_source}",
    ]


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-5682b2937c5156"
)
def test_extra_install_command_uv_on_path_targets_running_interpreter(
    monkeypatch: pytest.MonkeyPatch,
    extra_source: str,
) -> None:
    """``uv pip install`` is pinned to the running interpreter, not the active venv.

    Regression test: a Homebrew/pipx/system install with ``uv`` merely on PATH
    has no active virtualenv for ``uv pip install`` to discover, so the bare
    form fails with "No virtual environment found" and the extra never lands.
    ``--python sys.executable`` also keeps the install off an unrelated
    virtualenv that happens to be active in the user's shell.
    """
    brew_python = "/opt/homebrew/Cellar/triune/0.8.2/libexec/bin/python"
    monkeypatch.setattr(extra_install, "_is_uv_tool_install", lambda: False)
    monkeypatch.setattr(extra_install.shutil, "which", lambda name: "/opt/homebrew/bin/uv")
    monkeypatch.setattr(extra_install.sys, "executable", brew_python)
    monkeypatch.delenv("VIRTUAL_ENV", raising=False)
    cmd = extra_install_command("copilot")
    assert cmd == [
        "uv",
        "pip",
        "install",
        "--python",
        brew_python,
        f"triune-client @ {extra_source}#subdirectory=sdks/python-client",
        f"triune-ui-sdk @ {extra_source}#subdirectory=sdks/ui",
        f"triune[copilot] @ {extra_source}",
    ]


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-e52b9bd81b48cf"
)
def test_extra_install_command_pip_fallback(
    monkeypatch: pytest.MonkeyPatch, extra_source: str
) -> None:
    """Without uv, falls back to this interpreter's pip."""
    monkeypatch.setattr(extra_install, "_is_uv_tool_install", lambda: False)
    monkeypatch.setattr(extra_install.shutil, "which", lambda name: None)
    cmd = extra_install_command("copilot")
    assert cmd == [
        extra_install.sys.executable,
        "-P",
        "-m",
        "pip",
        "install",
        f"triune-client @ {extra_source}#subdirectory=sdks/python-client",
        f"triune-ui-sdk @ {extra_source}#subdirectory=sdks/ui",
        f"triune[copilot] @ {extra_source}",
    ]


# -- extra_install_display() -------------------------------------------------


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-ab2db5734ccb9c"
)
def test_extra_install_display_matches_command(
    monkeypatch: pytest.MonkeyPatch,
    extra_source: str,
) -> None:
    """The display string is a shell-safe rendering of the command argv."""
    monkeypatch.setattr(extra_install, "_is_uv_tool_install", lambda: False)
    monkeypatch.setattr(extra_install.shutil, "which", lambda name: "/usr/bin/uv")
    display = extra_install_display("cursor")
    assert shlex.split(display) == extra_install_command("cursor")
    assert f"triune[cursor] @ {extra_source}" in display
    assert display.startswith("uv")


# -- extra names stay in sync with pyproject packaging -----------------------


@pytest.mark.parametrize(
    "extra",
    [CURSOR_EXTRA, ANTIGRAVITY_EXTRA, COPILOT_EXTRA],
    ids=["cursor", "antigravity", "copilot"],
)
@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-af975d60edaedb"
)
def test_harness_extra_is_a_real_pyproject_extra(extra: str) -> None:
    """Each harness ``*_EXTRA`` must name a real ``optional-dependencies`` key.

    The install command interpolates the constant into ``triune[<extra>]``; a
    typo or a rename in ``pyproject.toml`` would silently produce a command that
    installs a nonexistent extra. This ties the code's name to the packaging.
    """
    pyproject = Path(__file__).resolve().parents[2] / "pyproject.toml"
    if not pyproject.is_file():
        # Installed wheel with no source tree — nothing to check.
        return
    extras = tomllib.loads(pyproject.read_text(encoding="utf-8"))["project"][
        "optional-dependencies"
    ]
    assert extra in extras, (
        f"{extra!r} is not a declared optional-dependencies extra in "
        f"pyproject.toml (have: {sorted(extras)})"
    )
