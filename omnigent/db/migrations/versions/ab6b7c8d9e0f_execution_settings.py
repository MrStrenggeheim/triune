# Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
"""Persist sparse task overrides and the confirmed permission scope."""

import sqlalchemy as sa
from alembic import op

revision = "ab6b7c8d9e0f"
down_revision = "ab5b6c7d8e9f"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column("scheduled_tasks", sa.Column("execution_settings", sa.Text()))


def downgrade() -> None:
    if op.get_bind().scalar(
        sa.text("SELECT 1 FROM scheduled_tasks WHERE execution_settings IS NOT NULL LIMIT 1")
    ):
        raise RuntimeError("Clear saved execution settings before downgrading.")
    with op.batch_alter_table("scheduled_tasks") as batch:
        batch.drop_column("execution_settings")
