# Modified for Triune.
"""Wheel staging, bundled resources and web build prerequisites in ``setup.py``."""

from __future__ import annotations

import importlib.util
import json
import os
import shutil
import subprocess
import sys
import zipfile
from pathlib import Path
from types import ModuleType, SimpleNamespace
from unittest import mock

import pytest

from scripts.attribution import PACKAGE_FILES


def _load_setup_module() -> ModuleType:
    """Load repo-root ``setup.py`` without running the real ``setup()``.

    ``setup.py`` calls ``setup(...)`` at module scope, which would drive
    setuptools off pytest's argv; patch it to a no-op during load so we
    can exercise the module's helpers in isolation.
    """
    path = Path(__file__).resolve().parents[1] / "setup.py"
    spec = importlib.util.spec_from_file_location("_triune_setup_under_test", path)
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    setuptools = ModuleType("setuptools")
    setuptools.setup = mock.Mock()  # type: ignore[attr-defined]
    setuptools_command = ModuleType("setuptools.command")
    setuptools_wheel = ModuleType("setuptools.command.bdist_wheel")
    setuptools_wheel.bdist_wheel = type("bdist_wheel", (), {})  # type: ignore[attr-defined]
    setuptools_build_py = ModuleType("setuptools.command.build_py")
    setuptools_build_py.build_py = type("build_py", (), {})  # type: ignore[attr-defined]
    with mock.patch.dict(
        sys.modules,
        {
            "setuptools": setuptools,
            "setuptools.command": setuptools_command,
            "setuptools.command.bdist_wheel": setuptools_wheel,
            "setuptools.command.build_py": setuptools_build_py,
        },
    ):
        spec.loader.exec_module(module)
    return module


def _run_node_version_check(module: ModuleType, version_output: str) -> str:
    """Invoke the Node.js gate with ``node --version`` stubbed."""
    completed = mock.Mock(stdout=version_output)
    with (
        mock.patch("shutil.which", return_value="/usr/bin/node"),
        mock.patch.object(module.subprocess, "run", return_value=completed),
    ):
        return module._require_supported_node()


@pytest.fixture
def checkout(tmp_path: Path) -> Path:
    """Use the production build configuration with a small, isolated source tree."""
    root = Path(__file__).resolve().parents[1]
    source = tmp_path / "checkout"
    for name in ("setup.py", "pyproject.toml", "README.md", *PACKAGE_FILES):
        target = source / name
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(root / name, target)
    for name in ("triune/onboarding/agent", "triune/resources/pi_native"):
        shutil.copytree(root / name, source / name, ignore=shutil.ignore_patterns("__pycache__"))
    (source / "triune/__init__.py").touch()
    static = source / "triune/server/static"
    static.mkdir(parents=True)
    (static / "api_only_landing.html").write_text("API")
    return source


def _build_wheel(source: Path) -> Path:
    command = [sys.executable, "-m", "build", "--wheel"]
    if shutil.which("uv"):
        command.extend(["--installer", "uv"])
    subprocess.run(
        command, cwd=source, env={**os.environ, "TRIUNE_SKIP_WEB_UI": "true"}, check=True
    )
    (wheel,) = (source / "dist").glob("*.whl")
    return wheel


def test_wheel_rejects_skip_build() -> None:
    module = _load_setup_module()
    with pytest.raises(SystemExit, match="--skip-build"):
        module._IsolatedWheel.run(SimpleNamespace(skip_build=True))


