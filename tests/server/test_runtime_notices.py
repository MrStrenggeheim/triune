# Triune additions: PolyForm Noncommercial 1.0.0; see LICENSING.md.
# Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
"""Saved provider facts, sparse updates, scope changes, and bounded notifications."""

import pytest

from omnigent.server.runtime_notices import (
    observe_runtime_notice,
    runtime_notices,
    runtime_quotas,
)
from omnigent.stores.conversation_store.sqlalchemy_store import SqlAlchemyConversationStore


def test_quota_sparse_revision_reset_and_account_scope(db_uri):
    store = SqlAlchemyConversationStore(db_uri)
    conv = store.create_conversation()
    other = store.create_conversation()
    base = {
        "provider": "codex",
        "source_instance": "server-a",
        "kind": "rate_limit",
        "scope_kind": "captured_parent",
        "scope_epoch": "login-a",
        "account": {"type": "chatgpt", "email": None, "planType": "plus"},
        "workspace_routing": None,
        "sequence": 1,
        "observed_at": 100,
    }
    state = {
        "rateLimits": {
            "primary": {"usedPercent": 95, "resetsAt": 200},
            "secondary": {"usedPercent": 20, "resetsAt": 900},
        }
    }
    assert observe_runtime_notice(store, conv.id, {**base, "state": state})
    rows = runtime_notices(store.get_conversation(conv.id), now=150)
    assert len(rows) == 1
    assert rows[0].severity == "warning" and not rows[0].requires_action
    revision = rows[0].revision
    quotas = runtime_quotas(store.get_conversation(conv.id))
    assert [(row.window, row.used_percent) for row in quotas] == [
        ("quota:primary", 95.0),
        ("quota:secondary", 20.0),
    ]
    assert all(row.source_kind == "unknown" for row in quotas)
    store.set_session_state(conv.id, {"policy": "kept"})
    store.set_session_todos(conv.id, [])
    restored = store.get_conversation(conv.id)
    assert restored.session_state == {"policy": "kept"}
    assert len(runtime_notices(restored, now=150)) == 1
    assert observe_runtime_notice(
        store,
        conv.id,
        {
            **base,
            "sequence": 2,
            "state": {
                "rateLimits": {"primary": {"usedPercent": 96}},
            },
        },
    )
    assert runtime_notices(store.get_conversation(conv.id), now=150)[0].revision == revision
    assert runtime_notices(store.get_conversation(other.id)) == []
    assert observe_runtime_notice(
        store,
        conv.id,
        {
            **base,
            "sequence": 3,
            "state": {
                "rateLimits": {"primary": {"usedPercent": 100, "resetsAt": None}},
            },
        },
    )
    rows = runtime_notices(store.get_conversation(conv.id), now=250)
    assert rows[0].id == runtime_notices(store.get_conversation(conv.id), now=150)[0].id
    assert rows[0].revision != revision and rows[0].reset_at == 200
    assert "unconfirmed" in rows[0].message and rows[0].severity == "error"
    assert len(rows) == 1
    escalation_revision = rows[0].revision
    assert observe_runtime_notice(
        store,
        conv.id,
        {**base, "sequence": 4, "state": {"rateLimits": {"primary": {"resetsAt": 600}}}},
    )
    refreshed = store.get_conversation(conv.id)
    assert runtime_notices(refreshed, now=250) == []
    primary, secondary = runtime_quotas(refreshed)
    assert primary.reset_at == 600 and primary.used_percent is None
    assert secondary.used_percent == 20
    assert observe_runtime_notice(
        store,
        conv.id,
        {**base, "sequence": 5, "state": {"rateLimits": {"primary": {"usedPercent": 100}}}},
    )
    assert (
        runtime_notices(store.get_conversation(conv.id), now=250)[0].revision
        != escalation_revision
    )
    assert not observe_runtime_notice(store, conv.id, {**base, "state": state})
    assert observe_runtime_notice(
        store, conv.id, {**base, "sequence": 6, "kind": "account", "account": None}
    )
    assert runtime_notices(store.get_conversation(conv.id)) == []
    assert observe_runtime_notice(
        store,
        conv.id,
        {
            **base,
            "sequence": 7,
            "scope_epoch": "login-b",
            "account": {"type": "chatgpt", "email": "next@example.test", "planType": "plus"},
            "state": {"rateLimits": {"primary": {"usedPercent": 10}}},
        },
    )
    assert runtime_notices(store.get_conversation(conv.id)) == []
    assert runtime_quotas(store.get_conversation(conv.id))[0].used_percent == 10
    store.set_runner_id(conv.id, "new-runner")
    assert runtime_notices(store.get_conversation(conv.id)) == []
    assert runtime_quotas(store.get_conversation(conv.id)) == []


