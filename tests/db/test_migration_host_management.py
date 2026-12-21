# Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
"""Verify host management on a migrated and a fresh SQLite database."""

from pathlib import Path
from uuid import uuid4

import pytest
import sqlalchemy as sa
from alembic import command

from omnigent.db.db_models import CompressedText, SqlHost
from omnigent.db.utils import _build_alembic_config, get_or_create_engine, now_epoch
from omnigent.stores.host_store import HostRegistrationRemovedError, HostStore, host_is_live

_PREVIOUS_REVISION = "fc1a2b3c4d5e"


@pytest.mark.parametrize("retained_database", [False, True])
def test_host_management_schema(tmp_path: Path, retained_database: bool) -> None:
    uri = f"sqlite:///{tmp_path / 'host-management.db'}"
    host_id = uuid4().hex
    active_id = uuid4().hex
    last_seen = now_epoch()
    if retained_database:
        config = _build_alembic_config(uri)
        command.upgrade(config, _PREVIOUS_REVISION)
        engine = sa.create_engine(uri)
        name_column = next(
            c for c in sa.inspect(engine).get_columns("hosts") if c["name"] == "name"
        )
        assert not name_column["nullable"]
        with engine.begin() as conn:
            conn.execute(
                sa.text(
                    "INSERT INTO hosts (workspace_id, host_id, user_id, name, status, "
                    "created_at, updated_at, configured_harnesses) "
                    "VALUES (0, :host_id, 'alice', :name, :status, 1, :last_seen, :harnesses)"
                ).bindparams(sa.bindparam("harnesses", type_=CompressedText())),
                [
                    {
                        "host_id": bytes.fromhex(host_id),
                        "name": "laptop",
                        "status": 2,
                        "last_seen": 2,
                        "harnesses": '{"codex":false}',
                    },
                    {
                        "host_id": bytes.fromhex(active_id),
                        "name": "desktop",
                        "status": 1,
                        "last_seen": last_seen,
                        "harnesses": '{"codex":true}',
                    },
                ],
            )
        engine.dispose()

    store = HostStore(uri)
    if not retained_database:
        store.upsert_on_connect(host_id, "laptop", "alice")
        store.upsert_on_connect(active_id, "desktop", "alice")
        store.set_offline(host_id)

    active = store.get_host(active_id)
    host = store.get_host(host_id)
    assert host is not None and active is not None
    assert host.name == "laptop" and host.display_name is None and host.status == "offline"
    assert active.name == "desktop" and active.display_name is None and host_is_live(active)
    assert host.version is host.os is host.arch is None
    assert active.version is active.os is active.arch is None
    if retained_database:
        assert (host.created_at, host.updated_at) == (1, 2)
        assert (active.created_at, active.updated_at) == (1, last_seen)
        assert host.configured_harnesses == {"codex": False}
        assert active.configured_harnesses == {"codex": True}

    engine = get_or_create_engine(uri)
    with pytest.raises(sa.exc.IntegrityError, match="ck_hosts_name_or_removed_personal"):
        with engine.begin() as conn:
            conn.execute(sa.update(SqlHost).where(SqlHost.host_id == active_id).values(name=None))

    renamed = store.rename_personal_host(host_id, "alice", "Work laptop")
    assert renamed.display_name == "Work laptop"
    rotated = store.upsert_on_connect(uuid4().hex, "laptop", "alice")
    assert rotated.display_name == "Work laptop"
    store.set_offline(rotated.host_id)
    store.remove_personal_host(rotated.host_id, "alice", is_connected=lambda: False)
    with pytest.raises(HostRegistrationRemovedError):
        store.upsert_on_connect(rotated.host_id, "other-name", "alice", allow_host_id_reown=True)
    readded = store.upsert_on_connect(uuid4().hex, "laptop", "alice")
    assert readded.name == "laptop" and readded.display_name is None

    with engine.begin() as conn:
        config = _build_alembic_config(uri)
        config.attributes["connection"] = conn
        with pytest.raises(RuntimeError, match="allow removed hosts to register"):
            command.downgrade(config, _PREVIOUS_REVISION)
