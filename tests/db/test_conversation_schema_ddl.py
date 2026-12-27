# Modified for Triune.
"""Dialect-specific DDL checks for split conversation databases."""

from __future__ import annotations

import os
from collections.abc import Callable
from contextlib import nullcontext
from typing import cast
from unittest.mock import patch

import pytest
from sqlalchemy import Engine, ExecutableDDLElement, create_mock_engine

from omnigent.db.db_models import ConversationBase
from omnigent.db.sidebar_order import SIDEBAR_ORDER_INDEX
from omnigent.db.utils import _ensure_conversation_tables

_TITLE_INDEX = "ix_conversations_title_trgm"


def _capture_ddl(
    database_url: str,
    create_schema: Callable[[Engine], None],
) -> list[str]:
    statements: list[str] = []

    def record(statement: ExecutableDDLElement, *args: object, **kwargs: object) -> None:
        del args, kwargs
        statements.append(str(statement.compile(dialect=engine.dialect)))

    engine = create_mock_engine(database_url, record)
    # SQLAlchemy's DDL recorder has no transaction context.
    with patch.object(engine, "begin", create=True, return_value=nullcontext(engine)):
        create_schema(cast(Engine, engine))
    return statements


def _create_metadata(engine: Engine) -> None:
    ConversationBase.metadata.create_all(bind=engine, checkfirst=True)


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-2049bce7717432"
)
def test_title_trigram_metadata_index_skipped_on_postgres() -> None:
    postgres_ddl = _capture_ddl("postgresql+psycopg://", _create_metadata)

    assert not any(_TITLE_INDEX in statement for statement in postgres_ddl)


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-cd4aa418488021"
)
def test_title_trigram_metadata_index_created_on_cockroachdb() -> None:
    # The cockroachdb dialect plugin ships in the optional `cockroachdb`
    # extra; lanes without it (postgres/mysql/misc) skip this half while the
    # stores-crdb lane asserts the index is emitted.
    pytest.importorskip("sqlalchemy_cockroachdb")

    cockroachdb_ddl = _capture_ddl("cockroachdb+psycopg://", _create_metadata)

    assert any(
        _TITLE_INDEX in statement and "gin_trgm_ops" in statement for statement in cockroachdb_ddl
    )


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-a2699e7d5b39cf"
)
def test_postgres_split_schema_does_not_require_pg_trgm() -> None:
    # Reflect the index that create_all emits for a fresh split database.
    with patch("sqlalchemy.inspect") as inspect:
        inspect.return_value.get_indexes.return_value = [{"name": SIDEBAR_ORDER_INDEX}]
        statements = _capture_ddl("postgresql+psycopg://", _ensure_conversation_tables)

    assert any("CREATE TABLE conversations" in statement for statement in statements)
    assert any(SIDEBAR_ORDER_INDEX in statement for statement in statements)
    assert not any("gin_trgm_ops" in statement for statement in statements)