def test_codex_legacy_root_and_named_windows_stay_separate(db_uri):
    store = SqlAlchemyConversationStore(db_uri)
    session = store.create_conversation()

    def report(sequence, state):
        assert observe_runtime_notice(
            store,
            session.id,
            {
                "provider": "codex",
                "source_instance": "native",
                "scope_kind": "captured_parent",
                "scope_epoch": "login",
                "account": {"type": "chatgpt"},
                "sequence": sequence,
                "observed_at": sequence,
                "kind": "rate_limit",
                "state": state,
            },
        )
        return store.get_conversation(session.id)

    report(
        1,
        {
            "rateLimits": {"primary": {"usedPercent": 95}},
            "rateLimitsByLimitId": {"other": {"primary": {"resetsAt": 500}}},
        },
    )
    current = report(2, {"rateLimits": {"primary": {"usedPercent": 99}}})
    [notice] = runtime_notices(current)
    assert notice.message.startswith("99%") and notice.reset_at is None
    current = report(
        3,
        {
            "rateLimits": {"limitId": "other", "primary": "malformed"},
            "rateLimitsByLimitId": {"other": {"primary": {"usedPercent": 18}}},
        },
    )
    assert [
        (q.window, q.used_percent, q.reset_at, q.observed_at) for q in runtime_quotas(current)
    ] == [
        ("quota:primary", 99, None, 2),
        ("other:primary", 18, 500, 3),
    ]


def test_quota_sharing_rechecks_runner_server_generation_and_workspace(db_uri, monkeypatch):
    from unittest.mock import Mock

    from omnigent.db.account_authority import account_authority_scope
    from omnigent.db.db_models import current_workspace_id, workspace_scope
    from omnigent.server.accounts_store import SqlAlchemyAccountStore
    from omnigent.server.auth import LEVEL_OWNER, UnifiedAuthProvider
    from omnigent.server.runtime_quota_sharing import RuntimeQuotaSharing
    from omnigent.server.session_harness_accounts import HARNESS_ACCOUNT_LABEL
    from omnigent.stores.permission_store.sqlalchemy_store import SqlAlchemyPermissionStore

    store = SqlAlchemyConversationStore(db_uri)
    permissions = SqlAlchemyPermissionStore(db_uri)
    accounts = SqlAlchemyAccountStore(db_uri)
    alice = accounts.create_user_with_password("alice", "fixture")
    auth = UnifiedAuthProvider(source="accounts")
    index = RuntimeQuotaSharing(store, permissions, auth)
    source = store.create_conversation(runner_id="source")
    target = store.create_conversation(runner_id="target")
    batch = Mock(wraps=store.get_conversations)
    monkeypatch.setattr(store, "get_conversations", batch)

    def report(conv, sequence, used):
        assert index.observe(
            conv.id,
            conv.runner_id,
            "alice",
            {
                "provider": "codex",
                "source_kind": "native",
                "source_instance": "adapter",
                "scope_kind": "captured_parent",
                "scope_epoch": "login",
                "account": {"type": "chatgpt", "email": "seat@example.test"},
                "workspace_routing": {
                    "chatgptAccountId": "workspace",
                    "backendOrigin": "https://chatgpt.com",
                    "accountRoutingOverride": "NO_CONSTRAINT",
                },
                "sequence": sequence,
                "observed_at": sequence,
                "kind": "rate_limit",
                "state": {"rateLimits": {"primary": {"usedPercent": used}}},
            },
        ) == {conv.id}

    def meter(router=index):
        [quota] = router.quotas(store.get_conversation(target.id), "alice")
        return quota.used_percent

    with account_authority_scope("alice", alice.account_generation):
        permissions.grant("alice", target.id, LEVEL_OWNER)
        report(target, 1, 10)
        report(source, 2, 20)
        permissions.grant("alice", source.id, LEVEL_OWNER)
        assert meter() == 10
        report(source, 3, 30)
        batch.assert_not_called()
        assert meter() == 30
        batch.assert_called_once_with([source.id])
        assert meter(RuntimeQuotaSharing(store, permissions, auth)) == 10
        saved = store.get_conversation(target.id)
        with workspace_scope(current_workspace_id() + 1):
            assert index.quotas(saved, "alice")[0].used_percent == 10
        store.clear_runner_id(source.id)
        assert store.set_runner_id(source.id, "new")
        assert meter() == 10
        assert not index.observe(
            source.id,
            "source",
            "alice",
            {
                "provider": "codex",
                "source_instance": "adapter",
                "sequence": 4,
                "kind": "account",
            },
        )
        report(store.get_conversation(source.id), 5, 50)
        assert meter() == 50

        work, personal = "a" * 32, "b" * 32
        store.set_labels(source.id, {HARNESS_ACCOUNT_LABEL: work})
        assert meter() == 10  # The previously indexed Default observation cannot be borrowed.
        report(store.get_conversation(source.id), 6, 60)
        assert meter() == 10
        store.set_labels(target.id, {HARNESS_ACCOUNT_LABEL: personal})
        report(store.get_conversation(target.id), 7, 10)
        report(store.get_conversation(source.id), 8, 80)
        assert meter() == 10
        store.set_labels(target.id, {HARNESS_ACCOUNT_LABEL: work})
        report(store.get_conversation(target.id), 9, 10)
        report(store.get_conversation(source.id), 10, 90)
        assert meter() == 90
        assert index.observe(
            source.id,
            "new",
            "alice",
            {
                "provider": "codex",
                "source_kind": "native",
                "source_instance": "adapter",
                "scope_kind": "captured_parent",
                "scope_epoch": "signed-out",
                "account": None,
                "sequence": 11,
                "observed_at": 11,
                "kind": "account",
            },
        ) == {source.id}
        assert meter() == 10
        assert index.quotas(store.get_conversation(source.id), "alice") == []

        backup = store.create_conversation(runner_id="backup")
        permissions.grant("alice", backup.id, LEVEL_OWNER)
        store.set_labels(backup.id, {HARNESS_ACCOUNT_LABEL: work})
        report(store.get_conversation(backup.id), 12, 50)
        report(store.get_conversation(source.id), 13, 85)
        assert meter() == 85
        store.clear_runner_id(source.id)
        store.set_labels(source.id, {HARNESS_ACCOUNT_LABEL: personal})
        assert meter() == 50
    assert meter() == 10
    assert accounts.delete_user("alice")
    replacement = accounts.create_user_with_password("alice", "replacement")
    with account_authority_scope("alice", replacement.account_generation):
        for conv in (source, target):
            permissions.grant("alice", conv.id, LEVEL_OWNER)
        assert meter() == 10


