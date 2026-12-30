# Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
"""Allow MySQL messages, search text and durable queues larger than 65,535 bytes.

MySQL may copy each table and block writes. Schedule the upgrade accordingly.
"""

from alembic import op

from triune.db.message_text import ensure_message_text_capacity

revision = "mt1a2b3c4d5e"
down_revision = "ab6b7c8d9e0f"
branch_labels = None
depends_on = None


def upgrade() -> None:
    ensure_message_text_capacity(op.get_bind(), include_queue=True)


def downgrade() -> None:
    # Older readers accept LONGTEXT. Narrowing could truncate persisted messages.
    pass
