# Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
"""Verify sidebar-order adoption for existing SQLite databases."""

from pathlib import Path

import pytest
import sqlalchemy as sa
from alembic import command
from alembic.config import Config

import omnigent.db
from omnigent.db.sidebar_order import SIDEBAR_ORDER_INDEX
from omnigent.db.utils import get_or_create_conversation_engine


@pytest.mark.parametrize("split", [False, True])
def test_migration_seeds_sidebar_order_from_existing_updated_at(
    tmp_path: Path, split: bool
) -> None:
    uri = f"sqlite:///{tmp_path / 'chat.db'}"
    config = Config()
    config.set_main_option(
        "script_location", str(Path(omnigent.db.__file__).parent / "migrations")
    )
    config.set_main_option("sqlalchemy.url", uri)
    command.upgrade(config, "ab3b4c5d6e7f")
    engine = sa.create_engine(uri)
    try:
        with engine.begin() as connection:
            connection.execute(
                sa.text(
                    "INSERT INTO conversations (id, root_conversation_id, created_at, updated_at) "
                    "VALUES (:id, :id, 100, 300)"
                ),
                {"id": bytes.fromhex("a" * 32)},
            )
        if split:
            get_or_create_conversation_engine(uri)
        else:
            command.upgrade(config, "head")
        with engine.connect() as connection:
            result = connection.execute(sa.text("SELECT sidebar_updated_at FROM conversations"))
            assert result.scalar_one() == 300
        inspector = sa.inspect(engine)
        assert any(
            index["name"] == SIDEBAR_ORDER_INDEX
            for index in inspector.get_indexes("conversations")
        )
        column = next(
            column
            for column in inspector.get_columns("conversations")
            if column["name"] == "sidebar_updated_at"
        )
        assert not column["nullable"]
    finally:
        engine.dispose()