def test_unknown_account_and_claude_notifications_are_bounded(db_uri):
    store = SqlAlchemyConversationStore(db_uri)
    conv = store.create_conversation()
    observe_runtime_notice(
        store,
        conv.id,
        {
            "provider": "codex",
            "source_instance": "s",
            "kind": "rate_limit",
            "sequence": 1,
            "state": {"rateLimits": {"primary": {"usedPercent": 100}}},
        },
    )
    assert runtime_notices(store.get_conversation(conv.id)) == []
    for index in range(40):
        observe_runtime_notice(
            store,
            conv.id,
            {
                "provider": "claude",
                "source_instance": "claude-native:claude-s",
                "native_session_id": "native-a",
                "kind": "nativeNotification",
                "sequence": index,
                "observed_at": 100 + index,
                "source_event_id": str(index),
                "state": {
                    "message": f"Observed {index}",
                    "notification_type": "permission_prompt",
                    "request_id": f"request-{index}",
                    "blocking": index == 39,
                },
            },
        )
    rows = runtime_notices(store.get_conversation(conv.id))
    assert len(rows) == 32 and rows[-1].message == "Observed 39"
    assert rows[-1].native_subtype == "permission_prompt"
    assert rows[-1].request_id == "request-39"
    assert rows[-1].blocking is True and rows[-1].requires_action
    assert rows[-1].source_kind == "native" and rows[-1].observed_at == 139
    assert rows[-1].reset_at is None
    observe_runtime_notice(
        store,
        conv.id,
        {
            "provider": "claude",
            "source_instance": "claude-native:claude-s",
            "native_session_id": "native-b",
            "kind": "nativeNotification",
            "sequence": 40,
            "state": {"message": "New session"},
        },
    )
    assert [row.message for row in runtime_notices(store.get_conversation(conv.id))] == [
        "New session"
    ]


