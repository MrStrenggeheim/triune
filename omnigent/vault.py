# Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
"""Personal vault snapshot and separately encrypted chat credentials."""

from __future__ import annotations

import base64
import re
from typing import TYPE_CHECKING, Annotated, Literal, Protocol

from pydantic import BaseModel, ConfigDict, Field, ValidationInfo, field_validator

if TYPE_CHECKING:
    from omnigent.stores.credential_store.sqlalchemy_store import CredentialStore

MAX_VAULT_REQUEST = 6 * 1024 * 1024
VAULT_PROVIDER = "vault-chat"
_ItemId = Annotated[str, Field(pattern=r"^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$")]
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


class VaultRecord(VaultSnapshot):
    """Only the stored record binds a revision to the hashes of its encrypted rows."""

    copies: dict[_ItemId, _Scope] | None = None

    def snapshot(self) -> VaultSnapshot:
        return VaultSnapshot(
            scope=self.scope, binding=self.binding, revision=self.revision, envelope=self.envelope
        )


class VaultCopy(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True, hide_input_in_errors=True)
    id: _ItemId
    kind: Literal["login", "apiKey"]
    name: str = Field(min_length=1, max_length=256, repr=False)
    username: str = Field(max_length=512, repr=False)
    secret: str = Field(min_length=1, max_length=16384, repr=False)
    origin: str = Field(max_length=2048, repr=False)

    @field_validator("origin")
    @classmethod
    def exact_origin(cls, value: str) -> str:
        labels = value.removeprefix("https://").split(".")
        if (
            not value.startswith("https://")
            or len(labels) < 2
            or labels[-1] in {"localhost", "local", "internal"}
            or labels[-1].isdigit()
            or any(
                not re.fullmatch(r"[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?", label)
                for label in labels
            )
        ):
            raise ValueError("Expected an exact HTTPS origin")
        return value


class PreserveCopy(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    id: _ItemId
    preserve: Literal[True]


class _VaultUpdate(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True, hide_input_in_errors=True)
    scope: _Scope
    binding: _Scope
    expected_revision: _Revision

    @field_validator("copies", check_fields=False)
    @classmethod
    def unique_items(
        cls, copies: list[VaultCopy | PreserveCopy]
    ) -> list[VaultCopy | PreserveCopy]:
        if len({item.id for item in copies}) != len(copies):
            raise ValueError("Duplicate vault item")
        return copies


class VaultSync(_VaultUpdate):
    copies: list[VaultCopy] = Field(max_length=1000, repr=False)


class VaultWrite(_VaultUpdate):
    copies: list[VaultCopy | PreserveCopy] = Field(
        default_factory=list, max_length=1000, repr=False
    )
    envelope: VaultEnvelope


class VaultStore(Protocol):
    def read_vault(self, *, user_id: str | None) -> VaultSnapshot: ...

    def read_vault_record(self, *, user_id: str | None) -> VaultRecord: ...

    def write_vault(
        self,
        operation: VaultSync | VaultWrite,
        *,
        user_id: str | None,
        credentials: CredentialStore | None = None,
    ) -> int: ...
