# Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
"""Persist host display names and retired personal host IDs."""

import sqlalchemy as sa
from alembic import op

revision = "ab3b4c5d6e7f"
down_revision = "fc1a2b3c4d5e"
branch_labels = None
depends_on = None

_HOST_METADATA_COLUMNS = ("display_name", "version", "os", "arch")
_NAME_CHECK = "ck_hosts_name_or_removed_personal"


def upgrade() -> None:
    with op.batch_alter_table("hosts") as batch:
        for column in _HOST_METADATA_COLUMNS:
            batch.add_column(sa.Column(column, sa.String(64), nullable=True))
        batch.alter_column("name", existing_type=sa.String(64), nullable=True)
        batch.create_check_constraint(
            _NAME_CHECK,
            "name IS NOT NULL OR (deleted_at IS NOT NULL AND sandbox_provider IS NULL)",
        )


def downgrade() -> None:
    if op.get_bind().scalar(sa.text("SELECT 1 FROM hosts WHERE name IS NULL LIMIT 1")):
        raise RuntimeError("Downgrading would allow removed hosts to register again")
    with op.batch_alter_table("hosts") as batch:
        batch.drop_constraint(_NAME_CHECK, type_="check")
        batch.alter_column("name", existing_type=sa.String(64), nullable=False)
        for column in _HOST_METADATA_COLUMNS:
            batch.drop_column(column)