def test_claude_healthy_quota_is_not_a_notice_and_preserves_sdk_provenance(db_uri):
    store = SqlAlchemyConversationStore(db_uri)
    conv = store.create_conversation()
    base = {
        "provider": "claude",
        "source_instance": "claude-sdk:native-a",
        "source_kind": {},
        "native_session_id": "native-a",
        "kind": "rate_limit",
        "sequence": 1,
        "observed_at": 123.5,
    }
    assert observe_runtime_notice(
        store,
        conv.id,
        {
            **base,
            "state": {
                "status": "allowed",
                "rate_limit_type": "five_hour",
                "utilization": 0.42,
                "resets_at": 456,
            },
        },
    )
    saved = store.get_conversation(conv.id)
    assert runtime_notices(saved) == []
    [quota] = runtime_quotas(saved)
    assert quota.window == "five_hour"
    assert quota.used_percent == 42
    assert quota.reset_at == 456
    assert quota.status == "allowed"
    assert quota.observed_at == 123.5
    assert quota.source_kind == "sdk"

    assert observe_runtime_notice(
        store,
        conv.id,
        {
            **base,
            "sequence": 2,
            "state": {"status": "allowed_warning", "utilization": float("inf")},
        },
    )
    [notice] = runtime_notices(store.get_conversation(conv.id))
    assert notice.category == "quota" and notice.blocking is None
    assert not notice.requires_action
    [quota] = runtime_quotas(store.get_conversation(conv.id))
    assert quota.used_percent is None


def _claude_limits(sequence: int, windows: dict, **overrides) -> dict:
    return {
        "provider": "claude",
        "source_instance": "claude-native:native-a",
        "source_kind": "native",
        "native_session_id": "native-a",
        "kind": "rate_limit",
        "sequence": sequence,
        "observed_at": 1_000,
        "state": {"rate_limits": windows},
        **overrides,
    }


