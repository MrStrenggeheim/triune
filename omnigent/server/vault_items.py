# Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
"""Read owner-scoped chat credentials independently of the browser unlock session."""

from omnigent.server.auth import RESERVED_USER_LOCAL
from omnigent.stores.credential_store.sqlalchemy_store import CredentialStore
from omnigent.vault import VaultCopy, VaultStore


def _summary(item: VaultCopy) -> dict[str, str]:
    return {
        "id": item.id,
        "name": item.name,
        "kind": item.kind,
        "username": item.username,
        "url": item.origin,
    }


def list_items(
    vault: VaultStore, credentials: CredentialStore, user_id: str | None
) -> tuple[str, int, list[dict[str, str]]]:
    record = vault.read_vault_record(user_id=user_id)
    owner = RESERVED_USER_LOCAL if user_id is None else user_id
    items = credentials.read_vault_items(owner, record.copies) if record.copies else []
    return record.binding, record.revision, [_summary(item) for item in items]


def get_item(
    vault: VaultStore,
    credentials: CredentialStore,
    user_id: str | None,
    binding: str,
    revision: int,
    item_id: str,
) -> dict[str, str]:
    record = vault.read_vault_record(user_id=user_id)
    if (record.binding, record.revision) != (binding, revision) or not record.copies:
        raise ValueError("Vault changed")
    owner = RESERVED_USER_LOCAL if user_id is None else user_id
    items = credentials.read_vault_items(owner, record.copies, item_id)
    if len(items) != 1 or items[0].id != item_id:
        raise ValueError("Vault item unavailable")
    return {**_summary(items[0]), "secret": items[0].secret}
