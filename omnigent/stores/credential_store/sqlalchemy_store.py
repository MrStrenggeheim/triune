# Modified for Triune.
"""Provider-agnostic per-user integration credential store.

Backs every "Connect …" integration (GitHub App today, MCP connectors later):
one encrypted secret blob + non-secret metadata per
``(workspace_id, user_id, provider, account_id)``. The secret material is the
only thing encrypted (via a :class:`~omnigent.stores.credential_store.secret_cipher.SecretCipher`);
it is the sole place ciphertext ⇄ plaintext crosses, so callers work with plain
:class:`~omnigent.entities.ProviderConnection` entities. Provider-specific
typed façades (e.g. :class:`~omnigent.connections.github.GithubConnectionStore`)
sit on top of this. See ``designs/CREDENTIAL_STORE.md``.
"""

from __future__ import annotations

import hashlib
import json
import logging
from collections.abc import Sequence
from typing import Any, cast

from sqlalchemy import delete, select
from sqlalchemy.engine import CursorResult
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from omnigent.db.account_authority import require_active_account
from omnigent.db.db_models import SqlConnection, current_workspace_id
from omnigent.db.utils import (
    get_or_create_engine,
    make_named_managed_session_maker,
    now_epoch,
    run_write_transaction,
)
from omnigent.entities import ProviderConnection
from omnigent.errors import ErrorCode, OmnigentError
from omnigent.stores.credential_store.secret_cipher import SecretCipher, SecretTooLargeError
from omnigent.vault import VAULT_PROVIDER, PreserveCopy, VaultCopy

_logger = logging.getLogger(__name__)


class GrantConflictError(ValueError):
    """A fresh connection would overwrite a newer authorized grant."""


def _check_encrypted_size(secret_enc: str, dialect_name: str) -> None:
    """Keep the full cipher envelope within MySQL TEXT's byte capacity."""
    if dialect_name in {"mysql", "mariadb"} and len(secret_enc.encode("utf-8")) > 65_535:
        raise SecretTooLargeError(
            "Encrypted credential exceeds the storage limit of 65535 bytes. "
            "Ask your provider for a smaller credential."
        )


def _enc_context(
    workspace_id: int, user_id: str, provider: str, account_id: str
) -> dict[str, str]:
    """The row's identity, passed to the cipher so each row encrypts under its
    own derived key (per-user encryption). Decryption must use the same
    identity, so it is always taken from the row being read."""
    return {
        "workspace_id": str(workspace_id),
        "user_id": user_id,
        "provider": provider,
        "account_id": account_id,
    }


def _safe_json_obj(raw: str | None) -> dict[str, Any] | None:
    """Parse a JSON object column, returning ``None`` on empty/corrupt/non-object
    data instead of raising.

    The vend path is deliberately soft-fail: :meth:`SecretCipher.decrypt`
    already degrades a wrong key to ``None`` (⇒ reconnect), so the JSON parse
    that immediately follows must not re-introduce a 500 on a truncated or
    malformed column.
    """
    if not raw:
        return None
    try:
        value = json.loads(raw)
    except ValueError:
        return None
    return value if isinstance(value, dict) else None


