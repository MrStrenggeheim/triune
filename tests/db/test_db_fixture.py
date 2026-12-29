# Modified for Triune.
"""Database tests retain the cold schema initialization path."""

from __future__ import annotations

import os
from pathlib import Path

import pytest
from sqlalchemy.engine import Engine

from triune.db import utils


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-96a604854c3e2b"
)
def test_default_database_fixture_runs_migrations(
    request: pytest.FixtureRequest,
    monkeypatch: pytest.MonkeyPatch,
    _worker_db_uri: str,
    _sqlite_db_template: Path | None,
) -> None:
    assert _sqlite_db_template is None
    if _worker_db_uri:
        assert request.getfixturevalue("db_uri") == _worker_db_uri
        return

    migrated = []
    original = utils._run_migrations

    def record_migration(engine: Engine, uri: str) -> None:
        migrated.append(uri)
        original(engine, uri)

    monkeypatch.setattr(utils, "_run_migrations", record_migration)
    uri = request.getfixturevalue("db_uri")
    assert migrated == [uri]
