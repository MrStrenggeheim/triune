# Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
"""Explicit self-hosted credential encryption for a trusted POSIX API service."""

import base64
import json
import os
import secrets
import stat
from pathlib import Path

from cryptography.exceptions import InvalidTag
from cryptography.hazmat.primitives.ciphers.aead import AESGCM

from omnigent.stores.credential_store.secret_cipher import SecretContext

LOCAL_KEY_FILE = "OMNIGENT_CREDENTIAL_LOCAL_KEY_FILE"
_PREFIX = "triune-local-v1:"


def build_local_secret_cipher() -> "LocalSecretCipher":
    """Read an operator-provided 256-bit key once, without following symbolic links."""
    path = Path(os.environ.get(LOCAL_KEY_FILE, ""))
    if os.name != "posix" or not path.is_absolute() or ".." in path.parts:
        raise ValueError(f"{LOCAL_KEY_FILE} requires an absolute POSIX key file path")
    try:
        # Traverse by descriptor so a renamed parent cannot redirect the open.
        flags = os.O_RDONLY | os.O_NOFOLLOW
        directory = os.open("/", flags | os.O_DIRECTORY)
        try:
            for part in path.parts[1:-1]:
                child = os.open(part, flags | os.O_DIRECTORY, dir_fd=directory)
                os.close(directory)
                directory = child
            descriptor = os.open(path.name, flags | os.O_NONBLOCK, dir_fd=directory)
        finally:
            os.close(directory)
        try:
            info = os.fstat(descriptor)
            if (
                not stat.S_ISREG(info.st_mode)
                or info.st_uid != os.geteuid()
                or info.st_nlink != 1
                or stat.S_IMODE(info.st_mode) not in {0o400, 0o600}
            ):
                raise ValueError(
                    f"{LOCAL_KEY_FILE} must be a private regular file owned by the API user "
                    "with mode 0400 or 0600 and no links"
                )
            key = os.read(descriptor, 33)
        finally:
            os.close(descriptor)
    except OSError:
        raise ValueError(f"Cannot open {LOCAL_KEY_FILE} securely") from None
    if len(key) != 32:
        raise ValueError(f"{LOCAL_KEY_FILE} must contain exactly 32 random bytes")
    return LocalSecretCipher(key)


def _identity(context: SecretContext) -> bytes:
    if not all(context.get(key) for key in ("workspace_id", "user_id", "provider")):
        raise ValueError("Missing credential identity")
    return (_PREFIX + json.dumps(dict(context), sort_keys=True, separators=(",", ":"))).encode()


class LocalSecretCipher:
    """Authenticate the row identity without storing it inside the encrypted value."""

    def __init__(self, key: bytes) -> None:
        self._cipher = AESGCM(key)

    def encrypt(self, plaintext: str, *, context: SecretContext) -> str:
        nonce = secrets.token_bytes(12)
        sealed = self._cipher.encrypt(nonce, plaintext.encode(), _identity(context))
        return _PREFIX + base64.b64encode(nonce + sealed).decode("ascii")

    def decrypt(self, ciphertext: str, *, context: SecretContext) -> str | None:
        if not ciphertext.startswith(_PREFIX):
            return None
        try:
            data = base64.b64decode(ciphertext[len(_PREFIX) :], validate=True)
            return self._cipher.decrypt(data[:12], data[12:], _identity(context)).decode()
        except (InvalidTag, ValueError):
            return None
