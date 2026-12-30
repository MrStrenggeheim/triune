# Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
"""Large messages and saved queues survive MySQL upgrades and rollback."""

import json

import pytest
import sqlalchemy as sa
from alembic import command
from sqlalchemy.dialects import mysql, postgresql, sqlite

from triune.db.db_models import SqlConversationItem, queue_table
from triune.db.utils import (
    _build_alembic_config,
    _ensure_conversation_tables,
    get_or_create_engine,
)
from triune.entities import MessageData, NewConversationItem
from triune.server.message_queue_store import MessageQueueStore
from triune.stores.conversation_store.sqlalchemy_store import SqlAlchemyConversationStore

_PRIOR = "ab6b7c8d9e0f"
_ITEMS = SqlConversationItem.__table__


def test_message_text_capacity_is_mysql_specific() -> None:
    for column in (_ITEMS.c.data, _ITEMS.c.search_text, queue_table.c.payload):
        assert not column.nullable
        assert column.type.compile(dialect=mysql.dialect()) == "LONGTEXT"
        assert column.type.compile(dialect=postgresql.dialect()) == "TEXT"
        assert column.type.compile(dialect=sqlite.dialect()) == "TEXT"


def test_large_message_and_queue_round_trip(db_uri: str) -> None:
    store = SqlAlchemyConversationStore(db_uri)
    conversation = store.create_conversation()
    body = "界" * 128_001
    content = [{"type": "input_text", "text": body}]
    item = NewConversationItem(
        type="message", response_id="turn", data=MessageData(role="user", content=content)
    )
    saved = store.append(conversation.id, [item])[0]
    assert store.get_item(conversation.id, saved.id) == saved
    with get_or_create_engine(db_uri).connect() as connection:
        assert connection.scalar(sa.select(_ITEMS.c.search_text)) == body
    queue = MessageQueueStore(store)
    draft = {"stableId": saved.id, "text": body}
    queue.mutate(conversation.id, "enqueue", lambda state, _: state["messages"].append(draft))
    assert queue.read(conversation.id)["messages"] == [draft]


def test_mysql_message_upgrade_resumes_after_split_table_repair(db_uri: str) -> None:
    engine = get_or_create_engine(db_uri)
    if engine.dialect.name != "mysql":
        pytest.skip("requires TRIUNE_TEST_DB_URI pointing to MySQL")

    config = _build_alembic_config(db_uri)
    store = SqlAlchemyConversationStore(db_uri)
    session_id = store.create_conversation().id
    with engine.begin() as connection:
        config.attributes["connection"] = connection
        command.downgrade(config, _PRIOR)
        # A split store can have nullable search text and a column-specific collation.
        connection.exec_driver_sql(
            "ALTER TABLE conversation_items MODIFY data TEXT NOT NULL, "
            "MODIFY search_text TEXT COLLATE utf8mb4_bin NULL COMMENT 'custom search'"
        )
        connection.exec_driver_sql(
            "ALTER TABLE triune_message_queues MODIFY payload TEXT NOT NULL"
        )
        connection.execute(
            _ITEMS.insert().values(
                conversation_id=session_id,
                id="a" * 32,
                response_id="turn",
                created_at=1,
                position=1,
                type=1,
                data='{"text":"界"}',
                search_text=None,
            )
        )
        connection.execute(
            queue_table.insert().values(
                workspace_id=0, conversation_id=session_id, payload='{"messages":["界"]}'
            )
        )
        original_item = connection.execute(_ITEMS.select()).one()
        original_queue = connection.execute(queue_table.select()).one()

    _ensure_conversation_tables(engine)
    inspector = sa.inspect(engine)
    columns = {col["name"]: col for col in inspector.get_columns(_ITEMS.name)}
    assert isinstance(columns["data"]["type"], mysql.LONGTEXT)
    assert not columns["data"]["nullable"]
    search = columns["search_text"]
    assert isinstance(search["type"], mysql.LONGTEXT)
    assert search["type"].collation == "utf8mb4_bin"
    assert search["nullable"] and search["comment"] == "custom search"
    queue_columns = {col["name"]: col["type"] for col in inspector.get_columns(queue_table.name)}
    assert isinstance(queue_columns["payload"], mysql.TEXT)

    # MySQL commits DDL per table. Resume with only the metadata queue left to widen.
    with engine.begin() as connection:
        config.attributes["connection"] = connection
        command.upgrade(config, "head")
        assert connection.execute(_ITEMS.select()).one() == original_item
        assert connection.execute(queue_table.select()).one() == original_queue
        payload = json.dumps({"messages": ["x" * 128_001]})
        connection.execute(queue_table.update().values(payload=payload))
        connection.execute(_ITEMS.update().values(data=payload, search_text=payload))
        command.downgrade(config, _PRIOR)
        assert connection.scalar(sa.select(queue_table.c.payload)) == payload
        assert connection.execute(sa.select(_ITEMS.c.data, _ITEMS.c.search_text)).one() == (
            payload,
            payload,
        )
        command.upgrade(config, "head")
        connection.exec_driver_sql(
            "ALTER TABLE conversation_items MODIFY search_text LONGTEXT NOT NULL"
        )
