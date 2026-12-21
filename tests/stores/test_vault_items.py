# Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
"""Personal vault snapshot and server-encrypted chat rows share one transaction."""

import base64
import os
from uuid import uuid4

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from pydantic import ValidationError
from sqlalchemy import select

from omnigent.db.db_models import SqlConnection, workspace_scope
from omnigent.db.utils import get_or_create_engine
from omnigent.errors import ErrorCode, OmnigentError
from omnigent.server.routes.vault import create_vault_router
from omnigent.server.vault_items import get_item, list_items
from omnigent.stores.credential_store.local_cipher import LocalSecretCipher
from omnigent.stores.credential_store.sqlalchemy_store import CredentialStore
from omnigent.stores.preference_store.sqlalchemy_store import SqlAlchemyPreferenceStore
from omnigent.vault import VAULT_PROVIDER, VaultCopy, VaultEnvelope, VaultSync, VaultWrite


@pytest.fixture
def stores(db_uri):
    vault = SqlAlchemyPreferenceStore(db_uri, authority_id="test-vault")
    credentials = CredentialStore(db_uri, LocalSecretCipher(os.urandom(32)))
    return vault, credentials


def _update(vault, user="alice"):
    record = vault.read_vault(user_id=user)
    return {
        "scope": record.scope,
        "binding": record.binding,
        "expected_revision": record.revision,
        "envelope": VaultEnvelope(
            version=1,
            salt=base64.b64encode(os.urandom(16)).decode(),
            iv=base64.b64encode(os.urandom(12)).decode(),
            ciphertext=base64.b64encode(os.urandom(48)).decode(),
        ).model_dump(),
    }


def _item():
    return {
        "id": str(uuid4()),
        "origin": "https://docs.example.test",
        "username": "private-user",
        "secret": "private-password",
        "name": "private-name",
        "kind": "login",
    }


def test_save_preserve_replace_and_revoke(stores, db_uri, monkeypatch):
    vault, credentials = stores
    item = _item()
    keep = {"id": item["id"], "preserve": True}

    def save(*items):
        operation = VaultWrite(**_update(vault), copies=list(items))
        return vault.write_vault(operation, user_id="alice", credentials=credentials)

    assert save(item) == 1
    binding, revision, choices = list_items(vault, credentials, "alice")
    assert choices == [
        {key: item[key] for key in ("id", "kind", "name", "username")} | {"url": item["origin"]}
    ]
    assert not list_items(vault, credentials, "bob")[2]
    with workspace_scope(17):
        assert not list_items(vault, credentials, "alice")[2]
        with pytest.raises(ValueError):
            get_item(vault, credentials, "alice", binding, revision, item["id"])
    with get_or_create_engine(db_uri).connect() as connection:
        row = connection.execute(
            select(SqlConnection).where(
                SqlConnection.provider == VAULT_PROVIDER, SqlConnection.account_id == item["id"]
            )
        ).one()
        assert row.metadata_json == "{}"
        assert all(
            item[key] not in row.secret_enc for key in ("origin", "username", "name", "secret")
        )

    def unexpected(*args, **kwargs):
        pytest.fail("Preserving an item must not invoke the cipher")

    with monkeypatch.context() as patch:
        patch.setattr(credentials._cipher, "encrypt", unexpected)
        patch.setattr(credentials._cipher, "decrypt", unexpected)
        assert save(keep) == 2
    with pytest.raises(ValueError):
        get_item(vault, credentials, "alice", binding, revision, item["id"])
    assert (
        get_item(vault, credentials, "alice", binding, 2, item["id"])["secret"] == item["secret"]
    )
    assert save(item | {"secret": "replacement"}) == 3
    assert get_item(vault, credentials, "alice", binding, 3, item["id"])["secret"] == "replacement"
    with pytest.raises(OmnigentError):
        save(item, {"id": str(uuid4()), "preserve": True})
    assert get_item(vault, credentials, "alice", binding, 3, item["id"])["secret"] == "replacement"
    restored = _item()
    assert save(restored) == 4
    assert not credentials.get("alice", VAULT_PROVIDER, account_id=item["id"])
    assert save() == 5
    assert not credentials.list_for_user("alice")
    with pytest.raises(OmnigentError) as stale:
        save(keep)
    assert stale.value.code == ErrorCode.CONFLICT
    assert vault.read_vault(user_id="alice").revision == 5


