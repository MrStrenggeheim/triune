# Triune additions: PolyForm Noncommercial 1.0.0; see LICENSING.md.
# Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
"""Router-local index of verified Codex quota sources. Never persist borrowed facts."""

from __future__ import annotations

import threading
import time
from collections import OrderedDict
from dataclasses import dataclass, field
from typing import Any

from omnigent.db.account_authority import account_generation
from omnigent.db.db_models import current_workspace_id
from omnigent.db.utils import shared_read_scope
from omnigent.entities import Conversation
from omnigent.runtime import session_stream
from omnigent.server.auth import (
    LEVEL_OWNER,
    RESERVED_USER_LOCAL,
    RESERVED_USER_PUBLIC,
    AuthProvider,
    auth_mode,
    authentication_requires_identity,
)
from omnigent.server.runtime_notices import (
    _digest,
    notice_lock,
    runtime_quotas,
    save_runtime_notice,
)
from omnigent.server.schemas import RuntimeQuota
from omnigent.server.session_harness_accounts import HARNESS_ACCOUNT_LABEL
from omnigent.stores.conversation_store import ConversationStore
from omnigent.stores.permission_store import PermissionStore

_MAX_SESSIONS = 512
_Profile = tuple[str | None, str] | None


def _routing_key(observation: dict[str, Any]) -> str | None:
    account = observation.get("account")
    routing = observation.get("workspace_routing")
    if (
        observation.get("source_kind") != "native"
        or not isinstance(account, dict)
        or not isinstance(routing, dict)
    ):
        return None
    # A workspace may have multiple seats. Require the exact account/read pair.
    fields = [
        account.get("email"),
        routing.get("chatgptAccountId"),
        routing.get("backendOrigin"),
        routing.get("accountRoutingOverride"),
    ]
    if any(
        not isinstance(value, str) or not value.strip() or len(value) > 256 for value in fields
    ):
        return None
    return _digest(fields)


@dataclass(frozen=True)
class _Binding:
    scope: str
    sequence: int
    windows: list[RuntimeQuota]
    profile: _Profile

    def matches(self, conv: Conversation) -> bool:
        entry = conv.runtime_notice_state.get("codex", {})
        return (
            not conv.archived
            and bool(conv.runner_id)
            and isinstance(entry, dict)
            and entry.get("runner_id") == conv.runner_id
            and entry.get("scope") == self.scope
            and entry.get("sequence") == self.sequence
        )


@dataclass
class _Group:
    owner: str
    members: dict[str, _Binding] = field(default_factory=dict)
    latest: dict[str, tuple[float, str]] = field(default_factory=dict)

    def refresh(self) -> None:
        # A reset-only report selects the cycle without redating its last measurement.
        newest: dict[str, tuple[RuntimeQuota, str]] = {}
        measured: dict[tuple[str, float | None], tuple[float, str]] = {}
        for session_id, binding in self.members.items():
            for quota in binding.windows:
                window = quota.window
                if window not in newest or quota.observed_at > newest[window][0].observed_at:
                    newest[window] = (quota, session_id)
                cycle = (window, quota.reset_at)
                if quota.used_percent is not None and (
                    cycle not in measured or quota.observed_at > measured[cycle][0]
                ):
                    measured[cycle] = (quota.observed_at, session_id)
        latest = {
            window: measured.get((window, quota.reset_at), (quota.observed_at, session_id))
            for window, (quota, session_id) in newest.items()
        }
        self.latest = dict(sorted(latest.items(), key=lambda item: item[1][0])[-32:])


