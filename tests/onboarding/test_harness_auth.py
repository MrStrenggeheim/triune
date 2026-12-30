# Modified for Triune.
"""Tests for the non-interactive credential-write core (``harness_auth.py``).

Covers the security-critical invariants of the UI-driven auth path: the raw
secret never lands in ``config.yaml`` (only a ``keychain:`` reference), the
provider entry is written correctly for key / gateway / adopt, the first
provider on a family becomes the default, unsupported families / kinds are
rejected, and readiness flips to configured after a write.
"""

from __future__ import annotations

import json
import logging
import os
from pathlib import Path

import pytest

import triune.onboarding.harness_auth as ha
from triune.onboarding import secrets
from triune.onboarding.provider_config import (
    default_provider_for_harness,
    load_config,
)


@pytest.fixture(autouse=True)
def _isolate_config_and_secrets(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    """Point config home + the secret store at a tmp dir, force the file backend.

    Keeps every write off the developer's real ``~/.triune`` and OS keychain,
    and makes the file backend deterministic so a written secret is inspectable
    (to prove it never leaks into ``config.yaml``).
    """
    monkeypatch.setenv("TRIUNE_CONFIG_HOME", str(tmp_path))
    monkeypatch.setenv("TRIUNE_DISABLE_KEYRING", "1")


def _config_text(tmp_path: Path) -> str:
    cfg = Path(tmp_path) / "config.yaml"
    return cfg.read_text() if cfg.exists() else ""


@pytest.mark.parametrize(
    "original",
    [
        b"api_key: [synthetic-private\n",
        b"\xff\xfe\xff",
        b"false\n",
        b"null\n",
        b"[]\n",
        b"providers: []\n",
        b"providers: {}\nproviders: {}\n",
        b"providers: {a: {kind: subscription, cli: claude, cli: codex}}\n",
        b"providers:\n  openai: {kind: synthetic-private}\n",
        b"providers:\n  a: {kind: subscription, cli: claude, default: true}\n"
        b"  b: {kind: subscription, cli: claude, default: true}\n",
    ],
)
def test_setup_rejects_bad_config_before_store_or_adoption(
    original: bytes,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
) -> None:
    caplog.set_level(logging.DEBUG)
    path = tmp_path / "config.yaml"
    path.write_bytes(original)
    monkeypatch.setenv("OPENAI_API_KEY", "synthetic-private")
    monkeypatch.setattr(secrets, "store_secret", lambda *_: pytest.fail("unexpected store"))
    for result in (
        ha.store_harness_credential(family="openai", kind="key", secret="synthetic-private"),
        ha.adopt_env_credential(family="openai", env_var="OPENAI_API_KEY"),
    ):
        assert not result.stored
        assert "synthetic-private" not in str(result)
    assert "synthetic-private" not in caplog.text
    assert path.read_bytes() == original


@pytest.mark.parametrize("failure", ["read", "store", "fsync", "replace"])
def test_rotation_failure_preserves_previous_gateway_and_key(
    failure: str, tmp_path: Path, monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    caplog.set_level(logging.DEBUG)
    path = tmp_path / "config.yaml"
    path.write_text(
        "auto_open_conversation: false\nproviders:\n"
        "  openai-gateway:\n    kind: gateway\n    default: [openai, pi]\n"
        "    openai: {base_url: https://old.invalid, api_key_ref: 'keychain:openai-gateway'}\n"
    )
    before = path.read_bytes()
    slots = {"openai-gateway": "previous"}
    calls = []

    def fail(*args: object) -> None:
        raise OSError("synthetic-private")

    def store(name: str, value: str) -> None:
        calls.append(name)
        slots[name] = value
        if failure == "store":
            fail()

    monkeypatch.setattr(secrets, "active_backend", lambda: secrets.KEYRING_BACKEND)
    monkeypatch.setattr(secrets, "store_secret", store)
    monkeypatch.setattr(secrets, "delete_secret", slots.pop)
    with monkeypatch.context() as fault:
        if failure == "read":
            fault.setattr(Path, "read_bytes", fail)
        if failure in ("fsync", "replace"):
            fault.setattr(os, failure, fail)
        result = ha.store_harness_credential(
            family="openai",
            kind="gateway",
            secret="synthetic-private",
            base_url="https://new.invalid",
        )
    assert not result.stored
    assert "synthetic-private" not in str(result) + caplog.text
    assert len(calls) == (0 if failure == "read" else 1)
    assert "openai-gateway" not in calls
    assert slots == {"openai-gateway": "previous"}
    assert path.read_bytes() == before
    assert not list(tmp_path.glob(".config.yaml.*"))


def test_rotation_keeps_shared_key_and_ignores_session_overlay(tmp_path: Path) -> None:
    from triune.inference_config import inference_config_scope

    path = tmp_path / "config.yaml"
    target = tmp_path / "settings.yaml"
    path.symlink_to(target)
    target.write_text(
        "auto_open_conversation: false\nproviders:\n"
        "  openai-gateway:\n    kind: gateway\n    default: [openai, pi]\n"
        "    openai: {base_url: https://old.invalid, api_key_ref: 'keychain:openai-gateway'}\n"
        "  other:\n    kind: gateway\n    default: true\n"
        "    anthropic: {base_url: https://old.invalid, api_key_ref: 'keychain:openai-gateway'}\n"
    )
    secrets.store_secret("openai-gateway", "previous")
    with inference_config_scope({"providers": {}, "inference": {"session": "transient"}}):
        result = ha.store_harness_credential(
            family="openai", kind="gateway", secret="replacement", base_url="https://new.invalid"
        )
    assert result.stored
    assert path.is_symlink() and "replacement" not in target.read_text()
    config = load_config()
    assert config["auto_open_conversation"] is False
    assert "inference" not in config
    for harness in ("codex", "pi"):
        provider = default_provider_for_harness(config, harness)
        assert provider is not None
        family = provider.family("openai")
        assert family is not None and family.base_url == "https://new.invalid"
        assert family.api_key == "replacement"
    other = default_provider_for_harness(config, "claude-native")
    assert other is not None
    family = other.family("anthropic")
    assert family is not None and family.api_key == "previous"


def test_custom_destination_requires_gateway(tmp_path: Path) -> None:
    result = ha.store_harness_credential(
        family="openai", kind="key", secret="synthetic-private", base_url="https://proxy.invalid"
    )
    assert not result.stored
    assert not _config_text(tmp_path)
    assert not (tmp_path / "secrets.json").exists()


def test_concurrent_edit_during_rotation_survives(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    path = tmp_path / "config.yaml"
    assert ha.store_harness_credential(family="openai", kind="key", secret="old").stored
    before = path.read_bytes()
    updated = before + b"auto_open_conversation: false\n"
    store = secrets.store_secret

    def store_and_edit(name: str, secret: str) -> None:
        store(name, secret)
        path.write_bytes(updated)

    monkeypatch.setattr(secrets, "store_secret", store_and_edit)
    assert not ha.store_harness_credential(family="openai", kind="key", secret="new").stored
    assert path.read_bytes() == updated
    assert json.loads((tmp_path / "secrets.json").read_text()) == {"openai": "old"}


def test_retired_inputs_leave_stored_credentials_untouched(tmp_path: Path) -> None:
    from triune.onboarding.secrets import load_secret

    assert ha.store_harness_credential(family="openai", kind="key", secret="initial").stored
    before = _config_text(tmp_path)
    result = ha.store_harness_credential(
        family="openai", kind="key", secret="new", default_model="system.ai.model"
    )
    assert not result.stored and result.reason and "setup" in result.reason
    assert load_secret("openai") == "initial"
    assert _config_text(tmp_path) == before

    retired = "providers:\n  openai: {kind: databricks, profile: old}\n"
    (tmp_path / "config.yaml").write_text(retired)
    result = ha.store_harness_credential(family="openai", kind="key", secret="new")
    assert not result.stored
    assert load_secret("openai") == "initial"
    assert _config_text(tmp_path) == retired


@pytest.mark.parametrize(
    "env_var,provider,url",
    [
        ("OPENAI_API_KEY", "openai", "https://proxy.example/team/v1"),
        ("TRIUNE_OPENROUTER_API_KEY", "openrouter", "https://openrouter.ai/api/v1"),
    ],
)
def test_adopt_keeps_the_detected_endpoint(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, env_var: str, provider: str, url: str
) -> None:
    monkeypatch.setenv(env_var, "sample-key")
    monkeypatch.setenv("OPENAI_BASE_URL", "https://proxy.example/team/v1")
    assert not ha.adopt_env_credential(family="anthropic", env_var=env_var).stored
    assert not _config_text(tmp_path)
    result = ha.adopt_env_credential(family="openai", env_var=env_var)
    assert result.stored and result.provider_name == provider
    entry = default_provider_for_harness(load_config(), "codex")
    assert entry is not None
    assert entry.families["openai"].base_url == url
    assert entry.families["openai"].api_key_ref == f"env:{env_var}"
    assert "sample-key" not in _config_text(tmp_path)


def test_store_key_writes_reference_never_raw_secret(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    """A stored API key lands in the secret store; config holds only a ref."""
    result = ha.store_harness_credential(
        family="anthropic",
        kind="key",
        secret="sk-ant-SECRET-VALUE",
        default_model="claude-sonnet-4-6",
    )
    assert result.stored is True
    assert result.provider_name == "anthropic"

    cfg = load_config()
    entry = cfg["providers"]["anthropic"]  # type: ignore[index]
    assert entry["kind"] == "key"
    assert entry["anthropic"]["api_key_ref"] == "keychain:anthropic"
    assert entry["anthropic"]["models"]["default"] == "claude-sonnet-4-6"
    # The raw secret must NOT appear anywhere in the on-disk config.
    assert "sk-ant-SECRET-VALUE" not in _config_text(tmp_path)
    assert "sk-ant-SECRET-VALUE" not in json.dumps(cfg)
    # First provider on the family becomes the default.
    assert entry["default"] is True


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-c025646c835980"
)
def test_store_key_makes_default_only_when_unset(monkeypatch: pytest.MonkeyPatch) -> None:
    """A second key on a family does not steal an existing default."""
    ha.store_harness_credential(family="openai", kind="key", secret="sk-one")
    # A gateway on the same family added after must not become the new default.
    ha.store_harness_credential(
        family="openai", kind="gateway", secret="gw-two", base_url="https://gw.example/v1"
    )
    cfg = load_config()
    providers = cfg["providers"]  # type: ignore[index]
    # The first (key) keeps the default; the gateway does not claim it.
    assert providers["openai"].get("default") is True
    assert providers["openai-gateway"].get("default") in (None, False)


def test_store_gateway_writes_base_url_and_ref(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    """A gateway entry carries base_url + a keychain ref, never the raw token."""
    result = ha.store_harness_credential(
        family="openai",
        kind="gateway",
        secret="or-GATEWAY-TOKEN",
        base_url="https://openrouter.ai/api/v1",
        wire_api="chat",
        default_model="qwen/qwen3",
    )
    assert result.stored is True
    cfg = load_config()
    entry = cfg["providers"]["openai-gateway"]  # type: ignore[index]
    assert entry["kind"] == "gateway"
    assert entry["openai"]["base_url"] == "https://openrouter.ai/api/v1"
    assert entry["openai"]["api_key_ref"] == "keychain:openai-gateway"
    assert entry["openai"]["wire_api"] == "chat"
    assert "or-GATEWAY-TOKEN" not in _config_text(tmp_path)


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-d8b03fd43e428b"
)
def test_store_rejects_unsupported_family() -> None:
    """A family outside the UI-auth set is refused (no write)."""
    result = ha.store_harness_credential(family="gemini", kind="key", secret="x")
    assert result.stored is False
    assert result.provider_name is None
    assert result.reason is not None and "family" in result.reason


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-2c4d3c1799564e"
)
def test_store_rejects_empty_secret() -> None:
    """A blank secret is refused before touching the store."""
    result = ha.store_harness_credential(family="anthropic", kind="key", secret="   ")
    assert result.stored is False
    assert result.reason == "no credential provided"


def test_store_gateway_requires_base_url() -> None:
    """A gateway without a base_url is refused."""
    result = ha.store_harness_credential(family="openai", kind="gateway", secret="tok")
    assert result.stored is False
    assert result.reason is not None and "base_url" in result.reason


def test_store_gateway_rejects_non_http_base_url() -> None:
    """A gateway base_url that isn't http(s):// is refused (no malformed entry)."""
    result = ha.store_harness_credential(
        family="openai", kind="gateway", secret="tok", base_url="ftp://gw.example/v1"
    )
    assert result.stored is False
    assert result.reason is not None and "http" in result.reason


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-c47ffce5b05beb"
)
def test_store_flips_readiness_to_configured(monkeypatch: pytest.MonkeyPatch) -> None:
    """After a successful write, the provider resolves for the harness family."""
    assert default_provider_for_harness(load_config(), "claude-native") is None
    ha.store_harness_credential(family="anthropic", kind="key", secret="sk-ant-x")
    assert default_provider_for_harness(load_config(), "claude-native") is not None


def _seed_subscription_defaults(tmp_path: Path) -> None:
    """Write a config whose anthropic + openai family defaults are subscription
    CLI logins — the shape a user who ran `claude auth login` / `codex login`
    ends up with, and the case that stranded Pi."""
    (Path(tmp_path) / "config.yaml").write_text(
        "providers:\n"
        "  claude: {cli: claude, default: true, kind: subscription}\n"
        "  codex: {cli: codex, default: true, kind: subscription}\n"
    )


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-74a19c7aec7045"
)
def test_store_key_makes_pi_ready_despite_subscription_default(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    """A pi credential must make Pi resolvable even when the anthropic family
    default is a subscription login Pi can't use.

    Regression: Pi consumes the anthropic family but has no CLI login, so it
    depends on a triune-managed provider. With a pre-existing subscription
    default, the new key was written as a non-default sibling and Pi's resolver
    (which skips subscription) fell through to nothing — Pi stayed "needs-auth"
    after a successful write. The write now also pins the key as Pi's own
    default (pi-scoped), without disturbing Claude's subscription.
    """
    _seed_subscription_defaults(tmp_path)
    assert default_provider_for_harness(load_config(), "pi") is None

    result = ha.store_harness_credential(family="anthropic", kind="key", secret="sk-ant-pi")
    assert result.stored is True

    cfg = load_config()
    # Pi now resolves a usable (non-subscription) provider…
    pi_provider = default_provider_for_harness(cfg, "pi")
    assert pi_provider is not None and pi_provider.kind != "subscription"
    # …while Claude's own subscription default is left intact.
    claude_provider = default_provider_for_harness(cfg, "claude-native")
    assert claude_provider is not None and claude_provider.kind == "subscription"


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-ad85ae9f102e56"
)
def test_adopt_makes_pi_ready_despite_subscription_default(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    """Same pi-scope pin applies to the adopt path (env-var credential)."""
    _seed_subscription_defaults(tmp_path)
    monkeypatch.setenv("ANTHROPIC_API_KEY", "sk-ant-present")
    result = ha.adopt_env_credential(family="anthropic", env_var="ANTHROPIC_API_KEY")
    assert result.stored is True
    pi_provider = default_provider_for_harness(load_config(), "pi")
    assert pi_provider is not None and pi_provider.kind != "subscription"


def test_adopt_env_credential_writes_env_reference(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    """Adopt writes an ``env:<VAR>`` reference — never reads the value."""
    monkeypatch.setenv("ANTHROPIC_API_KEY", "sk-ant-present")  # var must be set to adopt
    result = ha.adopt_env_credential(family="anthropic", env_var="ANTHROPIC_API_KEY")
    assert result.stored is True
    cfg = load_config()
    entry = cfg["providers"]["anthropic"]  # type: ignore[index]
    assert entry["anthropic"]["api_key_ref"] == "env:ANTHROPIC_API_KEY"
    # The reference is stored, not the value.
    assert "sk-ant-present" not in _config_text(tmp_path)


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-7770cea9f907d3"
)
def test_adopt_rejects_unset_env_var(monkeypatch: pytest.MonkeyPatch) -> None:
    """Adopting a var that isn't set on the host is refused (no dangling ref)."""
    monkeypatch.delenv("OPENAI_API_KEY", raising=False)
    result = ha.adopt_env_credential(family="openai", env_var="OPENAI_API_KEY")
    assert result.stored is False
    assert result.reason is not None and "not set" in result.reason


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-c7458366ef2f42"
)
def test_adopt_rejects_unsupported_family() -> None:
    """Adopt refuses a family outside the UI-auth set."""
    result = ha.adopt_env_credential(family="gemini", env_var="GEMINI_API_KEY")
    assert result.stored is False


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-b70ddafdc8e865"
)
def test_detect_adoptable_credentials_only_env_key_families(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Detection surfaces only env-var key creds for the UI-auth families."""

    class _P:
        def __init__(self, family: str, kind: str, source: str) -> None:
            self.family = family
            self.kind = kind
            self.source = source

    monkeypatch.setattr(
        "triune.onboarding.ambient.detect_providers",
        lambda: [
            _P("anthropic", "key", "$ANTHROPIC_API_KEY"),  # kept
            _P("anthropic", "key", "$CLAUDE_CODE_USE_VERTEX"),  # flag, not an API key
            _P("openai", "key", "$DATABRICKS_TOKEN"),  # unsupported credential
            _P("openai", "key", "claude CLI login"),  # dropped (not an env var)
            _P("gemini", "key", "$GEMINI_API_KEY"),  # dropped (unsupported family)
            _P("anthropic", "subscription", "$X"),  # dropped (not key kind)
        ],
    )
    detected = ha.detect_adoptable_credentials()
    assert [(d.family, d.env_var) for d in detected] == [("anthropic", "ANTHROPIC_API_KEY")]


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-ed8054256ccd8b"
)
def test_detect_adoptable_credentials_never_raises(monkeypatch: pytest.MonkeyPatch) -> None:
    """A detection failure yields an empty list, not an exception."""
    monkeypatch.setattr(
        "triune.onboarding.ambient.detect_providers",
        lambda: (_ for _ in ()).throw(RuntimeError("boom")),
    )
    assert ha.detect_adoptable_credentials() == []