class CredentialStore:
    """SQLAlchemy-backed persistence for per-user integration credentials.

    :param storage_location: SQLAlchemy database URI (shares the pool with the
        other stores via :func:`get_or_create_engine`).
    :param secret_cipher: Cipher for the secret blob at rest.
    """

    def __init__(self, storage_location: str, secret_cipher: SecretCipher) -> None:
        self.storage_location = storage_location
        self._engine = get_or_create_engine(storage_location)
        self._session = make_named_managed_session_maker(
            self._engine, query_name_prefix="omnigent.credential_store"
        )
        self._session_immediate = make_named_managed_session_maker(
            self._engine,
            query_name_prefix="omnigent.credential_store",
            immediate=True,
        )
        self._cipher = secret_cipher

    def _build_entity(
        self, row: SqlConnection, secret: dict[str, Any] | None
    ) -> ProviderConnection:
        """Build an entity from a row and an already-resolved *secret*.

        Metadata is parsed soft-fail (a corrupt column reads as ``{}`` rather
        than 500-ing the caller).
        """
        return ProviderConnection(
            user_id=row.user_id,
            provider=row.provider,
            account_id=row.account_id,
            secret=secret,
            metadata=_safe_json_obj(row.metadata_json) or {},
            created_at=row.created_at,
            updated_at=row.updated_at,
        )

    def _to_entity(self, row: SqlConnection, *, with_secret: bool) -> ProviderConnection:
        """Convert an ORM row to an entity, optionally decrypting the secret."""
        secret: dict[str, Any] | None = None
        if with_secret:
            context = _enc_context(row.workspace_id, row.user_id, row.provider, row.account_id)
            plaintext = self._cipher.decrypt(row.secret_enc, context=context)
            # ``None`` (wrong key/context or corrupt) degrades to "reconnect",
            # not a 500; the JSON parse is soft-fail for the same reason.
            secret = _safe_json_obj(plaintext) if plaintext is not None else None
        return self._build_entity(row, secret)

    def upsert(
        self,
        user_id: str,
        provider: str,
        *,
        secret: dict[str, Any],
        metadata: dict[str, Any],
        account_id: str = "",
        require_unclaimed: bool = False,
    ) -> ProviderConnection:
        """Create or replace a user's connection for *provider*.

        Idempotent on ``(user_id, provider, account_id)``: reconnecting
        overwrites the secret and metadata in place, preserving ``created_at``.
        Concurrency-safe — two simultaneous connects (a double-clicked
        "Connect") don't 500 on a primary-key violation; the loser retries as an
        update.
        """
        now = now_epoch()
        workspace_id = current_workspace_id()
        pk = (workspace_id, user_id, provider, account_id)
        context = _enc_context(workspace_id, user_id, provider, account_id)
        secret_enc = self._cipher.encrypt(json.dumps(secret), context=context)
        _check_encrypted_size(secret_enc, self._engine.dialect.name)
        metadata_json = json.dumps(metadata)

        def _apply(session: Session, row: SqlConnection | None) -> SqlConnection:
            if row is None:
                row = SqlConnection(
                    user_id=user_id,
                    provider=provider,
                    account_id=account_id,
                    secret_enc=secret_enc,
                    metadata_json=metadata_json,
                    created_at=now,
                    updated_at=now,
                )
                session.add(row)
            else:
                if require_unclaimed and (_safe_json_obj(row.metadata_json) or {}).get("grant_id"):
                    raise GrantConflictError("This account already has an active grant.")
                row.secret_enc = secret_enc
                row.metadata_json = metadata_json
                row.updated_at = now
            return row

        def initial_write(session: Session) -> ProviderConnection:
            require_active_account(session, user_id)
            row = _apply(
                session, session.get(SqlConnection, pk, with_for_update=require_unclaimed)
            )
            session.flush()
            return self._build_entity(row, secret)

        try:
            return run_write_transaction(self._session_immediate, "upsert", initial_write)
        except IntegrityError:
            # A concurrent reconnect inserted the same PK between our get and
            # flush. Retry as an update in a fresh managed transaction.
            pass

        def conflict_write(session: Session) -> ProviderConnection:
            require_active_account(session, user_id)
            row = _apply(
                session, session.get(SqlConnection, pk, with_for_update=require_unclaimed)
            )
            session.flush()
            return self._build_entity(row, secret)

        return run_write_transaction(self._session_immediate, "upsert_retry", conflict_write)

    def sync_vault_items(
        self,
        session: Session,
        user_id: str,
        copies: Sequence[VaultCopy | PreserveCopy],
        previous: dict[str, str],
    ) -> dict[str, str]:
        """Replace the complete set inside the caller's locked vault transaction."""
        workspace = current_workspace_id()
        rows = {
            row.account_id: row
            for row in session.scalars(
                select(SqlConnection)
                .where(
                    SqlConnection.workspace_id == workspace,
                    SqlConnection.user_id == user_id,
                    SqlConnection.provider == VAULT_PROVIDER,
                )
                .with_for_update()
            )
        }
        hashes = {}
        now = now_epoch()
        for item in copies:
            row = rows.pop(item.id, None)
            if isinstance(item, PreserveCopy):
                if (
                    row is None
                    or previous.get(item.id) != hashlib.sha256(row.secret_enc.encode()).hexdigest()
                ):
                    raise OmnigentError("Vault item changed", code=ErrorCode.CONFLICT)
                hashes[item.id] = previous[item.id]
                continue
            context = _enc_context(workspace, user_id, VAULT_PROVIDER, item.id)
            plaintext = item.model_dump_json()
            if row is None or self._cipher.decrypt(row.secret_enc, context=context) != plaintext:
                encrypted = self._cipher.encrypt(plaintext, context=context)
                _check_encrypted_size(encrypted, self._engine.dialect.name)
                if row is None:
                    row = SqlConnection(
                        workspace_id=workspace,
                        user_id=user_id,
                        provider=VAULT_PROVIDER,
                        account_id=item.id,
                        created_at=now,
                        metadata_json="{}",
                    )
                    session.add(row)
                row.secret_enc = encrypted
                row.updated_at = now
            hashes[item.id] = hashlib.sha256(row.secret_enc.encode()).hexdigest()
        for obsolete in rows.values():
            session.delete(obsolete)
        return hashes

    def read_vault_items(
        self, user_id: str, hashes: dict[str, str], item_id: str | None = None
    ) -> list[VaultCopy]:
        """Decrypt only rows referenced by the requested vault revision."""
        statement = select(SqlConnection).where(
            SqlConnection.workspace_id == current_workspace_id(),
            SqlConnection.user_id == user_id,
            SqlConnection.provider == VAULT_PROVIDER,
        )
        if item_id is not None:
            statement = statement.where(SqlConnection.account_id == item_id)
        with self._session("read_vault_items") as session:
            items = []
            for row in session.scalars(statement):
                if (
                    hashes.get(row.account_id)
                    != hashlib.sha256(row.secret_enc.encode()).hexdigest()
                ):
                    continue
                context = _enc_context(row.workspace_id, user_id, VAULT_PROVIDER, row.account_id)
                plaintext = self._cipher.decrypt(row.secret_enc, context=context)
                if plaintext is not None:
                    item = VaultCopy.model_validate_json(plaintext)
                    if item.id == row.account_id:
                        items.append(item)
            return items

    def update_secret(
        self,
        user_id: str,
        provider: str,
        *,
        secret: dict[str, Any],
        metadata: dict[str, Any] | None = None,
        account_id: str = "",
        expected_grant: str | None = None,
    ) -> bool:
        """Persist a refreshed secret (and optional metadata) for an existing row.

        Returns ``True`` when a row was updated, ``False`` when the connection
        was removed between read and refresh. The caller must not treat
        ``False`` as success: providers that rotate refresh tokens (GitHub does)
        have already spent the old one, so a silently-dropped refresh wedges the
        user until they reconnect — worth surfacing, not swallowing.
        """
        workspace_id = current_workspace_id()
        context = _enc_context(workspace_id, user_id, provider, account_id)
        secret_enc = self._cipher.encrypt(json.dumps(secret), context=context)
        _check_encrypted_size(secret_enc, self._engine.dialect.name)
        metadata_json = json.dumps(metadata) if metadata is not None else None
        updated_at = now_epoch()

        def write(session: Session) -> bool:
            require_active_account(session, user_id)
            row = session.get(
                SqlConnection, (workspace_id, user_id, provider, account_id), with_for_update=True
            )
            if row is None:
                return False
            current = _safe_json_obj(row.metadata_json) or {}
            if expected_grant is not None and current.get("grant_id") != expected_grant:
                return False
            row.secret_enc = secret_enc
            if metadata_json is not None:
                row.metadata_json = (
                    json.dumps({**current, **(metadata or {})})
                    if expected_grant is not None
                    else metadata_json
                )
            row.updated_at = updated_at
            return True

        updated = run_write_transaction(self._session_immediate, "update_secret", write)
        if not updated:
            _logger.warning(
                "credential_store: update_secret found no %s connection for the user "
                "(removed mid-refresh); the refreshed secret was discarded",
                provider,
            )
        return updated

    def update_access(
        self,
        user_id: str,
        provider: str,
        *,
        grant_id: str,
        access: dict[str, Any],
        account_id: str = "",
    ) -> bool:
        """Change permissions without overwriting a refreshed or replaced account."""
        return self._update_metadata(user_id, provider, account_id, grant_id, access=access)

    def record_tool_usage(
        self,
        user_id: str,
        provider: str,
        *,
        account_id: str,
        grant_id: str,
        tool: str,
        succeeded: bool,
        category: str | None = None,
        reason: str | None = None,
    ) -> bool:
        """Retain the last twenty dispatches for the grant that made the call."""
        return self._update_metadata(
            user_id,
            provider,
            account_id,
            grant_id,
            usage={
                "at": now_epoch(),
                "tool": tool,
                "succeeded": succeeded,
                **({"reason": reason, "category": category} if reason and category else {}),
            },
        )

    def _update_metadata(
        self,
        user_id: str,
        provider: str,
        account_id: str,
        grant_id: str,
        *,
        access: dict[str, Any] | None = None,
        usage: dict[str, Any] | None = None,
    ) -> bool:
        workspace_id = current_workspace_id()

        def write(session: Session) -> bool:
            require_active_account(session, user_id)
            row = session.get(
                SqlConnection, (workspace_id, user_id, provider, account_id), with_for_update=True
            )
            if row is None:
                return False
            metadata = _safe_json_obj(row.metadata_json) or {}
            if metadata.get("grant_id") != grant_id:
                return False
            if access is not None:
                if not metadata.get("connected", True):
                    return False
                metadata["access"] = access
            if usage is not None:
                previous = metadata.get("usage", [])
                usage["sequence"] = previous[0]["sequence"] + 1 if previous else 1
                metadata["usage"] = [usage, *previous[:19]]
            row.metadata_json = json.dumps(metadata)
            row.updated_at = now_epoch()
            return True

        operation = "update_access" if access is not None else "record_tool_usage"
        return run_write_transaction(self._session_immediate, operation, write)

    def named_mcp_accounts(
        self, user_id: str, account_id: str | None = None
    ) -> list[tuple[str, str, str, list[str]]]:
        """Resolve per-user MCP account names without reading any ciphertext."""
        with self._session("named_mcp_accounts") as session:
            query = select(
                SqlConnection.provider, SqlConnection.account_id, SqlConnection.metadata_json
            ).where(
                SqlConnection.workspace_id == current_workspace_id(),
                SqlConnection.user_id == user_id,
                SqlConnection.provider.startswith("mcp:")
                | SqlConnection.provider.startswith("personal:"),
                SqlConnection.account_id != "",
            )
            if account_id:
                query = query.where(SqlConnection.account_id == account_id)
            accounts = []
            for provider, identity, raw in session.execute(query):
                metadata = _safe_json_obj(raw) or {}
                label = metadata.get("label")
                if isinstance(label, str) and label:
                    accounts.append((provider, identity, label, metadata.get("inventory", [])))
            return accounts

    def get(
        self,
        user_id: str,
        provider: str,
        *,
        account_id: str = "",
        with_secret: bool = False,
    ) -> ProviderConnection | None:
        """Look up a user's connection for *provider*.

        :param with_secret: When ``True``, decrypt the secret onto the returned
            entity (vend path). When ``False`` (default), ``secret`` is ``None``
            — the safe shape for status endpoints that must not surface secrets.
        :returns: ``None`` iff there is no connection row. A returned entity
            always exists; disambiguate its ``secret``: with ``with_secret=False``
            it is ``None`` by construction, while with ``with_secret=True`` a
            ``None`` secret means the ciphertext could not be decrypted (wrong
            key/context or corrupt) — treat that as "reconnect", not "no row".
        """
        with self._session("get") as session:
            row = session.get(
                SqlConnection, (current_workspace_id(), user_id, provider, account_id)
            )
            return self._to_entity(row, with_secret=with_secret) if row is not None else None

    def delete(
        self,
        user_id: str,
        provider: str,
        *,
        account_id: str = "",
        expected_grant: str | None = None,
    ) -> bool:
        """Remove a user's connection for *provider*. Returns ``True`` if a row went."""

        def write(session: Session) -> bool:
            if expected_grant is not None:
                row = session.get(
                    SqlConnection,
                    (current_workspace_id(), user_id, provider, account_id),
                    with_for_update=True,
                )
                if (
                    row is None
                    or (_safe_json_obj(row.metadata_json) or {}).get("grant_id") != expected_grant
                ):
                    return False
            result = cast(
                CursorResult[tuple[object]],
                session.execute(
                    delete(SqlConnection).where(
                        SqlConnection.workspace_id == current_workspace_id(),
                        SqlConnection.user_id == user_id,
                        SqlConnection.provider == provider,
                        SqlConnection.account_id == account_id,
                    )
                ),
            )
            return result.rowcount > 0

        return run_write_transaction(self._session_immediate, "delete", write)

    def list_for_user(self, user_id: str) -> list[ProviderConnection]:
        """All of a user's connections (metadata only), across providers."""
        with self._session("list_for_user") as session:
            rows = (
                session.execute(
                    select(SqlConnection).where(
                        SqlConnection.workspace_id == current_workspace_id(),
                        SqlConnection.user_id == user_id,
                    )
                )
                .scalars()
                .all()
            )
            return [self._to_entity(r, with_secret=False) for r in rows]

    def list_all(self, *, provider: str | None = None) -> list[ProviderConnection]:
        """All connections (metadata only), optionally filtered by *provider* — tests/admin."""
        with self._session("list_all") as session:
            stmt = select(SqlConnection).where(
                SqlConnection.workspace_id == current_workspace_id()
            )
            if provider is not None:
                stmt = stmt.where(SqlConnection.provider == provider)
            rows = session.execute(stmt).scalars().all()
            return [self._to_entity(r, with_secret=False) for r in rows]
