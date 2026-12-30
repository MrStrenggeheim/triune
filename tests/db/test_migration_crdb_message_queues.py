"""Regression coverage for CockroachDB bootstraps stamped without message queues.

SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
"""

import pytest
import sqlalchemy as sa
from packaging.version import Version

from triune.db import cockroachdb, utils
from triune.db.db_models import SqlConversationMetadata, queue_table


def test_crdb_repairs_missing_queue_at_head_and_preserves_tenants(db_uri: str) -> None:
    engine = utils.get_or_create_engine(db_uri)
    if not utils.is_cockroachdb(engine.dialect.name):
        pytest.skip("requires TRIUNE_TEST_DB_URI pointing to CockroachDB")

    head = utils._get_head_db_revision(db_uri)
    before = set(sa.inspect(engine).get_table_names())
    assert queue_table.name in before
    version = cockroachdb._crdb_server_version(engine)
    # Reproduce the legacy bootstrap on the empty worker database.
    with engine.connect() as connection:
        cockroachdb._prepare_crdb_schema_transaction(connection, version)
        queue_table.drop(connection)
        connection.commit()

    conversation_id = "ab" * 16
    with engine.begin() as connection:
        connection.execute(
            sa.insert(SqlConversationMetadata),
            [{"workspace_id": workspace, "id": conversation_id} for workspace in (1, 2)],
        )
    utils._initialize_or_verify_schema(engine, db_uri)
    inspector = sa.inspect(engine)
    assert set(inspector.get_table_names()) == before
    assert inspector.get_pk_constraint(queue_table.name)["constrained_columns"] == [
        "workspace_id",
        "conversation_id",
    ]
    saved = [
        {"workspace_id": workspace, "conversation_id": conversation_id, "payload": payload}
        for workspace, payload in ((1, '{"messages": []}'), (2, '{"inflight": "turn"}'))
    ]
    queues = queue_table.select().order_by(queue_table.c.workspace_id)
    with engine.begin() as connection:
        assert connection.execute(queues).all() == []
        connection.execute(queue_table.insert(), saved)

    for _ in range(2):
        engine.dispose()
        utils._initialize_or_verify_schema(engine, db_uri)
        assert utils._get_current_db_revision(engine) == head
        with engine.connect() as connection:
            assert connection.execute(queues).mappings().all() == saved

    with engine.begin() as connection:
        connection.execute(
            sa.delete(SqlConversationMetadata).where(SqlConversationMetadata.workspace_id == 1)
        )
        assert connection.execute(queues).mappings().all() == saved[1:]


def test_crdb_rejects_queue_without_cascade_preserving_payload() -> None:
    engine = sa.create_engine("sqlite://")
    with engine.begin() as connection:
        connection.exec_driver_sql(
            "CREATE TABLE triune_message_queues (workspace_id BIGINT NOT NULL, "
            "conversation_id BLOB NOT NULL, payload TEXT NOT NULL, "
            "PRIMARY KEY (workspace_id, conversation_id))"
        )
        connection.execute(
            queue_table.insert().values(workspace_id=1, conversation_id="ab" * 16, payload="saved")
        )
    with pytest.raises(RuntimeError, match=r"cascading .*triune_message_queues"):
        cockroachdb._ensure_crdb_message_queue(engine, Version("25.4.5"))
    with engine.connect() as connection:
        assert connection.scalar(sa.select(queue_table.c.payload)) == "saved"
