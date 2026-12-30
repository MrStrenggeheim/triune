# Modified for Triune.
"""Tests for keyring and file-backed secrets."""

from __future__ import annotations

import json
import os
import stat
import traceback
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from threading import Barrier
from typing import TextIO

import keyring.errors
import pytest

import triune.onboarding.secrets as secrets
from triune.errors import ErrorCode, TriuneError
from triune.onboarding.provider_config import resolve_secret


@pytest.fixture(autouse=True)
def _file_backend(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    """Force the file backend at a tmp config home (off the real keychain)."""
    monkeypatch.setenv("TRIUNE_CONFIG_HOME", str(tmp_path))
    monkeypatch.setenv("TRIUNE_DISABLE_KEYRING", "1")


def test_store_and_load_roundtrip() -> None:
    secrets.store_secret("anthropic", "sk-ant-value")
    assert secrets.load_secret("anthropic") == "sk-ant-value"


def test_secrets_file_created_0600_even_under_permissive_umask() -> None:
    """A freshly-created secrets file is 0600 from the start — never briefly
    group/world-readable, even under a permissive umask.

    Guards the window where a plain ``open()``+``chmod``-after would leave the
    file world-readable until the chmod landed.
    """
    old = os.umask(0o000)  # most permissive: exposes any create-then-chmod gap
    try:
        secrets.store_secret("openai", "sk-openai-value")
    finally:
        os.umask(old)
    path = secrets._secrets_path()
    mode = stat.S_IMODE(os.stat(path).st_mode)
    assert mode == 0o600, f"expected 0600, got {oct(mode)}"


def test_delete_secret_removes_it() -> None:
    secrets.store_secret("openrouter", "sk-or-value")
    secrets.delete_secret("openrouter")
    assert secrets.load_secret("openrouter") is None


@pytest.mark.parametrize("operation", ["store", "delete"])
@pytest.mark.parametrize("failure", ["dump", "fsync", "chmod", "replace"])
def test_failed_update_preserves_previous_file(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, operation: str, failure: str
) -> None:
    path = tmp_path / "secrets.json"
    secrets.store_secret("provider", "previous")
    secrets.store_secret("sibling", "untouched")
    before = path.read_bytes()

    def fail(*args: object) -> None:
        raise OSError("injected write failure")

    def partial_dump(data: object, handle: TextIO, *, indent: int) -> None:
        assert stat.S_IMODE(os.fstat(handle.fileno()).st_mode) == 0o600
        handle.write('{"provider": "incomplete')
        fail()

    with monkeypatch.context() as fault:
        if failure == "dump":
            fault.setattr(json, "dump", partial_dump)
        elif failure == "chmod":
            fault.setattr(Path, "chmod", fail)
        else:
            fault.setattr(os, failure, fail)
        with pytest.raises(OSError, match="injected write failure"):
            if operation == "store":
                secrets.store_secret("provider", "replacement")
            else:
                secrets.delete_secret("provider")
    assert path.read_bytes() == before
    assert secrets.load_secret("provider") == "previous"
    assert secrets.load_secret("sibling") == "untouched"
    assert not list(tmp_path.glob(".secrets.json.*"))


def test_replacement_is_private_and_preserves_configured_link(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    target = tmp_path / "custom.json"
    target.write_text('{"provider":"previous"}')
    target.chmod(0o644)
    link = tmp_path / "secrets.json"
    link.symlink_to(target)
    replace = os.replace
    observed = []

    def inspect(source: Path, destination: Path) -> None:
        assert source.parent == destination.parent == target.parent
        assert destination == target
        assert stat.S_IMODE(source.stat().st_mode) == 0o600
        assert secrets.load_secret("provider") == "previous"
        assert json.loads(source.read_text()) == {"provider": "replacement"}
        observed.append(source)
        replace(source, destination)

    monkeypatch.setattr(os, "replace", inspect)
    secrets.store_secret("provider", "replacement")
    assert len(observed) == 1
    assert link.is_symlink() and secrets.load_secret("provider") == "replacement"
    assert stat.S_IMODE(target.stat().st_mode) == 0o600


@pytest.mark.parametrize(
    "original",
    [b'{"a":', b"[]", b"null", b'{"a":null}', b'{"a":"first","a":"second"}', b"\xff"],
)
def test_invalid_store_is_never_rewritten(tmp_path: Path, original: bytes) -> None:
    path = tmp_path / "secrets.json"
    path.write_bytes(original)
    with pytest.raises(ValueError):
        secrets.store_secret("new", "replacement")
    with pytest.raises(ValueError):
        secrets.delete_secret("a")
    assert path.read_bytes() == original


def test_competing_stores_and_deletes_preserve_unrelated_keys(tmp_path: Path) -> None:
    secrets.store_secret("keep", "untouched")
    for index in range(3):
        secrets.store_secret(f"remove-{index}", "old")
    start = Barrier(8)

    def update(index: int) -> None:
        start.wait(timeout=5)
        if index < 3:
            secrets.delete_secret(f"remove-{index}")
        else:
            secrets.store_secret(f"new-{index}", f"value-{index}")

    with ThreadPoolExecutor(max_workers=8) as pool:
        list(pool.map(update, range(8)))

    assert json.loads((tmp_path / "secrets.json").read_text()) == {
        "keep": "untouched",
        **{f"new-{i}": f"value-{i}" for i in range(3, 8)},
    }


@pytest.mark.parametrize(
    "error_type",
    [keyring.errors.NoKeyringError, keyring.errors.KeyringLocked, keyring.errors.KeyringError],
)
def test_keyring_failure_without_fallback_reports_access_error(
    monkeypatch: pytest.MonkeyPatch,
    error_type: type[keyring.errors.KeyringError],
) -> None:
    monkeypatch.delenv("TRIUNE_DISABLE_KEYRING")

    def get_password(service: str, username: str) -> str:
        raise error_type("private backend details")

    monkeypatch.setattr(keyring, "get_password", get_password)

    with pytest.raises(TriuneError) as raised:
        resolve_secret("keychain:openrouter")

    message = str(raised.value)
    assert raised.value.code == ErrorCode.INVALID_INPUT
    assert "openrouter" in message
    assert "OS keyring" in message
    assert error_type.__name__ in message
    assert "DBUS_SESSION_BUS_ADDRESS" in message
    assert "XDG_RUNTIME_DIR" in message
    assert "no stored secret" not in message
    assert "private backend details" not in message
    assert "private backend details" not in "".join(traceback.format_exception(raised.value))


def test_keyring_failure_uses_existing_file_secret(monkeypatch: pytest.MonkeyPatch) -> None:
    secrets.store_secret("openrouter", "test-file-key")
    monkeypatch.delenv("TRIUNE_DISABLE_KEYRING")

    def get_password(service: str, username: str) -> str:
        raise keyring.errors.KeyringError("desktop session unavailable")

    monkeypatch.setattr(keyring, "get_password", get_password)

    assert resolve_secret("keychain:openrouter") == "test-file-key"


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-304cbf3dc792f1"
)
def test_available_keyring_missing_secret_keeps_setup_guidance(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.delenv("TRIUNE_DISABLE_KEYRING")
    monkeypatch.setattr(keyring, "get_password", lambda service, username: None)

    with pytest.raises(TriuneError, match="no stored secret named 'openrouter'"):
        resolve_secret("keychain:openrouter")


def test_file_backend_does_not_access_keyring(monkeypatch: pytest.MonkeyPatch) -> None:
    def get_password(service: str, username: str) -> str:
        pytest.fail("keyring must not be queried when disabled")

    monkeypatch.setattr(keyring, "get_password", get_password)
    secrets.store_secret("openrouter", "test-file-key")

    assert resolve_secret("keychain:openrouter") == "test-file-key"
    with pytest.raises(TriuneError, match="no stored secret named 'absent'"):
        resolve_secret("keychain:absent")


@pytest.mark.parametrize("file_failure", ["corrupt", "unreadable"])
def test_keyring_and_file_failure_does_not_expose_backend_details(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, file_failure: str
) -> None:
    monkeypatch.delenv("TRIUNE_DISABLE_KEYRING")

    def get_password(service: str, username: str) -> str:
        raise keyring.errors.KeyringError("private backend details")

    monkeypatch.setattr(keyring, "get_password", get_password)
    if file_failure == "corrupt":
        (tmp_path / "secrets.json").write_text("invalid JSON")
        expected_error = json.JSONDecodeError
    else:

        def read_file() -> dict[str, str]:
            raise PermissionError("file unreadable")

        monkeypatch.setattr(secrets, "_read_secrets_file", read_file)
        expected_error = PermissionError

    with pytest.raises(expected_error) as raised:
        resolve_secret("keychain:openrouter")

    assert "private backend details" not in "".join(traceback.format_exception(raised.value))


def test_working_keyring_does_not_read_corrupt_fallback(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    monkeypatch.delenv("TRIUNE_DISABLE_KEYRING")
    monkeypatch.setattr(keyring, "get_password", lambda service, username: "test-keyring-key")
    (tmp_path / "secrets.json").write_text("invalid JSON")

    assert resolve_secret("keychain:openrouter") == "test-keyring-key"
