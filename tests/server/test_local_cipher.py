"""Use disposable random fixture material only, without deployment credentials."""

import os
from pathlib import Path

import pytest

from omnigent.stores.credential_store.local_cipher import LOCAL_KEY_FILE, LocalSecretCipher
from omnigent.stores.credential_store.secret_cipher import (
    CREDENTIAL_CIPHER_ENV_VAR,
    CREDENTIAL_KMS_KEY_ENV_VAR,
    build_secret_cipher,
)
from omnigent.stores.credential_store.sqlalchemy_store import CredentialStore
from omnigent.stores.credential_store.vault_cipher import CREDENTIAL_VAULT_KEY_ENV_VAR

pytestmark = pytest.mark.skipif(os.name != "posix", reason="POSIX file ownership and mode")


@pytest.fixture
def keyfile(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    for name in (
        CREDENTIAL_CIPHER_ENV_VAR,
        CREDENTIAL_KMS_KEY_ENV_VAR,
        CREDENTIAL_VAULT_KEY_ENV_VAR,
    ):
        monkeypatch.delenv(name, raising=False)
    path = tmp_path.resolve() / "synthetic.key"
    path.write_bytes(os.urandom(32))
    path.chmod(0o600)
    monkeypatch.setenv(LOCAL_KEY_FILE, str(path))
    return path


def test_local_cipher_requires_explicit_selection_and_protected_file(keyfile, monkeypatch):
    assert build_secret_cipher() is None
    monkeypatch.setenv(CREDENTIAL_CIPHER_ENV_VAR, "local")
    keyfile.chmod(0o400)
    assert isinstance(build_secret_cipher(), LocalSecretCipher)
    monkeypatch.setenv(CREDENTIAL_KMS_KEY_ENV_VAR, "alias/irrelevant")
    for mode in (0o644, 0o640, 0o660, 0o700):
        keyfile.chmod(mode)
        with pytest.raises(ValueError):
            build_secret_cipher()
    keyfile.chmod(0o600)
    for size in (0, 31, 33):
        keyfile.write_bytes(os.urandom(size))
        with pytest.raises(ValueError):
            build_secret_cipher()
    keyfile.write_bytes(os.urandom(32))
    link = keyfile.with_suffix(".link")
    link.symlink_to(keyfile)
    alias = keyfile.with_suffix(".alias")
    alias.symlink_to(keyfile.parent, target_is_directory=True)
    missing = keyfile.with_suffix(".absent")
    for candidate in (link, alias / keyfile.name, keyfile.parent, missing, "relative", ""):
        monkeypatch.setenv(LOCAL_KEY_FILE, str(candidate))
        with pytest.raises(ValueError):
            build_secret_cipher()
    assert not missing.exists()
    keyfile.with_suffix(".hardlink").hardlink_to(keyfile)
    monkeypatch.setenv(LOCAL_KEY_FILE, str(keyfile))
    with pytest.raises(ValueError):
        build_secret_cipher()


def test_local_cipher_binds_every_identity_field_and_survives_restart(
    keyfile, monkeypatch, db_uri
):
    monkeypatch.setenv(CREDENTIAL_CIPHER_ENV_VAR, "local")
    cipher = build_secret_cipher()
    context = {
        "workspace_id": "1",
        "user_id": "alice",
        "provider": "mcp:docs",
        "account_id": "dev",
    }
    value = "synthetic fixture only"
    encrypted = cipher.encrypt(value, context=context)
    assert value not in encrypted
    assert encrypted != cipher.encrypt(value, context=context)
    assert cipher.decrypt(encrypted, context=dict(reversed(context.items()))) == value
    for field in context:
        assert cipher.decrypt(encrypted, context={**context, field: "another"}) is None
    for corrupt in ("", "foreign", encrypted[:19], encrypted + "#", encrypted[:-4] + "AAAA"):
        assert cipher.decrypt(corrupt, context=context) is None
    store = CredentialStore(db_uri, cipher)
    store.upsert("alice", "mcp:docs", account_id="dev", secret={"token": value}, metadata={})
    restarted = CredentialStore(db_uri, build_secret_cipher())
    assert restarted.get("alice", "mcp:docs", account_id="dev", with_secret=True).secret == {
        "token": value
    }
    keyfile.write_bytes(os.urandom(32))
    assert build_secret_cipher().decrypt(encrypted, context=context) is None
