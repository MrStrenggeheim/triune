"""Audit status must account for native source paths and every enabled default."""

import hashlib
import sys
from pathlib import Path

import pytest

import dev.test_audit as audit

MARKER = "TRIUNE-FULL-AUDIT-" + "0" * 14


@pytest.mark.parametrize(
    ("name", "registration"),
    [
        ("MenuTests.swift", 'try XCTSkipIf(true, "{}")'),
        ("MenuTest.kt", '@Ignore("{}")'),
        ("triune_cmd.rs", '#[ignore = "{}"]'),
    ],
)
def test_native_inventory_tracks_renames(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, name: str, registration: str
) -> None:
    path = tmp_path / "native" / name
    path.parent.mkdir()
    source = registration.format(MARKER) + "\n"
    path.write_text(source)
    monkeypatch.setattr(audit, "__file__", str(tmp_path / "dev/test_audit.py"))
    monkeypatch.setattr(sys, "argv", ["test_audit.py", "status"])
    monkeypatch.setattr(audit, "DEFAULT_ENABLED", frozenset())
    row = f"native/{name}\t{MARKER}\n"
    monkeypatch.setattr(audit, "INVENTORY", hashlib.sha256(row.encode()).hexdigest())
    # An unstaged move leaves the old path cached and the new path untracked.
    paths = f"native/{name}\0{name}\0".encode()
    monkeypatch.setattr(audit.subprocess, "check_output", lambda *args, **kwargs: paths)
    audit.main()
    assert path.read_text() == source

    renamed = path.rename(tmp_path / name)
    with pytest.raises(SystemExit, match="Audit inventory mismatch: 1 markers"):
        audit.main()
    assert renamed.read_text() == source


def test_missing_default_is_reported_even_when_digest_changes(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(sys, "argv", ["test_audit.py", "status"])
    monkeypatch.setattr(audit, "DEFAULT_ENABLED", frozenset({MARKER}))
    monkeypatch.setattr(audit.subprocess, "check_output", lambda *args, **kwargs: b"")
    with pytest.raises(SystemExit, match=f"Unknown default-enabled markers: .*{MARKER}"):
        audit.main()
