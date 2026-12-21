# Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
"""Persist final-answer ordering for the sidebar."""

from alembic import op

from omnigent.db.sidebar_order import SIDEBAR_ORDER_INDEX, ensure_sidebar_order_schema

revision = "ab4b5c6d7e8f"
down_revision = "ab3b4c5d6e7f"
branch_labels = None
depends_on = None


def upgrade() -> None:
    ensure_sidebar_order_schema(op.get_bind())


def downgrade() -> None:
    op.drop_index(SIDEBAR_ORDER_INDEX, table_name="conversations")
    with op.batch_alter_table("conversations") as batch:
        batch.drop_column("sidebar_updated_at")
