# Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
"""Install the persisted sidebar sort key in combined and split databases."""

import sqlalchemy as sa
from alembic.migration import MigrationContext
from alembic.operations import Operations

SIDEBAR_ORDER_INDEX = "ix_conversations_archived_sidebar_updated"


def ensure_sidebar_order_schema(connection: sa.Connection) -> None:
    """Preserve the previous ordering without rebuilding SQLite conversation rows."""
    inspector = sa.inspect(connection)
    if any(
        index["name"] == SIDEBAR_ORDER_INDEX for index in inspector.get_indexes("conversations")
    ):
        return

    operations = Operations(MigrationContext.configure(connection))
    if not any(
        column["name"] == "sidebar_updated_at" for column in inspector.get_columns("conversations")
    ):
        operations.add_column(
            "conversations",
            sa.Column("sidebar_updated_at", sa.Integer(), nullable=False, server_default="0"),
        )
        if connection.dialect.name == "cockroachdb":
            # Publish the new column before updating it. The column check permits a retry.
            connection.commit()
            connection.execute(sa.text("SET TRANSACTION ISOLATION LEVEL SERIALIZABLE"))
    # The zero default lets SQLite add a non-null column in place. The ORM uses
    # created_at for new rows, and the index marks completion of the backfill.
    connection.execute(
        sa.text(
            "UPDATE conversations SET sidebar_updated_at = updated_at WHERE sidebar_updated_at = 0"
        )
    )
    operations.create_index(
        SIDEBAR_ORDER_INDEX,
        "conversations",
        ["workspace_id", "archived", "sidebar_updated_at", "id"],
    )