class RuntimeQuotaSharing:
    def __init__(
        self,
        store: ConversationStore,
        permissions: PermissionStore | None,
        auth: AuthProvider | None,
    ) -> None:
        self.store = store
        self.permissions = permissions
        self.local = auth is not None and not authentication_requires_identity(auth)
        self.mode = auth_mode(auth)
        self._lock = threading.Lock()
        self._sessions: OrderedDict[tuple[int, str], str] = OrderedDict()
        self._groups: dict[str, _Group] = {}

    def _profile(self, conv: Conversation) -> _Profile:
        account_id = conv.labels.get(HARNESS_ACCOUNT_LABEL)
        if account_id is not None:
            return (conv.host_id, account_id)
        if conv.runner_id and conv.root_conversation_id not in {None, conv.id}:
            root = self.store.get_conversation(conv.root_conversation_id)
            if root is not None and root.runner_id == conv.runner_id:
                account_id = root.labels.get(HARNESS_ACCOUNT_LABEL)
                if account_id is not None:
                    return (root.host_id, account_id)
        return None

    def _owners(self, conversations: list[Conversation]) -> dict[str, str]:
        if self.mode == "none":
            return {}
        roots = {conv.id: conv.root_conversation_id or conv.id for conv in conversations}
        grants = (
            self.permissions.list_for_sessions(list(set(roots.values())))
            if self.permissions
            else {}
        )
        owners = {}
        for session_id, root in roots.items():
            ids = [g.user_id for g in grants.get(root, []) if g.level == LEVEL_OWNER]
            if not ids and self.local:
                ids = [RESERVED_USER_LOCAL]
            if len(ids) == 1 and ids[0] and ids[0] != RESERVED_USER_PUBLIC:
                owners[session_id] = ids[0]
        return owners

    def _owner_key(self, owner: str | None, *, reading: bool = False) -> str | None:
        if not owner:
            return None
        generation = None
        if owner == RESERVED_USER_LOCAL:
            if not self.local:
                return None
        else:
            account = self.permissions.get_user(owner) if self.permissions else None
            if account is None:
                return None
            generation = account.account_generation
            if self.mode == "accounts" and (
                not generation or (reading and generation != account_generation(owner))
            ):
                return None
        return _digest([current_workspace_id(), self.mode, owner, generation])

    def _active_peers(self, candidates: dict[str, tuple[str, _Binding]]) -> set[str]:
        active = [sid for sid in candidates if session_stream.has_subscribers(sid)]
        if not active:
            return set()
        peers = self.store.get_conversations(active)
        owners = self._owners(list(peers.values()))
        keys = {owner: self._owner_key(owner) for owner in set(owners.values())}
        targets = set()
        for sid, peer in peers.items():
            owner, binding = candidates[sid]
            if (
                sid in owners
                and keys[owners[sid]] == owner
                and binding.matches(peer)
                and binding.profile == self._profile(peer)
            ):
                targets.add(sid)
        return targets

    def observe(
        self, session_id: str, runner_id: str, user_id: str | None, observation: dict[str, Any]
    ) -> set[str]:
        with notice_lock(session_id):
            conv = save_runtime_notice(
                self.store, session_id, observation, expected_runner_id=runner_id
            )
            if conv is None:
                return set()
            if observation["provider"] != "codex":
                return {session_id}
            entry = conv.runtime_notice_state["codex"]
            routing = _routing_key(observation)
            owner_key = None
            if (
                routing
                and entry["scope"]
                and observation["kind"] == "rate_limit"
                and not conv.archived
            ):
                owner = self._owners([conv]).get(session_id)
                if user_id is None or user_id == owner:
                    owner_key = self._owner_key(owner)
            profile = self._profile(conv) if owner_key else None
            candidates = self._record(conv, owner_key, routing, profile)
        return {session_id, *self._active_peers(candidates)}

    def _record(
        self, conv: Conversation, owner_key: str | None, routing: str | None, profile: _Profile
    ) -> dict[str, tuple[str, _Binding]]:
        session_id = conv.id
        key = (current_workspace_id(), session_id)
        entry = conv.runtime_notice_state["codex"]
        with self._lock:
            previous = self._sessions.pop(key, None)
            changed = set()
            if previous is not None:
                del self._groups[previous].members[session_id]
                changed.add(previous)
            if owner_key:
                group_key = _digest([owner_key, routing, profile])
                group = self._groups.setdefault(group_key, _Group(owner_key))
                windows = [
                    q
                    for q in runtime_quotas(conv)
                    if q.provider == "codex"
                    and (q.used_percent is not None or q.reset_at is not None)
                ]
                group.members[session_id] = _Binding(
                    entry["scope"], entry["sequence"], windows, profile
                )
                self._sessions[key] = group_key
                changed.add(group_key)
            if len(self._sessions) > _MAX_SESSIONS:
                (_, evicted), group_key = self._sessions.popitem(last=False)
                del self._groups[group_key].members[evicted]
                if not self._groups[group_key].members:
                    del self._groups[group_key]
                else:
                    self._groups[group_key].refresh()
            candidates = {}
            for group_key in changed:
                group = self._groups[group_key]
                if not group.members:
                    del self._groups[group_key]
                    continue
                old = group.latest
                group.refresh()
                if old != group.latest or any(sid == session_id for _, sid in old.values()):
                    candidates.update(
                        {
                            sid: (group.owner, binding)
                            for sid, binding in group.members.items()
                            if sid != session_id
                        }
                    )
            return candidates

    def _eligible_peers(
        self, conv: Conversation, user_id: str, sources: dict[str, _Binding]
    ) -> dict[str, Conversation] | None:
        peers = self.store.get_conversations(list(sources))
        owners = self._owners([conv, *peers.values()])
        if owners.get(conv.id) != user_id:
            return None
        return {
            sid: peer
            for sid, peer in peers.items()
            if owners.get(sid) == user_id
            and sources[sid].matches(peer)
            and sources[sid].profile == self._profile(peer)
        }

    def quotas(self, conv: Conversation, user_id: str | None) -> list[RuntimeQuota]:
        local = runtime_quotas(conv)
        with self._lock:
            key = self._sessions.get((current_workspace_id(), conv.id))
            if not key or not user_id:
                return local
            group = self._groups[key]
            target = group.members[conv.id]
            if not target.matches(conv):
                return local
            sources = {
                sid: group.members[sid] for _, sid in group.latest.values() if sid != conv.id
            }
            if not sources:
                return local
            latest = group.latest
            members = group.members.copy()
        with shared_read_scope():
            owner_key = self._owner_key(user_id, reading=True)
            if owner_key != group.owner or target.profile != self._profile(conv):
                return local
            peers = self._eligible_peers(conv, user_id, sources)
            if peers is None:
                return local
            if len(peers) != len(sources):
                # The indexed donor can retire before its next observation.
                # Re-select each window and reset cycle from eligible members.
                peers = self._eligible_peers(
                    conv,
                    user_id,
                    {sid: binding for sid, binding in members.items() if sid != conv.id},
                )
                if not peers:
                    return local
                eligible = _Group(
                    group.owner,
                    {
                        sid: binding
                        for sid, binding in members.items()
                        if sid == conv.id or sid in peers
                    },
                )
                eligible.refresh()
                latest = eligible.latest
            windows = {q.window: q for q in local if q.provider == "codex"}
            now = time.time()
            for sid, peer in peers.items():
                for quota in runtime_quotas(peer):
                    if quota.provider != "codex" or latest.get(quota.window) != (
                        quota.observed_at,
                        sid,
                    ):
                        continue
                    current = windows.get(quota.window)
                    if (
                        current
                        and current.observed_at >= quota.observed_at
                        and (
                            current.used_percent is not None or current.reset_at != quota.reset_at
                        )
                    ):
                        continue
                    if quota.reset_at is not None and quota.reset_at <= now:
                        windows.pop(quota.window, None)
                        continue
                    windows[quota.window] = quota.model_copy(
                        update={
                            "id": current.id
                            if current
                            else _digest(["codex", target.scope, quota.window])
                        }
                    )
            return [*windows.values(), *(q for q in local if q.provider != "codex")][-32:]