@pytest.mark.parametrize("include_bundle", [True, False])
@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-95099a6fa2b059"
)
def test_frontend_staging_replaces_obsolete_assets(checkout: Path, include_bundle: bool) -> None:
    source = checkout / "triune/server/static/web-ui"
    if include_bundle and os.name == "posix":
        shared = checkout.parent / "other-build"
        shared.mkdir()
        (checkout / "build").symlink_to(shared, target_is_directory=True)
    retired = checkout / "build/lib/triune/retired.py"
    obsolete = checkout / "build/lib/triune/server/static/web-ui/old-hash.js"
    test_script = "triune/resources/pi_native/triune_pi_native_extension.test.js"
    manifest = checkout / "triune.egg-info/SOURCES.txt"
    for path in (retired, obsolete):
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text("obsolete")
    manifest.parent.mkdir()
    manifest.write_text(test_script + "\n")
    if include_bundle:
        source.mkdir(parents=True)
        (source / "index.html").write_text("new entry")
        (source / "current-hash.js").write_text("current")
    with zipfile.ZipFile(_build_wheel(checkout)) as wheel:
        names = set(wheel.namelist())
        assert "triune/retired.py" not in names
        assert test_script not in names
        assert "triune/resources/pi_native/triune_pi_native_extension.js" in names
        assert wheel.read("triune/server/static/api_only_landing.html") == b"API"
        web = "triune/server/static/web-ui/"
        assert {name for name in names if name.startswith(web)} == (
            {web + "index.html", web + "current-hash.js"} if include_bundle else set()
        )
        for path in (checkout / "triune/onboarding/agent").rglob("*"):
            if path.is_file():
                assert wheel.read(path.relative_to(checkout).as_posix()) == path.read_bytes()
    assert retired.read_text() == obsolete.read_text() == "obsolete"
    if include_bundle and os.name == "posix":
        assert (checkout / "build").is_symlink()


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-b606340f990b1a"
)
def test_frontend_staging_preserves_in_place_resources(checkout: Path, tmp_path: Path) -> None:
    source = checkout / "triune/server/static/web-ui"
    source.mkdir(parents=True)
    entry = source / "index.html"
    entry.write_text("retained")
    shared = tmp_path / "shared"
    shared.mkdir()
    (shared / "neighbor.txt").write_text("keep")
    (checkout / "setup.cfg").write_text(
        "[build]\nbuild_lib = .\n[bdist_wheel]\nbdist_dir = ../shared\n"
    )
    with zipfile.ZipFile(_build_wheel(checkout)) as wheel:
        assert wheel.read("triune/server/static/web-ui/index.html") == b"retained"
        assert "neighbor.txt" not in wheel.namelist()
    assert entry.read_text() == "retained"
    assert (shared / "neighbor.txt").read_text() == "keep"


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-96df6826c7ecda"
)
def test_node_22_13_passes() -> None:
    module = _load_setup_module()
    assert _run_node_version_check(module, "v22.13.0\n") == "22.13.0"


@pytest.mark.parametrize("version", ["v23.0.0\n", "v24.14.0\n", "v25.2.1\n"])
@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-30c732a1db2117"
)
def test_newer_node_versions_pass(version: str) -> None:
    module = _load_setup_module()
    assert _run_node_version_check(module, version) == version.strip().lstrip("v")


@pytest.mark.parametrize("version", ["v22.12.0\n", "v20.20.1\n"])
def test_older_node_fails(version: str) -> None:
    module = _load_setup_module()
    with pytest.raises(SystemExit) as excinfo:
        _run_node_version_check(module, version)
    message = str(excinfo.value)
    assert "Node.js 22.13.0 or newer is required" in message
    assert version.strip().lstrip("v") in message
    assert "https://nodejs.org/en/download" in message
    assert "TRIUNE_SKIP_WEB_UI=true" in message


def test_unparseable_version_fails() -> None:
    module = _load_setup_module()
    with pytest.raises(SystemExit) as excinfo:
        _run_node_version_check(module, "not-a-version\n")
    message = str(excinfo.value)
    assert "could not parse Node.js version not-a-version" in message
    assert "Node.js 22.13.0 or newer is required" in message
    assert "https://nodejs.org/en/download" in message
    assert "TRIUNE_SKIP_WEB_UI=true" in message


def test_node_missing_fails() -> None:
    module = _load_setup_module()
    with mock.patch("shutil.which", return_value=None):
        with pytest.raises(SystemExit) as excinfo:
            module._require_supported_node()
    message = str(excinfo.value)
    assert "Node.js not found on PATH" in message
    assert "Node.js 22.13.0 or newer is required" in message
    assert "https://nodejs.org/en/download" in message
    assert "TRIUNE_SKIP_WEB_UI=true" in message