def test_migration_proof_idempotence_and_rollback(stores, tmp_path, monkeypatch, caplog):
    vault, credentials = stores
    item = _item()
    write = _update(vault, None)
    vault.write_vault(VaultWrite(**write), user_id=None)
    owner = vault.identity(None).user_id
    for user in (owner, "bob"):
        credentials.upsert(user, "vault-command", secret={"token": "old"}, metadata={})
    origin = "https://preview.example.test"
    proof = tmp_path / "owner.key"
    proof.write_text("ae" * 32 + "\n")
    monkeypatch.setenv("PREVIEW_ORIGIN", origin)
    monkeypatch.setenv("OMNIGENT_WS_ALLOWED_ORIGINS", origin)
    monkeypatch.delenv("TRIUNE_VAULT_OWNER_FILE", raising=False)
    app = FastAPI()
    app.include_router(create_vault_router(vault, None, credentials))
    body = {key: write[key] for key in ("scope", "binding")} | {
        "expected_revision": 1,
        "copies": [item],
    }
    with TestClient(app) as client:
        assert client.get("/vault").headers["X-Triune-Vault-Sync"] == "disabled"
        assert client.post("/vault/sync", json=body).status_code == 503
        monkeypatch.setenv("TRIUNE_VAULT_OWNER_FILE", str(proof))
        assert client.post("/vault/sync", json=body).status_code == 403
        client.headers.update(
            {"Origin": origin, "Sec-Fetch-Site": "same-origin", "X-Triune-Vault-Owner": "ae" * 32}
        )
        assert client.get("/vault").headers["X-Triune-Vault-Sync"] == "required"
        invalid = client.post("/vault/sync", json=body | {"copies": [item, item]})
        assert invalid.status_code == 422 and item["secret"] not in invalid.text

        def fail(*args, **kwargs):
            raise RuntimeError(item["secret"])

        with monkeypatch.context() as patch:
            patch.setattr(credentials._cipher, "encrypt", fail)
            failed = client.post("/vault/sync", json=body)
            assert failed.status_code == 503 and item["secret"] not in failed.text
            assert item["secret"] not in caplog.text
        assert credentials.get(owner, "vault-command")
        assert client.post("/vault/sync", json=body).json() == {"revision": 1}
        assert not credentials.get(owner, "vault-command")
        assert credentials.get("bob", "vault-command")
        snapshot = client.get("/vault")
        assert snapshot.headers["X-Triune-Vault-Sync"] == "ready"
        assert "copies" not in snapshot.json() and item["secret"] not in snapshot.text
        assert client.post("/vault/sync", json=body | {"copies": []}).json() == {"revision": 1}
        assert (
            get_item(vault, credentials, None, body["binding"], 1, item["id"])["secret"]
            == item["secret"]
        )
        assert client.put("/vault", json=_update(vault, None) | {"copies": []}).json() == {
            "revision": 2
        }
        with pytest.raises(OmnigentError):
            vault.write_vault(VaultSync(**body), user_id=None, credentials=credentials)
        assert not list_items(vault, credentials, None)[2]


@pytest.mark.parametrize(
    "origin",
    [
        "http://docs.example.test",
        "https://docs.example.test:443",
        "https://user@docs.example.test",
        "https://docs.example.test/",
        "https://*.example.test",
        "https://127.0.0.1",
    ],
)
def test_only_exact_https_origins(origin):
    with pytest.raises(ValidationError):
        VaultCopy.model_validate(_item() | {"origin": origin})
