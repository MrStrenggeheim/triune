# Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
"""Only browser-encrypted data crosses the personal vault API."""

import base64
from typing import Annotated, Literal, Protocol

from pydantic import BaseModel, ConfigDict, Field, ValidationInfo, field_validator

MAX_VAULT_REQUEST = 6 * 1024 * 1024
_Scope = Annotated[str, Field(pattern=r"^[a-f0-9]{64}$")]
_Revision = Annotated[int, Field(ge=0, le=2**53 - 1)]


class VaultEnvelope(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    version: Literal[1]
    salt: str
    iv: str
    ciphertext: str

    @field_validator("salt", "iv", "ciphertext")
    @classmethod
    def check_bytes(cls, value: str, info: ValidationInfo) -> str:
        raw = base64.b64decode(value, validate=True)
        minimum, maximum = {"salt": (16, 16), "iv": (12, 12), "ciphertext": (18, 4194304)}[
            info.field_name or ""
        ]
        if not minimum <= len(raw) <= maximum or base64.b64encode(raw).decode() != value:
            raise ValueError("Invalid encrypted vault field")
        return value


class VaultSnapshot(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    scope: _Scope
    binding: _Scope
    revision: _Revision = 0
    envelope: VaultEnvelope | None = None


class VaultWrite(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    scope: _Scope
    binding: _Scope
    expected_revision: _Revision
    invalidate_items: list[
        Annotated[str, Field(pattern=r"^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$")]
    ] = Field(default_factory=list, max_length=1000)
    envelope: VaultEnvelope


class VaultStore(Protocol):
    def read_vault(self, *, user_id: str | None) -> VaultSnapshot: ...

    def write_vault(self, operation: VaultWrite, *, user_id: str | None) -> int: ...