def test_node_version_probe_failure_fails() -> None:
    module = _load_setup_module()
    with (
        mock.patch("shutil.which", return_value="/usr/bin/node"),
        mock.patch.object(
            module.subprocess,
            "run",
            side_effect=OSError("boom"),
        ),
    ):
        with pytest.raises(SystemExit) as excinfo:
            module._require_supported_node()
    message = str(excinfo.value)
    assert "could not determine the Node.js version" in message
    assert "Node.js 22.13.0 or newer is required" in message
    assert "https://nodejs.org/en/download" in message
    assert "TRIUNE_SKIP_WEB_UI=true" in message


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-174e4a999f24d4"
)
def test_skip_web_ui_bypasses_node_gate(monkeypatch: pytest.MonkeyPatch) -> None:
    module = _load_setup_module()
    monkeypatch.setenv("TRIUNE_SKIP_WEB_UI", "true")
    require_node = mock.Mock()
    with mock.patch.object(module, "_require_supported_node", require_node):
        module._GenerateBuildInfo._build_web_ui(object())
    require_node.assert_not_called()


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-b4a6af61df445b"
)
def test_newer_node_build_failure_is_actionable(monkeypatch: pytest.MonkeyPatch) -> None:
    module = _load_setup_module()
    monkeypatch.delenv("TRIUNE_SKIP_WEB_UI", raising=False)
    monkeypatch.setenv("TRIUNE_BUILD_WEB_UI", "1")
    failure = module.subprocess.CalledProcessError(
        1,
        ["pnpm", "install"],
        stderr="ERR_PNPM_UNSUPPORTED_ENGINE: use Node.js 22.13.0 or newer",
    )
    with (
        mock.patch.object(module, "_require_supported_node", return_value="25.2.1"),
        mock.patch("shutil.which", return_value="/usr/bin/pnpm"),
        mock.patch.object(module.subprocess, "run", side_effect=failure),
        pytest.raises(SystemExit) as excinfo,
    ):
        module._GenerateBuildInfo._build_web_ui(object())
    message = str(excinfo.value)
    assert "web UI build failed on Node.js 25.2.1" in message
    assert "ERR_PNPM_UNSUPPORTED_ENGINE" in message
    assert "upgrade to Node.js 22.13.0 or newer" in message
    assert "TRIUNE_SKIP_WEB_UI=true" in message
    assert excinfo.value.__cause__ is failure


def test_real_node_floor_matches_pinned_pnpm() -> None:
    """Exercise the setup gate and pinned pnpm with real boundary binaries.

    Set both environment variables to opt in. Keeping this test explicit avoids
    downloading Node during ordinary pytest runs while providing a real
    toolchain check that cannot pass from mocked ``node --version`` output.
    """
    node_paths = {
        "22.12.0": os.environ.get("TRIUNE_TEST_NODE_22_12"),
        "22.13.0": os.environ.get("TRIUNE_TEST_NODE_22_13"),
    }
    if not any(node_paths.values()):
        pytest.skip(
            "set TRIUNE_TEST_NODE_22_12 and TRIUNE_TEST_NODE_22_13 "
            "to run the real toolchain boundary check"
        )
    assert all(node_paths.values()), "both real Node boundary binaries are required"

    root = Path(__file__).resolve().parents[1]
    package_manager = json.loads((root / "package.json").read_text())["packageManager"]
    assert package_manager == "pnpm@11.15.1"
    module = _load_setup_module()

    for expected_version, raw_node_path in node_paths.items():
        assert raw_node_path is not None
        node_path = Path(raw_node_path).resolve()
        assert node_path.is_file(), f"Node binary not found: {node_path}"
        version_result = subprocess.run(
            [node_path, "--version"],
            check=True,
            capture_output=True,
            text=True,
            timeout=10,
        )
        assert version_result.stdout.strip() == f"v{expected_version}"

        with mock.patch("shutil.which", return_value=str(node_path)):
            if expected_version == "22.12.0":
                with pytest.raises(SystemExit):
                    module._require_supported_node()
            else:
                assert module._require_supported_node() == expected_version

        corepack_path = node_path.parent / "corepack"
        assert corepack_path.is_file(), f"Corepack not found: {corepack_path}"
        env = {
            **os.environ,
            "COREPACK_DEFAULT_TO_LATEST": "0",
            "COREPACK_ENABLE_DOWNLOAD_PROMPT": "0",
            "PATH": f"{node_path.parent}{os.pathsep}{os.environ['PATH']}",
        }
        pnpm_result = subprocess.run(
            [corepack_path, "pnpm", "--version"],
            cwd=root,
            capture_output=True,
            text=True,
            timeout=120,
            env=env,
        )
        output = f"{pnpm_result.stdout}\n{pnpm_result.stderr}"
        if expected_version == "22.12.0":
            assert pnpm_result.returncode != 0
            assert "requires at least Node.js v22.13" in output
        else:
            assert pnpm_result.returncode == 0, output
            assert "11.15.1" in pnpm_result.stdout