@pytest.mark.parametrize("provider", ["claude", "codex"])
def test_linked_plan_windows_follow_current_identity_across_machines(
    db_uri, provider, monkeypatch
):
    from omnigent.db.account_authority import account_authority_scope
    from omnigent.runtime import session_stream
    from omnigent.server.accounts_store import SqlAlchemyAccountStore
    from omnigent.server.auth import LEVEL_OWNER, UnifiedAuthProvider
    from omnigent.server.runtime_quota_sharing import RuntimeQuotaSharing
    from omnigent.server.session_harness_accounts import HARNESS_ACCOUNT_LABEL
    from omnigent.stores.harness_identity_store import Profile
    from omnigent.stores.host_store import HostStore
    from omnigent.stores.permission_store.sqlalchemy_store import SqlAlchemyPermissionStore

    store = SqlAlchemyConversationStore(db_uri)
    permissions = SqlAlchemyPermissionStore(db_uri)
    hosts = HostStore(db_uri)
    identities = hosts.harness_identities
    user = SqlAlchemyAccountStore(db_uri).create_user_with_password("alice", "fixture")
    index = RuntimeQuotaSharing(store, permissions, UnifiedAuthProvider(source="accounts"))
    harness = f"{provider}-native"
    reset = 4_000_000_000

    def report(chat, sequence, used, cycle=reset, routing="workspace", *, login=False):
        if provider == "claude":
            observation = _claude_limits(
                sequence,
                {
                    "five_hour": {
                        "used_percentage": used,
                        "resets_at": cycle,
                        "observed_at": sequence,
                    }
                },
            )
        else:
            observation = {
                "provider": "codex",
                "source_kind": "native",
                "source_instance": "adapter",
                "scope_kind": "captured_parent",
                "scope_epoch": "login",
                "account": {"type": "chatgpt", "email": "seat@example.test"},
                "workspace_routing": {
                    "chatgptAccountId": routing,
                    "backendOrigin": "https://chatgpt.com",
                    "accountRoutingOverride": "NO_CONSTRAINT",
                },
                "sequence": sequence,
                "observed_at": sequence,
                "kind": "rate_limit",
                "state": {"rateLimits": {"primary": {"usedPercent": used, "resetsAt": cycle}}},
            }
        if login:
            observation.update(
                kind="account", state={}, harness_account_id=chat.labels.get(HARNESS_ACCOUNT_LABEL)
            )
        return index.observe(chat.id, chat.runner_id, "alice", observation, hosts)

    with account_authority_scope("alice", user.account_generation):

        def chat(host, account, identity=None):
            hosts.upsert_on_connect(host, host, "alice")
            identities.link(
                "alice",
                identities.read("alice").revision,
                harness,
                Profile(host_id=host, account_id=account),
                name="Same name",
                identity_id=identity,
            )
            conv = store.create_conversation(
                runner_id=host,
                host_id=host,
                workspace="/work",
                harness_override=harness,
                labels={HARNESS_ACCOUNT_LABEL: account} if account else {},
            )
            permissions.grant("alice", conv.id, LEVEL_OWNER)
            return conv

        target = chat("1" * 32, None)
        identity = identities.read("alice").identities[0].id
        source = chat("2" * 32, "a" * 32, identity)
        separate = chat("3" * 32, "a" * 32)
        cold = chat("4" * 32, "b" * 32, identity)
        monkeypatch.setattr(session_stream, "has_subscribers", lambda sid: sid == target.id)

        def quotas():
            return index.quotas(store.get_conversation(target.id), "alice", hosts)

        report(target, 10, 5)
        report(source, 15, 98, cycle=12)
        assert quotas()[0].used_percent == 5
        assert target.id in report(source, 20, 45)
        assert target.id not in report(separate, 30, 95)
        [shared] = quotas()
        assert (shared.used_percent, shared.observed_at) == (45, 20)
        assert runtime_quotas(store.get_conversation(target.id))[0].used_percent == 5

        def restarted():
            return RuntimeQuotaSharing(store, permissions, UnifiedAuthProvider(source="accounts"))

        def cold_quotas(router):
            return router.quotas(store.get_conversation(cold.id), "alice", HostStore(db_uri))

        # A link alone never confirms a login. An authenticated account event
        # does, even when the new runner hasn't seen a single allowance window.
        assert cold_quotas(index) == []
        if provider == "codex":
            report(cold, 0, None, routing="other-workspace", login=True)
        else:
            index.observe(
                cold.id,
                cold.runner_id,
                "alice",
                _claude_limits(0, {}, kind="account", state={}, harness_account_id="c" * 32),
                hosts,
            )
        assert cold_quotas(restarted()) == []
        report(cold, 1, None, login=True)
        assert cold_quotas(index)[0].used_percent == 45
        assert cold_quotas(restarted())[0].used_percent == 45
        permissions.revoke("alice", source.id)
        assert cold_quotas(restarted())[0].used_percent == 5
        permissions.grant("alice", source.id, LEVEL_OWNER)
        permissions.revoke("alice", cold.id)
        assert cold_quotas(restarted()) == []
        permissions.grant("alice", cold.id, LEVEL_OWNER)
        assert runtime_quotas(store.get_conversation(cold.id)) == []
        changed = store.get_conversation(cold.id)
        changed.harness_override = "claude-native" if provider == "codex" else "codex-native"
        assert restarted().quotas(changed, "alice", hosts) == []
        store.set_labels(cold.id, {HARNESS_ACCOUNT_LABEL: "c" * 32})
        assert cold_quotas(restarted()) == []
        store.set_labels(cold.id, {HARNESS_ACCOUNT_LABEL: "b" * 32})
        store.clear_runner_id(cold.id)
        assert store.set_runner_id(cold.id, "replacement")
        assert cold_quotas(restarted()) == []
        if provider == "codex":
            report(source, 31, 77, routing="different")
            assert quotas()[0].used_percent == 5
        else:
            index.observe(
                source.id,
                source.runner_id,
                "alice",
                _claude_limits(
                    50, {}, kind="nativeNotification", state={"message": "Approval needed"}
                ),
                hosts,
            )
            assert quotas()[0].used_percent == 45
            assert not runtime_notices(store.get_conversation(target.id))
        report(source, 32, None, reset + 100)
        assert quotas()[0].used_percent is None
        report(source, 33, 1, reset + 100)
        assert quotas()[0].used_percent == 1
        report(target, 34, 96, cycle=30)
        assert quotas()[0].used_percent == 1
        report(target, 35, 5, reset + 100)
        report(source, 36, 7, reset + 100)
        assert quotas()[0].used_percent == 7
        assert (
            restarted().quotas(store.get_conversation(target.id), "alice", hosts)[0].used_percent
            == 7
        )
        identities.unlink("alice", identity, source.host_id)
        assert quotas()[0].used_percent == 5
        assert (
            restarted().quotas(store.get_conversation(target.id), "alice", hosts)[0].used_percent
            == 5
        )
        report(source, 37, 88)
        assert quotas()[0].used_percent == 5


