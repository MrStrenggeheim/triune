# Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
"""Persist scheduled workspace roots and missed-run choices."""

import sqlalchemy as sa
from alembic import op

revision = "ab5b6c7d8e9f"
down_revision = "ab4b5c6d7e8f"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column("scheduled_tasks", sa.Column("additional_workspace_roots", sa.Text()))
    op.add_column("scheduled_tasks", sa.Column("catch_up_seconds", sa.Integer()))


def downgrade() -> None:
    if op.get_bind().scalar(
        sa.text("SELECT 1 FROM scheduled_task_runs WHERE lease_expires_at IS NOT NULL LIMIT 1")
    ):
        raise RuntimeError("Drain automation startups before downgrading.")
    if op.get_bind().scalar(
        sa.text(
            "SELECT 1 FROM scheduled_tasks WHERE additional_workspace_roots IS NOT NULL "
            "OR catch_up_seconds IS NOT NULL LIMIT 1"
        )
    ):
        raise RuntimeError(
            "Clear saved automation directories and catch-up windows before downgrading."
        )
    with op.batch_alter_table("scheduled_tasks") as batch:
        batch.drop_column("catch_up_seconds")
        batch.drop_column("additional_workspace_roots")
