# Modified for Triune.
"""External web UI paths and server-only distribution builds."""

import os
import subprocess
import sys
from pathlib import Path

import pytest

_ROOT = Path(__file__).resolve().parents[2]


def _make_spa(root: Path, *, asset_bytes: int = 32) -> Path:
    spa = root / "web-ui"
    (spa / "assets").mkdir(parents=True)
    (spa / "index.html").write_text("<!doctype html><title>triune</title>")
    (spa / "assets" / "index-abc123.js").write_bytes(b"x" * asset_bytes)
    return spa


def test_server_honours_web_ui_dist_env(tmp_path: Path) -> None:
    """The server reads the external asset path at import time."""
    spa = _make_spa(tmp_path)
    code = "import triune.server.app as m; print(m._WEB_UI_DIST)"
    out = subprocess.run(
        [sys.executable, "-c", code],
        capture_output=True,
        text=True,
        cwd=_ROOT,
        env={"PATH": "/usr/bin:/bin", "TRIUNE_WEB_UI_DIST": str(spa)},
        check=True,
    )
    assert out.stdout.strip() == str(spa)


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-2d5bb0b7fec7d4"
)
def test_setup_py_honours_the_web_ui_opt_out() -> None:
    """Container builds can supply the web bundle separately."""
    source = (_ROOT / "setup.py").read_text()
    assert 'os.environ.get("TRIUNE_SKIP_WEB_UI") == "true"' in source
