# Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
"""Test the deferral policy without invoking apt or changing host state."""

import runpy
from pathlib import Path

import pytest

SOURCE = Path(__file__).resolve().parents[2] / "deploy/local/security_upgrade_window.py"
GUARD = runpy.run_path(str(SOURCE))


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
