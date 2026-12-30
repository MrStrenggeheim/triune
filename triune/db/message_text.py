# Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
"""Keep full message bodies searchable in combined and split MySQL databases."""

import sqlalchemy as sa
from sqlalchemy.dialects import mysql


def ensure_message_text_capacity(connection: sa.Connection, *, include_queue: bool) -> None:
    """Widen legacy TEXT columns once, even after a partially committed MySQL migration."""
    if connection.dialect.name != "mysql":
        return

    tables: dict[str, tuple[str, ...]] = {"conversation_items": ("data", "search_text")}
    if include_queue:
        tables["triune_message_queues"] = ("payload",)

    # Leave opaque, generated, invisible and defaulted custom columns to their owner.
    legacy = sa.text(
        "SELECT COLUMN_NAME, IS_NULLABLE, CHARACTER_SET_NAME, COLLATION_NAME, COLUMN_COMMENT "
        "FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = :table "
        "AND DATA_TYPE IN ('tinytext', 'text', 'mediumtext') "
        "AND COLUMN_DEFAULT IS NULL AND EXTRA = ''"
    )
    for table, names in tables.items():
        changes = []
        rows = connection.execute(legacy, {"table": table})
        for name, nullable, charset, collation, comment in rows:
            if name not in names:
                continue
            widened = sa.Column(
                name,
                mysql.LONGTEXT(charset=charset, collation=collation),
                nullable=nullable == "YES",
                comment=comment or None,
            )
            definition = sa.schema.CreateColumn(widened).compile(dialect=connection.dialect)
            changes.append(f"MODIFY COLUMN {definition}")
        if changes:
            # Changing type can copy the table. Combine both item columns in one ALTER.
            connection.exec_driver_sql(f"ALTER TABLE `{table}` {', '.join(changes)}")