def test_claude_native_windows_persist_together_and_follow_each_snapshot(db_uri):
    store = SqlAlchemyConversationStore(db_uri)
    conv = store.create_conversation()
    five_hour = {"used_percentage": 6, "resets_at": 2_000, "observed_at": 900}
    seven_day = {"used_percentage": 2, "resets_at": 9_000, "observed_at": 800}
    assert observe_runtime_notice(
        store, conv.id, _claude_limits(50, {"five_hour": five_hour, "seven_day": seven_day})
    )
    # A new store reads the saved row, as a reload or server restart does.
    saved = SqlAlchemyConversationStore(db_uri).get_conversation(conv.id)
    quotas = runtime_quotas(saved)
    assert [(q.window, q.used_percent, q.reset_at, q.observed_at) for q in quotas] == [
        ("five_hour", 6, 2_000, 900),
        ("seven_day", 2, 9_000, 800),
    ]
    assert {q.source_kind for q in quotas} == {"native"}
    assert runtime_notices(saved) == []

    # The hook feed has its own clock: an earlier hook still arrives and keeps the limits.
    assert observe_runtime_notice(
        store,
        conv.id,
        _claude_limits(
            40,
            {},
            kind="nativeNotification",
            observed_at=950,
            state={"message": "Permission needed"},
        ),
    )
    saved = store.get_conversation(conv.id)
    assert [row.message for row in runtime_notices(saved)] == ["Permission needed"]
    assert len(runtime_quotas(saved)) == 2
    assert not observe_runtime_notice(store, conv.id, _claude_limits(50, {}))

    assert observe_runtime_notice(
        store,
        conv.id,
        _claude_limits(60, {"seven_day": {"used_percentage": 250, "resets_at": 9_000}}),
    )
    [quota] = runtime_quotas(store.get_conversation(conv.id))
    assert (quota.window, quota.used_percent, quota.reset_at) == ("seven_day", None, 9_000)

    assert observe_runtime_notice(store, conv.id, _claude_limits(70, {}))
    saved = store.get_conversation(conv.id)
    assert runtime_quotas(saved) == []
    assert len(runtime_notices(saved)) == 1


def test_claude_native_limits_disappear_when_an_account_switch_retires_the_runner(db_uri):
    store = SqlAlchemyConversationStore(db_uri)
    conv = store.create_conversation()
    store.set_runner_id(conv.id, "runner-a")
    window = {"used_percentage": 80, "observed_at": 900}
    assert observe_runtime_notice(store, conv.id, _claude_limits(1, {"five_hour": window}))
    assert len(runtime_quotas(store.get_conversation(conv.id))) == 1

    store.clear_runner_id(conv.id)
    assert runtime_quotas(store.get_conversation(conv.id)) == []
    store.set_runner_id(conv.id, "runner-b")
    assert runtime_quotas(store.get_conversation(conv.id)) == []

    window = {"used_percentage": 5, "observed_at": 950}
    assert observe_runtime_notice(store, conv.id, _claude_limits(2, {"five_hour": window}))
    [quota] = runtime_quotas(store.get_conversation(conv.id))
    assert quota.used_percent == 5


@pytest.mark.parametrize("change", [{"rate_limit_type": "seven_day"}, {"resets_at": 200}])
def test_claude_sparse_new_window_has_no_previous_utilization(db_uri, change):
    store = SqlAlchemyConversationStore(db_uri)
    conv = store.create_conversation()
    initial = {"rate_limit_type": "five_hour", "resets_at": 100, "utilization": 0.9}
    for sequence, state in enumerate((initial, change)):
        assert observe_runtime_notice(
            store,
            conv.id,
            {
                "provider": "claude",
                "source_instance": "claude-sdk:session",
                "native_session_id": "session",
                "kind": "rate_limit",
                "sequence": sequence,
                "state": {"status": "allowed", **state},
            },
        )
    [quota] = runtime_quotas(store.get_conversation(conv.id))
    assert quota.used_percent is None
    assert quota.reset_at == change.get("resets_at")


@pytest.mark.parametrize(
    "phase,expected",
    [
        ("commentary", "commentary"),
        ("final_answer", "final_answer"),
        ("partial_answer", None),
        (None, None),
        ({}, None),
    ],
)
def test_message_phase_retains_only_known_boundaries(phase, expected):
    from omnigent.entities.conversation import MessageData

    assert MessageData(role="assistant", agent="test", content=[], phase=phase).phase == expected
