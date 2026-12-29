# Modified for Triune.
"""Tests for the conversation_items PK-widening migration (y1a2b3c4d5e6)."""

from __future__ import annotations

import os
from pathlib import Path

import pytest
import sqlalchemy as sa
from alembic import command
from sqlalchemy.engine import Engine

from triune.db.utils import (
    _build_alembic_config,
    clear_engine_cache,
    get_or_create_engine,
)

_TABLE = "conversation_items"
# z8a2b3c4d5e6 later widened the PK again with created_at (partition-ready).
_HEAD_PK = ["workspace_id", "conversation_id", "id", "created_at"]
_PRIOR_PK = ["workspace_id", "id"]


def _pk(engine: Engine) -> list[str]:
    return sa.inspect(engine).get_pk_constraint(_TABLE)["constrained_columns"]


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-86220c46781809"
)
def test_head_widens_conversation_items_pk(tmp_path: Path) -> None:
    """At head the PK is ``(workspace_id, conversation_id, id, created_at)``."""
    uri = f"sqlite:///{tmp_path / 'head.db'}"
    engine = get_or_create_engine(uri)
    try:
        assert _pk(engine) == _HEAD_PK
    finally:
        engine.dispose()
        clear_engine_cache()


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-7749eed0ba3644"
)
def test_downgrade_restores_prior_conversation_items_pk(tmp_path: Path) -> None:
    """Downgrading one step drops conversation_id back out of the PK."""
    uri = f"sqlite:///{tmp_path / 'downgrade.db'}"
    engine = get_or_create_engine(uri)
    try:
        assert _pk(engine) == _HEAD_PK

        config = _build_alembic_config(uri)
        with engine.begin() as conn:
            config.attributes["connection"] = conn
            command.downgrade(config, "x1a2b3c4d5e6")

        assert _pk(engine) == _PRIOR_PK
    finally:
        engine.dispose()
        clear_engine_cache()


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-d5b35639a75e5c"
)
def test_items_round_trip_via_store(tmp_path: Path) -> None:
    """Append + list still works with conversation_id in the PK."""
    from triune.entities.conversation import MessageData, NewConversationItem
    from triune.stores.conversation_store.sqlalchemy_store import (
        SqlAlchemyConversationStore,
    )

    uri = f"sqlite:///{tmp_path / 'roundtrip.db'}"
    engine = get_or_create_engine(uri)
    try:
        store = SqlAlchemyConversationStore(str(engine.url))
        conv = store.create_conversation()
        store.append(
            conv.id,
            [
                NewConversationItem(
                    type="message",
                    response_id="resp_1",
                    data=MessageData(
                        role="user",
                        content=[{"type": "input_text", "text": "hi"}],
                    ),
                )
            ],
        )
        items = store.list_items(conv.id).data
        assert [i.type for i in items] == ["message"]
    finally:
        engine.dispose()
        clear_engine_cache()
