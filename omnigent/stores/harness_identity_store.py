# Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
"""Private identity metadata, serialized per workspace and account registration."""

from __future__ import annotations

from collections.abc import Callable
from typing import Literal
from uuid import uuid4

from pydantic import BaseModel, ConfigDict
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from omnigent.db.account_authority import account_generation, require_active_account
from omnigent.db.db_models import SqlHost, SqlPreference, current_workspace_id
from omnigent.db.utils import NamedManagedSessionMaker, now_epoch, run_write_transaction
from omnigent.errors import ErrorCode, OmnigentError

Harness = Literal["codex-native", "claude-native"]


def identity_key(generation: str | None) -> str:
    return f"harness-identities.v1.{generation or 'external'}"


class Profile(BaseModel):
    model_config = ConfigDict(extra="forbid")
    host_id: str
    account_id: str | None


class Identity(BaseModel):
    id: str
    name: str
    harness: Harness
    preferred: bool = False
    profiles: list[Profile]


class IdentityList(BaseModel):
    identities: list[Identity] = []


class QuotaSource(BaseModel):
    """Private pointer to a session report, without usage or provider login data."""

    identity: str
    host_id: str
    group: str
    binding: str


class QuotaDirectory(IdentityList):
    quota_sources: dict[str, QuotaSource] = {}
    revision: int = 0


class _Record(QuotaDirectory):
    # Private to this registration. Never included in the public IdentityList.
    new_chats: dict[str, object] = {}
    agents: dict[str, dict[str, object]] = {}
    removal_token: str | None = None
    removal_until: int = 0

    def forget_sources(self, identity_id: str, host_id: str) -> None:
        self.quota_sources = {
            sid: source
            for sid, source in self.quota_sources.items()
            if (source.identity, source.host_id) != (identity_id, host_id)
        }

    def find(self, identity_id: str) -> Identity:
        for identity in self.identities:
            if identity.id == identity_id:
                return identity
        raise OmnigentError("Identity not found", code=ErrorCode.NOT_FOUND)

    def check_available(self, harness: Harness, profile: Profile) -> None:
        if self.removal_until > now_epoch():
            raise OmnigentError("Profile removal in progress", code=ErrorCode.CONFLICT)
        if any(i.harness == harness and profile in i.profiles for i in self.identities):
            raise OmnigentError("Profile already linked", code=ErrorCode.CONFLICT)


