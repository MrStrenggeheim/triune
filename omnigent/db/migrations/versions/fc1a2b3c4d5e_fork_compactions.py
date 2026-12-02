# Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
"""Persist fork compaction requests and their replay baselines."""

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects.mysql import LONGTEXT

from omnigent.db.db_models import Uuid16

revision = "fc1a2b3c4d5e"
down_revision = "pq1a2b3c4d5e"
branch_labels = None
depends_on = None
_TABLE = "fork_compactions"


def upgrade() -> None:
    if sa.inspect(op.get_bind()).has_table(_TABLE):
        return
    op.create_table(
        _TABLE,
        sa.Column("workspace_id", sa.BigInteger(), nullable=False),
        sa.Column("conversation_id", Uuid16(), nullable=False),
        sa.Column("request_id", Uuid16(), nullable=False),
        sa.Column("boundary_item_id", Uuid16(), nullable=False),
        sa.Column("prefix_digest", sa.String(64), nullable=False),
        sa.Column("replay_format", sa.String(128), nullable=False),
        sa.Column("result", sa.Text().with_variant(LONGTEXT(), "mysql"), nullable=True),
        sa.PrimaryKeyConstraint("workspace_id", "conversation_id", "request_id"),
    )


def downgrade() -> None:
    connection = op.get_bind()
    # SQLite may have dropped the table before a later downgrade step failed.
    if not sa.inspect(connection).has_table(_TABLE):
        return
    if connection.scalar(sa.text("SELECT 1 FROM fork_compactions LIMIT 1")):
        raise RuntimeError("Preserve fork compaction receipts before downgrading this schema")
    op.drop_table(_TABLE)
