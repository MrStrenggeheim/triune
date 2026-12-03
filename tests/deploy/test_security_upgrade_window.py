# Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
"""Test the deferral policy without invoking apt or changing host state."""

import os
import runpy
import subprocess
from pathlib import Path
from types import SimpleNamespace

import pytest

SOURCE = Path(__file__).resolve().parents[2] / "deploy/local/security_upgrade_window.py"
GUARD = runpy.run_path(str(SOURCE))


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-08fa8ed98d3475"
)
def test_first_deferral_persists_across_retries_and_expires(tmp_path):
    decide = GUARD["should_install"]
    active = GUARD["ACTIVE"]
    uncertain = GUARD["RETRY"]
    duration = GUARD["DEADLINE_SECONDS"]
    marker = tmp_path / "policy" / "deferral"

    assert not decide(uncertain, marker, 99)
    assert not marker.exists()
    assert not decide(active, marker, 100)
    assert not decide(active, marker, 100 + duration - 1)
    assert marker.read_text() == "100\n"
    assert decide(active, marker, 100 + duration)
    assert not decide(uncertain, marker, 100 + duration)
    assert decide(0, marker, 101)


def test_busy_first_page_does_not_mask_unverified_remainder():
    pages = iter(
        [
            {
                "data": [{"status": "running", "pending_elicitations_count": 0}],
                "has_more": True,
                "last_id": "first",
            },
            {"data": [{"status": "unknown", "pending_elicitations_count": 0}], "has_more": False},
        ]
    )
    with pytest.raises(ValueError, match="Unknown session activity"):
        GUARD["has_active_sessions"](lambda _params: next(pages))


@pytest.mark.parametrize(
    ("probe", "age", "apt_code", "stamp_advances", "expected", "marker_retained"),
    [
        (76, 72 * 3600 - 1, None, False, 75, True),
        (75, 72 * 3600, None, False, 75, True),
        (76, 72 * 3600, 0, True, 0, False),
        (76, 72 * 3600, 0, False, 0, True),
        (76, 72 * 3600, 100, False, 100, True),
        (0, 1, 0, True, 0, False),
    ],
)
def test_security_wrapper_resets_only_after_apt_advances_its_stamp(
    tmp_path, monkeypatch, probe, age, apt_code, stamp_advances, expected, marker_retained
):
    marker = tmp_path / "first-deferral"
    marker.write_text("100\n")
    stamp = tmp_path / "upgrade-stamp"
    stamp.touch()
    os.utime(stamp, (1, 1))
    calls = []

    def run(command, *, check, timeout=None):
        assert not check
        calls.append(command)
        if timeout is not None:
            assert timeout == 120
            assert command[:5] == ["/usr/sbin/runuser", "-u", "agent", "--", "/usr/bin/env"]
            assert command[-1] == "--check"
            return SimpleNamespace(returncode=probe)
        assert apt_code is not None
        assert command == ("/usr/lib/apt/apt.systemd.daily", "install")
        if stamp_advances:
            stamp.touch()
        return SimpleNamespace(returncode=apt_code)

    wrapper = GUARD["run_upgrade"]
    monkeypatch.setitem(wrapper.__globals__, "STATE_FILE", marker)
    monkeypatch.setitem(wrapper.__globals__, "APT_UPGRADE_STAMP", stamp)
    monkeypatch.setitem(
        wrapper.__globals__,
        "subprocess",
        SimpleNamespace(run=run, TimeoutExpired=subprocess.TimeoutExpired),
    )
    monkeypatch.setitem(wrapper.__globals__, "time", SimpleNamespace(time=lambda: 100 + age))
    assert wrapper() == expected
    assert len(calls) == (1 if apt_code is None else 2)
    assert marker.exists() == marker_retained