class HarnessIdentityStore:
    def __init__(self, sessions: NamedManagedSessionMaker) -> None:
        self._sessions = sessions

    def _transaction(
        self,
        owner: str,
        operation: str,
        edit: Callable[[_Record], None] | None = None,
        *,
        host_id: str | None = None,
    ) -> _Record:
        def apply(session: Session) -> _Record:
            generation = account_generation(owner)
            require_active_account(session, owner, generation=generation)
            workspace = current_workspace_id()
            if host_id is not None:
                host = session.get(SqlHost, (workspace, host_id), with_for_update=True)
                if (
                    host is None
                    or host.deleted_at is not None
                    or host.user_id != owner
                    or host.account_generation != generation
                    or host.sandbox_provider is not None
                ):
                    raise OmnigentError("Host ownership changed", code=ErrorCode.FORBIDDEN)
            key = identity_key(generation)
            row = session.get(
                SqlPreference, (workspace, owner, key), with_for_update=edit is not None
            )
            state = _Record.model_validate_json(row.value) if row else _Record()
            if edit is not None:
                edit(state)
                state.revision += 1
                if row is None:
                    row = SqlPreference(workspace_id=workspace, user_id=owner, key=key)
                    session.add(row)
                row.value = state.model_dump_json()
            return state

        try:
            return run_write_transaction(self._sessions, operation, apply)
        except IntegrityError as exc:
            # Concurrent first inserts for external users have no account row to lock.
            raise OmnigentError("Identity data changed, retry", code=ErrorCode.CONFLICT) from exc

    def read(self, owner: str) -> _Record:
        return self._transaction(owner, "read_harness_identities")

    def save_defaults(
        self,
        owner: str,
        agent_id: str | None,
        defaults: dict[str, object],
        *,
        expected_revision: int,
    ) -> _Record:
        def edit(state: _Record) -> None:
            if state.revision != expected_revision:
                raise OmnigentError("Defaults changed. Review and retry.", code=ErrorCode.CONFLICT)
            if agent_id is None:
                state.new_chats = defaults
            elif defaults:
                state.agents[agent_id] = defaults
            else:
                state.agents.pop(agent_id, None)

        return self._transaction(owner, "save_execution_defaults", edit)

    def remember_quota_source(
        self,
        owner: str,
        generation: str | None,
        revision: int,
        session_id: str,
        source: QuotaSource,
    ) -> None:
        """Only update existing links. Runner requests need not carry the owner's auth context."""

        def write(session: Session) -> None:
            row = session.get(
                SqlPreference,
                (current_workspace_id(), owner, identity_key(generation)),
                with_for_update=True,
            )
            if row is None:
                return
            state = _Record.model_validate_json(row.value)
            if state.revision != revision or state.quota_sources.get(session_id) == source:
                return
            state.quota_sources.pop(session_id, None)
            state.quota_sources[session_id] = source
            # Bound restart work independently of the size of the chat history.
            state.quota_sources = dict(list(state.quota_sources.items())[-64:])
            row.value = state.model_dump_json()

        run_write_transaction(self._sessions, "remember_linked_quota_source", write)

    def forget_login(self, owner: str, harness: str, profile: Profile) -> None:
        """A new login can use the same profile without belonging to the former subscription."""

        def write(session: Session) -> None:
            row = session.get(
                SqlPreference,
                (current_workspace_id(), owner, identity_key(account_generation(owner))),
                with_for_update=True,
            )
            if row is None:
                return
            state = _Record.model_validate_json(row.value)
            for identity in state.identities:
                if identity.harness == harness and profile in identity.profiles:
                    state.forget_sources(identity.id, profile.host_id)
                    state.revision += 1
                    row.value = state.model_dump_json()
                    break

        run_write_transaction(self._sessions, "forget_harness_login_observations", write)

    def link(
        self,
        owner: str,
        revision: int,
        harness: Harness,
        profile: Profile,
        *,
        identity_id: str | None,
        name: str | None,
    ) -> IdentityList:
        def edit(state: _Record) -> None:
            if state.revision != revision:
                raise OmnigentError("Identity data changed, retry", code=ErrorCode.CONFLICT)
            state.check_available(harness, profile)
            if identity_id is None:
                assert name is not None
                identity = Identity(id=uuid4().hex, name=name, harness=harness, profiles=[])
                state.identities.append(identity)
            else:
                identity = state.find(identity_id)
                if identity.harness != harness or any(
                    p.host_id == profile.host_id for p in identity.profiles
                ):
                    raise OmnigentError("Identity already linked on host", code=ErrorCode.CONFLICT)
            identity.profiles.append(profile)

        return self._transaction(owner, "link_harness_profile", edit, host_id=profile.host_id)

    def update(
        self, owner: str, identity_id: str, name: str | None, preferred: bool | None
    ) -> IdentityList:
        def edit(state: _Record) -> None:
            target = state.find(identity_id)
            if name is not None:
                target.name = name
            if preferred:
                for identity in state.identities:
                    if identity.harness == target.harness:
                        identity.preferred = False
            if preferred is not None:
                target.preferred = preferred

        return self._transaction(owner, "update_harness_identity", edit)

    def unlink(self, owner: str, identity_id: str, host_id: str) -> IdentityList:
        def edit(state: _Record) -> None:
            target = state.find(identity_id)
            remaining = [p for p in target.profiles if p.host_id != host_id]
            if len(remaining) == len(target.profiles):
                raise OmnigentError("Link not found", code=ErrorCode.NOT_FOUND)
            state.forget_sources(identity_id, host_id)
            if remaining:
                target.profiles = remaining
            else:
                state.identities.remove(target)

        return self._transaction(owner, "unlink_harness_profile", edit)

    def begin_removal(self, owner: str, harness: Harness, profile: Profile) -> str:
        # Fence stale inventory responses without holding a DB lock across a host RPC.
        token = uuid4().hex

        def edit(state: _Record) -> None:
            state.check_available(harness, profile)
            state.removal_token = token
            # Recover after a worker crash, beyond the terminal RPC's 20s timeout.
            state.removal_until = now_epoch() + 60

        self._transaction(owner, "begin_harness_profile_removal", edit, host_id=profile.host_id)
        return token

    def end_removal(self, owner: str, token: str) -> None:
        def edit(state: _Record) -> None:
            if state.removal_token == token:
                state.removal_token = None
                state.removal_until = 0

        self._transaction(owner, "end_harness_profile_removal", edit)
