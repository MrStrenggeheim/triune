# Modified for Triune.
"""Worker model resolution and discovery using isolated provider configurations."""

from __future__ import annotations

import json
import logging
import os
import re
import time
from collections.abc import Iterator
from pathlib import Path
from types import SimpleNamespace

import httpx
import pytest
from cachetools import TTLCache

import triune.models.model_catalog as model_catalog
from triune.models.codex_model_vocabulary import codex_spawn_model
from triune.models.model_catalog import (
    ModelEntry,
    ModelListing,
    ResolvedModelProvider,
    catalog_for_spec,
    catalog_model_entries,
    list_models_for_worker,
    model_configuration_source,
    model_family_token,
    resolve_catalog_model,
    resolve_model_provider,
    spec_harness,
)
from triune.models.model_fallbacks import _BACKGROUND_TITLE_FALLBACKS, CODEX_DEFAULT_MODEL
from triune.models.model_metadata import (
    ModelCapability,
    ModelCostTier,
    ModelIntent,
    ModelMetadata,
    ModelReasoningMetadata,
    ModelReasoningMode,
    ModelWireAPI,
)
from triune.models.model_resolver import ModelResolutionError, ModelResolutionSource
from triune.onboarding.ambient import DetectedProvider
from triune.onboarding.providers import ModelInfo
from triune.spec.types import AgentSpec, ApiKeyAuth, ExecutorSpec, ProviderAuth


@pytest.fixture(autouse=True)
def _fresh_catalog_cache() -> Iterator[None]:
    """Reset the module TTL cache so tests never replay each other's listings.

    :yields: None.
    """
    model_catalog.clear_model_catalog_cache()
    yield
    model_catalog.clear_model_catalog_cache()


@pytest.fixture(autouse=True)
def _no_ambient_detection(monkeypatch: pytest.MonkeyPatch) -> None:
    """Disable ambient credential detection for hermetic resolution.

    Without this, a dev box's env keys / CLI logins leak into the
    no-explicit-default fallthrough and resolution becomes
    machine-dependent.

    :param monkeypatch: Pytest monkeypatch fixture.
    """
    monkeypatch.setattr("triune.onboarding.detected.detect_providers", list)
    for name in (
        "OPENAI_CUSTOM_HEADERS",
        "OPENAI_BASE_URL",
        "HARNESS_OPENAI_AGENTS_API_KEY",
        "HARNESS_OPENAI_AGENTS_GATEWAY_AUTH_COMMAND",
        "HARNESS_OPENAI_AGENTS_GATEWAY_BASE_URL",
    ):
        monkeypatch.delenv(name, raising=False)


def _isolate_config(monkeypatch: pytest.MonkeyPatch, tmp_path: Path, yaml_text: str) -> None:
    """Point the provider config layer at an isolated config file.

    :param monkeypatch: Pytest monkeypatch fixture.
    :param tmp_path: Per-test temp dir to hold ``config.yaml``.
    :param yaml_text: The config file contents, e.g. a ``providers:`` block.
    """
    monkeypatch.setenv("TRIUNE_CONFIG_HOME", str(tmp_path))
    monkeypatch.setenv("TRIUNE_DISABLE_KEYRING", "1")
    (tmp_path / "config.yaml").write_text(yaml_text)


def _worker_spec(harness: str, **executor_kwargs: object) -> AgentSpec:
    """Build a real worker spec declaring *harness*.

    :param harness: The worker harness, e.g. ``"claude-native"``.
    :param executor_kwargs: Extra :class:`ExecutorSpec` fields, e.g.
        ``auth=ProviderAuth(name="local")``.
    :returns: An :class:`AgentSpec` shaped like a polly worker.
    """
    return AgentSpec(
        spec_version=1,
        name="worker",
        executor=ExecutorSpec(type="triune", config={"harness": harness}, **executor_kwargs),  # type: ignore[arg-type]
    )


@pytest.mark.parametrize("cache_state", ["fresh", "stale", "missing"])
@pytest.mark.parametrize(
    "provider_config",
    ["{}", "providers:\n  claude:\n    kind: subscription\n    cli: claude\n    default: true\n"],
    ids=["unconfigured", "subscription"],
)
def test_managed_claude_gateway_uses_native_catalog(
    cache_state: str, provider_config: str, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from triune.harnesses.claude_native.main import claude_catalog_fingerprint
    from triune.models import model_catalog_store

    _isolate_config(monkeypatch, tmp_path, provider_config)
    managed_settings = tmp_path / "managed-settings.json"
    managed_settings.write_text(
        json.dumps(
            {
                "env": {"ANTHROPIC_BASE_URL": "https://gateway.example/anthropic"},
                "apiKeyHelper": "echo test-token",
            }
        )
    )
    monkeypatch.setattr(
        "triune.onboarding.ambient.CLAUDE_CODE_MANAGED_SETTINGS_PATHS", (managed_settings,)
    )
    monkeypatch.setattr(model_catalog_store, "_data_dir", lambda: tmp_path)
    model_id = "team/claude-sonnet-5-5[1m]"
    fingerprint = claude_catalog_fingerprint(None)
    if cache_state != "missing":
        model_catalog_store.write_catalog(
            "claude-native",
            fingerprint,
            [
                {"id": "sonnet", "model": model_id, "isDefault": True},
                {"id": model_id, "model": model_id},
            ],
        )
        if cache_state == "stale":
            old = time.time() - model_catalog_store.CATALOG_STALE_AFTER_S - 60
            os.utime(model_catalog_store.catalog_path("claude-native", fingerprint), (old, old))
    spec = _worker_spec("claude-native")

    provider = resolve_model_provider(spec, "claude-native")
    assert provider.kind == "cli-config"
    assert provider.cli == "claude"
    assert provider.base_url == "https://gateway.example/anthropic"
    listing = list_models_for_worker(spec, "claude-native")
    assert listing.source == ("static" if cache_state == "missing" else "cli")
    assert listing.verified is (cache_state == "fresh")
    assert [model.id for model in listing.models] == (
        [] if cache_state == "missing" else [model_id]
    )
    assert "no usable model provider" not in listing.note


@pytest.mark.parametrize("harness", ["claude-native", "native-claude", "claude-sdk"])
def test_managed_claude_gateway_preserves_explicit_provider(
    harness: str, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _isolate_config(monkeypatch, tmp_path, "{}")
    managed_settings = tmp_path / "managed-settings.json"
    managed_settings.write_text(
        json.dumps(
            {
                "env": {"ANTHROPIC_BASE_URL": "https://gateway.example/anthropic"},
                "apiKeyHelper": "echo test-token",
            }
        )
    )
    monkeypatch.setattr(
        "triune.onboarding.ambient.CLAUDE_CODE_MANAGED_SETTINGS_PATHS", (managed_settings,)
    )
    spec = _worker_spec(harness, auth=ApiKeyAuth(api_key="explicit"))

    provider = resolve_model_provider(spec, harness)
    assert provider.kind == "key"
    assert provider.api_key == "explicit"
    unconfigured = resolve_model_provider(_worker_spec(harness), harness)
    assert unconfigured.kind == ("none" if harness == "claude-sdk" else "cli-config")
    monkeypatch.delenv("TRIUNE_TEST_MISSING_KEY", raising=False)
    (tmp_path / "config.yaml").write_text(
        "providers:\n  explicit:\n    kind: key\n    anthropic:\n"
        "      base_url: https://api.anthropic.com\n"
        "      api_key: $TRIUNE_TEST_MISSING_KEY\n"
    )
    unusable = _worker_spec(harness, auth=ProviderAuth(name="explicit"))
    assert resolve_model_provider(unusable, harness).kind == "none"


def test_managed_claude_gateway_keeps_ambient_key_label(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Managed CLI settings preserve an explicitly detected key route."""
    _isolate_config(monkeypatch, tmp_path, "{}")
    managed_settings = tmp_path / "managed-settings.json"
    managed_settings.write_text(
        json.dumps(
            {
                "env": {"ANTHROPIC_BASE_URL": "https://gateway.example/anthropic"},
                "apiKeyHelper": "echo test-token",
            }
        )
    )
    monkeypatch.setattr(
        "triune.onboarding.ambient.CLAUDE_CODE_MANAGED_SETTINGS_PATHS", (managed_settings,)
    )
    monkeypatch.setenv("ANTHROPIC_API_KEY", "sk-ant-fake")
    monkeypatch.setattr(
        "triune.onboarding.detected.detect_providers",
        lambda: [
            DetectedProvider(
                name="anthropic", kind="key", family="anthropic", source="$ANTHROPIC_API_KEY"
            )
        ],
    )

    provider = resolve_model_provider(_worker_spec("claude-native"), "claude-native")
    assert provider.kind == "key"


@pytest.mark.parametrize(
    ("managed_url", "helper"),
    [
        ("https://gateway.example/anthropic", None),
        ("https://api.anthropic.com", "echo test-token"),
        (None, "echo test-token"),
    ],
)
def test_managed_claude_settings_require_gateway_and_credential(
    managed_url: str | None, helper: str | None, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _isolate_config(monkeypatch, tmp_path, "{}")
    managed_settings = tmp_path / "managed-settings.json"
    managed_settings.write_text(
        json.dumps({"env": {"ANTHROPIC_BASE_URL": managed_url}, "apiKeyHelper": helper})
    )
    monkeypatch.setattr(
        "triune.onboarding.ambient.CLAUDE_CODE_MANAGED_SETTINGS_PATHS", (managed_settings,)
    )

    assert resolve_model_provider(_worker_spec("claude-native"), "claude-native").kind == "none"


@pytest.mark.parametrize(
    ("provider", "expected"),
    [
        pytest.param(ResolvedModelProvider(kind="none"), None, id="none"),
        pytest.param(
            ResolvedModelProvider(kind="subscription", cli="claude"),
            {"kind": "subscription", "label": "Subscription", "name": "claude"},
            id="subscription",
        ),
        pytest.param(
            ResolvedModelProvider(
                kind="gateway",
                detail="provider 'production'",
                base_url="https://gateway.example.com/v1",
            ),
            {
                "kind": "gateway",
                "label": "AI Gateway",
                "name": "production",
                "host": "gateway.example.com",
            },
            id="gateway",
        ),
        pytest.param(
            ResolvedModelProvider(
                kind="local",
                detail="provider 'ollama'",
                base_url="http://localhost:11434/v1",
            ),
            {
                "kind": "local",
                "label": "Local",
                "name": "ollama",
                "host": "localhost:11434",
            },
            id="local",
        ),
        pytest.param(
            ResolvedModelProvider(
                kind="bedrock",
                family="anthropic",
                detail="provider 'production-bedrock'",
                base_url="https://bedrock-runtime.us-west-2.amazonaws.com",
            ),
            {
                "kind": "bedrock",
                "label": "Bedrock",
                "name": "production-bedrock",
                "host": "bedrock-runtime.us-west-2.amazonaws.com",
            },
            id="bedrock",
        ),
        pytest.param(
            ResolvedModelProvider(kind="cli-config", cli="codex", detail="config.toml"),
            {"kind": "cli-config", "label": "CLI config", "name": "config.toml"},
            id="cli-config",
        ),
        pytest.param(
            ResolvedModelProvider(
                kind="key",
                family="anthropic",
                base_url="https://must-not-leak:secret@api.anthropic.com:8443/v1",
                api_key="must-not-leak",
            ),
            {
                "kind": "key",
                "label": "API key",
                "name": "anthropic",
                "host": "api.anthropic.com:8443",
            },
            id="api-key",
        ),
        pytest.param(
            ResolvedModelProvider(
                kind="gateway",
                detail="provider 'production'",
                base_url="https://[malformed/v1",
            ),
            {"kind": "gateway", "label": "AI Gateway", "name": "production"},
            id="malformed-url",
        ),
    ],
)
def test_model_configuration_source_exposes_only_safe_coordinates(
    provider: ResolvedModelProvider, expected: dict[str, str] | None
) -> None:
    """Composer metadata identifies the connection without serializing credentials."""
    source = model_configuration_source(provider)
    assert source == expected
    assert "must-not-leak" not in repr(source)
    assert "secret" not in repr(source)


def test_native_claude_legacy_api_key_source_is_its_cli_subscription() -> None:
    """Native Claude ignores legacy API-key auth while SDK Claude consumes it."""
    provider = ResolvedModelProvider(
        kind="key",
        family="anthropic",
        api_key="must-not-leak",
        detail="api_key auth",
    )

    assert model_configuration_source(provider, harness="claude-native") == {
        "kind": "subscription",
        "label": "Subscription",
        "name": "claude",
    }
    assert model_configuration_source(provider, harness="claude-sdk") == {
        "kind": "key",
        "label": "API key",
        "name": "anthropic",
    }


_GATEWAY_CONFIG = """
providers:
  catalog:
    kind: gateway
    default: true
    anthropic:
      base_url: https://models.example.test/v1
      api_key: sk-test
    openai:
      base_url: https://models.example.test/v1
      api_key: sk-test
      wire_api: responses
"""

_MODEL_PAGE = {
    "data": [{"id": "claude-sonnet-4-6"}, {"id": "gpt-5.4"}, {"id": "meta/llama"}],
}


def _models_transport(requests_seen: list[httpx.Request]) -> httpx.MockTransport:
    def respond(request: httpx.Request) -> httpx.Response:
        requests_seen.append(request)
        assert str(request.url) == "https://models.example.test/v1/models"
        return httpx.Response(200, json=_MODEL_PAGE)

    return httpx.MockTransport(respond)


@pytest.mark.parametrize(
    "kind, family, harness",
    [
        ("key", "anthropic", "claude-sdk"),
        ("gateway", "openai", "codex"),
        ("local", "openai", "pi"),
    ],
)
def test_explicit_provider_lists_only_its_configured_endpoint(
    kind: str, family: str, harness: str
) -> None:
    from triune.onboarding.provider_config import load_providers

    endpoint = {"base_url": "https://models.example.test/v1", "api_key": "sk-test"}
    providers = load_providers({"providers": {"chosen": {"kind": kind, family: endpoint}}})
    provider = model_catalog._provider_from_entry(providers["chosen"], harness)
    requests_seen: list[httpx.Request] = []
    transport = _models_transport(requests_seen)

    listing = model_catalog._listing_for_provider(provider, transport=transport)
    assert [model.id for model in listing.models] == ["claude-sonnet-4-6", "gpt-5.4", "meta/llama"]
    assert model_catalog._listing_for_provider(provider, transport=transport) == listing
    assert len(requests_seen) == 1
    headers = requests_seen[0].headers
    if family == "anthropic":
        assert headers["x-api-key"] == "sk-test"
        assert "authorization" not in headers
    else:
        assert headers["authorization"] == "Bearer sk-test"
        assert "x-api-key" not in headers


def test_unsupported_provider_is_never_probed() -> None:
    requests_seen: list[httpx.Request] = []
    provider = ResolvedModelProvider(
        kind="databricks", base_url="https://models.example.test/v1", api_key="sk-test"
    )
    listing = model_catalog._listing_for_provider(
        provider, transport=_models_transport(requests_seen)
    )
    assert listing.source == "none"
    assert "unsupported" in listing.note
    assert not requests_seen


@pytest.mark.parametrize(
    "provider, default",
    [("", None), ("databricks", None), ("openai", "databricks-gpt-5-4")],
)
def test_invalid_catalog_route_fails_before_discovery(
    provider: str, default: str | None, monkeypatch: pytest.MonkeyPatch
) -> None:
    def unexpected_fetch(name: str) -> None:
        pytest.fail(f"invalid route triggered discovery for {name}")

    monkeypatch.setattr("triune.onboarding.providers.get_chat_models", unexpected_fetch)
    with pytest.raises(ModelResolutionError, match=r"provider|model route"):
        resolve_catalog_model(provider, configured_default=default)


@pytest.mark.parametrize(
    "harness",
    [
        "antigravity",
        "agy",
        "google-antigravity",
        "antigravity-native",
        "native-antigravity",
        "agy-native",
        "native-agy",
        "cursor",
        "copilot",
        "github-copilot",
    ],
)
@pytest.mark.parametrize(
    "auth",
    [ApiKeyAuth(api_key="sdk-inline"), None, ProviderAuth(name="catalog")],
    ids=["inline", "global", "named"],
)
def test_harness_owned_credentials_never_reach_generic_catalogs(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
    harness: str,
    auth: ApiKeyAuth | ProviderAuth | None,
) -> None:
    """Fixed-endpoint credentials must never reach an unrelated API or CLI."""
    config = "auth: {type: api_key, api_key: sdk-global}\n"
    if isinstance(auth, ProviderAuth):
        config += _GATEWAY_CONFIG
    _isolate_config(monkeypatch, tmp_path, config)
    monkeypatch.setattr(
        "triune.harnesses.cursor_native.main.list_cursor_cli_model_options",
        lambda: pytest.fail("The SDK cannot probe native Cursor's login"),
    )
    spec = _worker_spec(harness, auth=auth)
    provider = resolve_model_provider(spec, harness)
    assert provider.kind == "none"
    assert provider.api_key is provider.auth_command is provider.base_url is None

    def reject(request: httpx.Request) -> httpx.Response:
        pytest.fail("The harness must never issue a generic catalog request")

    row = catalog_for_spec(spec, transport=httpx.MockTransport(reject))["self"]
    assert row["source"] == "static"
    assert row["verified"] is False
    assert row["models"] == []
    assert "cannot run" not in row["note"]
    assert "sdk-" not in json.dumps(row)
    assert not model_catalog._listing_cache


@pytest.mark.parametrize("harness", ["openai-agents", "openai-agents-sdk", "agents_sdk"])
@pytest.mark.parametrize("auth_source", ["inline", "global"])
def test_openai_agents_rechecks_inherited_endpoint_before_cache_lookup(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, harness: str, auth_source: str
) -> None:
    config = "auth: {type: api_key, api_key: global-key}\n"
    _isolate_config(monkeypatch, tmp_path, config)
    auth = ApiKeyAuth(api_key="inline-key") if auth_source == "inline" else None
    spec = _worker_spec(harness, auth=auth)
    monkeypatch.setenv("OPENAI_API_KEY", "ambient-key")
    seen: list[httpx.Request] = []

    def respond(request: httpx.Request) -> httpx.Response:
        seen.append(request)
        return httpx.Response(200, json=_MODEL_PAGE)

    transport = httpx.MockTransport(respond)
    for endpoint in ("https://first.invalid/v1", "http://localhost:9000/proxy/v4", None):
        if endpoint is None:
            monkeypatch.delenv("OPENAI_BASE_URL")
        else:
            monkeypatch.setenv("OPENAI_BASE_URL", endpoint)
        row = catalog_for_spec(spec, transport=transport)["self"]
        assert row["verified"] is True
        assert str(seen[-1].url) == (endpoint or "https://api.openai.com/v1") + "/models"
        assert seen[-1].headers["authorization"] == f"Bearer {auth_source}-key"
        assert catalog_for_spec(spec, transport=transport)["self"] == row
    assert len(seen) == 3
    assert f"{auth_source}-key" not in repr(list(model_catalog._listing_cache))
    monkeypatch.setenv("OPENAI_BASE_URL", " ")
    assert catalog_for_spec(spec, transport=transport)["self"]["verified"] is False
    assert len(seen) == 3


@pytest.mark.parametrize("selection", ["named", "default", "fallback", "wrong-family"])
def test_openai_agents_uses_only_the_selected_provider_family(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, selection: str
) -> None:
    gateway = "https://models.example.test/v1"
    config = """
providers:
  paired:
    kind: gateway
    anthropic:
      base_url: https://messages.invalid
      api_key: messages-key
"""
    if selection != "wrong-family":
        config += f"    openai:\n      base_url: {gateway}\n      api_key: selected-key\n"
    if selection == "default":
        config += "    default: openai\n"
    if selection != "fallback":
        config += "auth: {type: api_key, api_key: global-key, base_url: https://global.invalid}\n"
    _isolate_config(monkeypatch, tmp_path, config)
    monkeypatch.setenv("OPENAI_BASE_URL", "https://stale.invalid")
    monkeypatch.setenv("OPENAI_API_KEY", "ambient-key")
    auth = ProviderAuth(name="paired") if selection in {"named", "wrong-family"} else None
    spec = _worker_spec("openai-agents", auth=auth)
    seen: list[httpx.Request] = []
    row = catalog_for_spec(spec, transport=_models_transport(seen))["self"]
    if selection == "wrong-family":
        assert row["verified"] is False
        assert not seen
    else:
        assert row["verified"] is True
        assert len(seen) == 1
        assert seen[0].headers["authorization"] == "Bearer selected-key"


@pytest.mark.parametrize(
    "variable, value",
    [
        ("OPENAI_CUSTOM_HEADERS", "Host: stale.invalid"),
        ("OPENAI_CUSTOM_HEADERS", "x-test: ok\nauthorization: Bearer sentinel"),
        ("OPENAI_BASE_URL", "https://sentinel@host.invalid/v1"),
        ("OPENAI_BASE_URL", "https://host.invalid/v1?key=sentinel"),
        ("OPENAI_BASE_URL", "https://host.invalid:invalid/v1"),
        ("OPENAI_BASE_URL", "$MISSING"),
    ],
)
def test_ambiguous_openai_endpoint_cannot_replay_or_probe(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
    caplog: pytest.LogCaptureFixture,
    variable: str,
    value: str,
) -> None:
    _isolate_config(monkeypatch, tmp_path, "")
    spec = _worker_spec("openai-agents", auth=ApiKeyAuth(api_key="sentinel"))
    monkeypatch.setenv("OPENAI_BASE_URL", "https://models.example.test/v1")
    seen: list[httpx.Request] = []
    transport = _models_transport(seen)
    assert catalog_for_spec(spec, transport=transport)["self"]["verified"] is True
    monkeypatch.setenv(variable, value)
    with caplog.at_level(logging.DEBUG):
        row = catalog_for_spec(spec, transport=transport)["self"]
    assert row["verified"] is False
    assert len(seen) == 1
    assert "sentinel" not in json.dumps(row) + caplog.text


@pytest.mark.parametrize("auth_source", ["inline", "global"])
def test_openai_agents_explicit_endpoint_overrides_environment(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, auth_source: str
) -> None:
    from triune.runtime.workflow import _build_openai_agents_sdk_spawn_env

    url = "https://models.example.test/v1"
    _isolate_config(
        monkeypatch,
        tmp_path,
        f"auth: {{type: api_key, api_key: global-key, base_url: {url}}}\n",
    )
    auth = ApiKeyAuth(api_key="inline-key", base_url=url) if auth_source == "inline" else None
    monkeypatch.setenv("OPENAI_BASE_URL", "https://unrelated.invalid/v1")
    monkeypatch.setenv("HARNESS_OPENAI_AGENTS_GATEWAY_BASE_URL", "https://stale.invalid/v1")
    spec = _worker_spec("openai-agents", auth=auth, model="gpt-5.4")
    env = _build_openai_agents_sdk_spawn_env(spec)
    seen: list[httpx.Request] = []
    row = catalog_for_spec(spec, transport=_models_transport(seen))["self"]
    assert row["verified"] is True
    assert len(seen) == 1
    assert str(seen[0].url) == env["HARNESS_OPENAI_AGENTS_GATEWAY_BASE_URL"] + "/models"
    assert env["HARNESS_OPENAI_AGENTS_API_KEY"] == f"{auth_source}-key"
    assert seen[0].headers["authorization"] == f"Bearer {auth_source}-key"


@pytest.mark.parametrize("source", ["plain", "prefixed", "inline", "global", "command"])
async def test_gateway_matches_the_sdk_request_after_spawn_merge(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, source: str
) -> None:
    from functools import partial

    import openai

    from triune.inner.openai_agents_sdk_executor import _get_openai_async_client
    from triune.runtime.harnesses.process_manager import _build_harness_spawn_env
    from triune.runtime.workflow import _build_openai_agents_sdk_spawn_env

    endpoint = "https://gateway.invalid/mount/v1"
    config = ""
    auth = None
    if source == "inline":
        auth = ApiKeyAuth(api_key="inline-key")
    elif source == "global":
        config = "auth: {type: api_key, api_key: global-key}\n"
    elif source == "command":
        config = (
            "providers:\n  custom:\n    kind: gateway\n    default: openai\n    openai:\n"
            f"      base_url: {endpoint}\n      auth_command: printf command-key\n"
        )
    _isolate_config(monkeypatch, tmp_path, config)
    monkeypatch.setenv("HARNESS_OPENAI_AGENTS_API_KEY", "stale-key")
    monkeypatch.setenv("HARNESS_OPENAI_AGENTS_GATEWAY_AUTH_COMMAND", "printf stale-command")
    monkeypatch.setenv("HARNESS_OPENAI_AGENTS_GATEWAY_BASE_URL", "https://stale.invalid")
    prefix = "TRIUNE_" if source == "prefixed" else ""
    monkeypatch.setenv(prefix + "OPENAI_BASE_URL", endpoint)
    monkeypatch.setenv(prefix + "OPENAI_API_KEY", "prefixed-key" if prefix else "plain-key")
    detected = DetectedProvider(
        name="openai", kind="key", family="openai", source=f"${prefix}OPENAI_API_KEY"
    )
    monkeypatch.setattr("triune.onboarding.detected.detect_providers", lambda: [detected])
    spec = _worker_spec("openai-agents", model="gpt-5.4", auth=auth)
    seen: list[httpx.Request] = []

    def respond(request: httpx.Request) -> httpx.Response:
        seen.append(request)
        body = _MODEL_PAGE if request.method == "GET" else {"id": "test", "output": []}
        return httpx.Response(200, json=body)

    transport = httpx.MockTransport(respond)
    monkeypatch.setattr(
        openai,
        "DefaultAsyncHttpxClient",
        partial(openai.DefaultAsyncHttpxClient, transport=transport),
    )
    assert catalog_for_spec(spec, transport=transport)["self"]["verified"] is True
    env = _build_harness_spawn_env(_build_openai_agents_sdk_spawn_env(spec))
    monkeypatch.setattr(os, "environ", env)
    async with _get_openai_async_client(
        api_key=env.get("HARNESS_OPENAI_AGENTS_API_KEY"),
        base_url_override=env.get("HARNESS_OPENAI_AGENTS_GATEWAY_BASE_URL"),
        gateway_auth_command=env.get("HARNESS_OPENAI_AGENTS_GATEWAY_AUTH_COMMAND"),
    ) as client:
        await client.responses.create(input="test", model=env["HARNESS_OPENAI_AGENTS_MODEL"])
    assert [(request.method, str(request.url)) for request in seen] == [
        ("GET", endpoint + "/models"),
        ("POST", endpoint + "/responses"),
    ]
    assert all(request.headers["authorization"] == f"Bearer {source}-key" for request in seen)


def test_agents_executor_type_uses_launch_binding(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    _isolate_config(
        monkeypatch,
        tmp_path,
        _GATEWAY_CONFIG.replace("default: true", "default: false")
        + """
inference:
  harnesses:
    openai-agents:
      provider: catalog
      model_allowlist: [gpt-5.4]
auth: {type: api_key, api_key: unrelated, base_url: https://unrelated.invalid}
""",
    )
    spec = AgentSpec(spec_version=1, name="worker", executor=ExecutorSpec(type="agents_sdk"))
    seen: list[httpx.Request] = []
    row = catalog_for_spec(spec, transport=_models_transport(seen))["self"]
    assert row["verified"] is True
    assert [entry["id"] for entry in row["models"]] == ["gpt-5.4"]
    assert len(seen) == 1
    assert seen[0].headers["authorization"] == "Bearer sk-test"


def test_resolve_provider_key_kind_resolves_family_credential(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    """A key provider resolves base_url + secret for the harness family.

    :param monkeypatch: Pytest monkeypatch fixture.
    :param tmp_path: Per-test temp dir.
    """
    monkeypatch.setenv("ANTHROPIC_API_KEY", "sk-ant-test")
    _isolate_config(
        monkeypatch,
        tmp_path,
        "providers:\n"
        "  anthropic:\n"
        "    kind: key\n"
        "    default: true\n"
        "    anthropic:\n"
        "      base_url: https://api.anthropic.com\n"
        "      api_key: $ANTHROPIC_API_KEY\n",
    )
    provider = resolve_model_provider(_worker_spec("claude-native"), "claude-native")
    assert provider.kind == "key"
    assert provider.family == "anthropic"
    assert provider.base_url == "https://api.anthropic.com"
    # The $VAR reference resolved to the real secret — the enumerator
    # authenticates with this value.
    assert provider.api_key == "sk-ant-test"


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-4fd8f604d08a9a"
)
def test_resolve_provider_subscription_default(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    """A subscription default resolves to its CLI (static enumeration).

    :param monkeypatch: Pytest monkeypatch fixture.
    :param tmp_path: Per-test temp dir.
    """
    _isolate_config(
        monkeypatch,
        tmp_path,
        "providers:\n  claude:\n    kind: subscription\n    cli: claude\n    default: true\n",
    )
    provider = resolve_model_provider(_worker_spec("claude-native"), "claude-native")
    assert provider.kind == "subscription"
    assert provider.cli == "claude"


def test_resolve_provider_cli_config_default(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    """A cli-config default resolves as usable, never "no credentials".

    The entry's credential lives in the codex CLI's own ``config.toml``
    (an auth command / env key codex runs at launch), so the catalog has
    nothing to resolve statically — falling into the inline-family loop
    used to misreport the worker as having no resolvable credentials.

    :param monkeypatch: Pytest monkeypatch fixture.
    :param tmp_path: Per-test temp dir.
    """
    _isolate_config(
        monkeypatch,
        tmp_path,
        "providers:\n  codex-gateway:\n    kind: cli-config\n    cli: codex\n"
        "    model_provider: Research\n    default: true\n",
    )
    provider = resolve_model_provider(_worker_spec("codex-native"), "codex-native")
    assert provider.kind == "cli-config"
    assert provider.cli == "codex"
    assert "codex-gateway" in provider.detail
    assert "Research" in provider.detail

    def reject(*args: object, **kwargs: object) -> None:
        pytest.fail("OpenAI Agents cannot use a cached Codex CLI catalog")

    monkeypatch.setattr("triune.models.model_catalog_store.read_catalog", reject)
    monkeypatch.setenv("OPENAI_API_KEY", "ambient-key")
    seen: list[httpx.Request] = []
    row = catalog_for_spec(_worker_spec("openai-agents"), transport=_models_transport(seen))
    assert row["self"]["verified"] is False
    assert not seen


@pytest.mark.parametrize("harness", ["cursor", "cursor-native", "native-cursor"])
@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-56de1108054299"
)
def test_resolve_provider_cursor_is_cli_login(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, harness: str
) -> None:
    """Only native Cursor uses cursor-agent's CLI login.

    :param monkeypatch: Pytest monkeypatch fixture.
    :param tmp_path: Per-test temp dir.
    :param harness: The cursor harness spelling under test.
    """
    _isolate_config(monkeypatch, tmp_path, "")
    provider = resolve_model_provider(_worker_spec(harness), harness)
    if harness == "cursor":
        assert provider.kind == "none"
        assert provider.cli is None
        return
    assert provider.kind == "subscription"
    assert provider.cli == "cursor-agent"


def test_resolve_provider_spec_api_key_auth(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    """An explicit ``api_key`` auth resolves to a vendor-direct key provider.

    The claude-family harness maps to the anthropic family with the
    vendor's canonical base URL when the spec names none.

    :param monkeypatch: Pytest monkeypatch fixture.
    :param tmp_path: Per-test temp dir.
    """
    _isolate_config(monkeypatch, tmp_path, "")
    spec = _worker_spec("claude-native", auth=ApiKeyAuth(api_key="sk-ant-inline"))
    provider = resolve_model_provider(spec, "claude-native")
    assert provider.kind == "key"
    assert provider.family == "anthropic"
    assert provider.base_url == "https://api.anthropic.com"
    assert provider.api_key == "sk-ant-inline"


@pytest.mark.parametrize(
    ("spec", "harness"),
    [
        # No providers, no auth, no ambient → nothing resolves.
        pytest.param(_worker_spec("claude-native"), "claude-native", id="nothing-configured"),
        # A harness outside the provider-resolution map.
        pytest.param(_worker_spec("unknown-harness"), "unknown-harness", id="unknown-harness"),
        # A structural stub without spec attributes must degrade, not raise.
        pytest.param(
            SimpleNamespace(executor=SimpleNamespace(type="triune", config={})),
            "claude-native",
            id="structural-stub",
        ),
    ],
)
@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-75b8e5dfe27ca7"
)
def test_resolve_provider_none_cases(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
    spec: object,
    harness: str,
) -> None:
    """Unresolvable workers come back as kind ``"none"``, never an exception.

    The gate passes models through unchanged on ``"none"`` and the tool
    reports the row as a dead worker — a raise here would crash both.

    :param monkeypatch: Pytest monkeypatch fixture.
    :param tmp_path: Per-test temp dir.
    :param spec: The worker spec under test.
    :param harness: The worker harness under test.
    """
    _isolate_config(monkeypatch, tmp_path, "")
    provider = resolve_model_provider(spec, harness)
    assert provider.kind == "none"
    # The detail is what surfaces in the tool's note — it must say why.
    assert provider.detail != ""


# ── Per-harness legacy auth parity with the spawn-env builders ─────


@pytest.mark.parametrize("harness", ["codex-native", "pi"])
def test_resolve_provider_codex_pi_ignore_legacy_auth_fields(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
    harness: str,
) -> None:
    """Inline keys must not advertise models the harness cannot reach."""
    executor_kwargs = {"auth": ApiKeyAuth(api_key="sk-unconsumed")}
    _isolate_config(monkeypatch, tmp_path, "")
    provider = resolve_model_provider(_worker_spec(harness, **executor_kwargs), harness)
    assert provider.kind == "none", f"{harness} must not consume {executor_kwargs}: {provider}"
    # The note must steer the author to the config shape the spawn path
    # actually reads, not just say "unconfigured".
    assert "does not consume" in provider.detail
    assert "providers" in provider.detail


def test_resolve_provider_openai_agents_api_key_auth_keeps_base_url(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    """openai-agents resolves spec ``api_key`` auth with its base_url.

    ``_build_openai_agents_sdk_spawn_env`` threads ``auth.base_url``
    into ``HARNESS_OPENAI_AGENTS_GATEWAY_BASE_URL``, so the listing must
    enumerate that gateway — falling back to the vendor default would
    list api.openai.com models the child never talks to.

    :param monkeypatch: Pytest monkeypatch fixture.
    :param tmp_path: Per-test temp dir.
    """
    _isolate_config(monkeypatch, tmp_path, "")
    spec = _worker_spec(
        "openai-agents",
        auth=ApiKeyAuth(api_key="sk-oai-inline", base_url="https://gw.example.com/v1"),
    )
    provider = resolve_model_provider(spec, "openai-agents")
    assert provider.kind == "key"
    assert provider.family == "openai"
    assert provider.base_url == "https://gw.example.com/v1"
    assert provider.api_key == "sk-oai-inline"


def test_resolve_provider_global_auth_consumed_by_claude_sdk_not_codex(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    """A global ``auth:`` api_key block routes claude-sdk but not codex.

    ``_build_claude_sdk_spawn_env`` falls through to
    ``_load_global_auth()`` (→ ``apiKeyHelper``); the codex builder
    never reads the global block. One config, two verdicts — collapsing
    them either way mis-advertises one of the workers.

    :param monkeypatch: Pytest monkeypatch fixture.
    :param tmp_path: Per-test temp dir.
    """
    _isolate_config(monkeypatch, tmp_path, "auth:\n  type: api_key\n  api_key: sk-global\n")
    claude = resolve_model_provider(_worker_spec("claude-native"), "claude-native")
    # claude-sdk consumes the global key via apiKeyHelper → vendor API.
    assert claude.kind == "key"
    assert claude.family == "anthropic"
    assert claude.api_key == "sk-global"
    codex = resolve_model_provider(_worker_spec("codex-native"), "codex-native")
    # The codex spawn path never reads the global auth: block.
    assert codex.kind == "none"


# ── Enumeration per provider kind ──────────────────────────


@pytest.mark.parametrize(
    ("harness", "expected_ids"),
    [
        pytest.param("claude-native", {"claude-sonnet-4-6"}, id="claude-family-only"),
        pytest.param("codex-native", {"gpt-5.4"}, id="openai-family-only"),
        # The executor-type spelling spec_harness() yields when a spec
        # declares no config harness must filter like its canonical
        # sibling — an unrecognized spelling silently disables the
        # filter and lists wrong-family models.
        pytest.param("claude_sdk", {"claude-sonnet-4-6"}, id="claude-sdk-executor-type"),
        pytest.param("claude-sdk", {"claude-sonnet-4-6"}, id="claude-sdk-spelling"),
        pytest.param("codex", {"gpt-5.4"}, id="codex-spelling"),
        pytest.param("pi", {"claude-sonnet-4-6", "gpt-5.4", "meta/llama"}, id="pi-everything"),
    ],
)
@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-b3b7b227237c67"
)
def test_family_filter_per_harness(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
    harness: str,
    expected_ids: set[str],
) -> None:
    """Each worker's list is filtered to the family its harness can run.

    This reuses the family rule: an id that survives the filter is
    exactly an id the dispatch gate would accept for that worker.

    :param monkeypatch: Pytest monkeypatch fixture.
    :param tmp_path: Per-test temp dir.
    :param harness: The worker harness under test.
    :param expected_ids: The ids that must survive the filter.
    """
    _isolate_config(monkeypatch, tmp_path, _GATEWAY_CONFIG)
    requests_seen: list[httpx.Request] = []

    listing = list_models_for_worker(
        _worker_spec(harness), harness, transport=_models_transport(requests_seen)
    )

    assert {m.id for m in listing.models} == expected_ids


@pytest.mark.parametrize(
    ("model_id", "expected"),
    [
        ("claude-opus-4-8", "claude"),
        ("claude-sonnet-5", "claude"),
        ("gpt-5-5", "openai"),
        ("gpt-5.1-codex", "openai"),
        # GLM / Kimi are codex-runnable, so they carry the codex-compatible
        # token — a candidate filter keyed on it must not strip them.
        ("glm-5-2", "openai"),
        ("team/glm-5-2", "openai"),
        ("kimi-k2", "openai"),
        ("kimi-k2-6", "openai"),
        ("team/kimi-k2-instruct", "openai"),
        ("kimi-for-coding", "openai"),
        ("meta-llama-3.3-70b-instruct", "other"),
        ("gemini-3.5-flash", "other"),
        # Segment matching, not substring: an unrelated endpoint name that
        # happens to contain the letters is not the GLM family.
        ("glmqlfit-eval", "other"),
    ],
)
@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-6869e813e4c1c7"
)
def test_model_family_token_tags_codex_compatible_families(model_id: str, expected: str) -> None:
    """The family token names the harness family that can serve the id.

    :param model_id: Model id under test.
    :param expected: The family token it must carry.
    """
    assert model_family_token(model_id) == expected


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-a8e32af009e931"
)
def test_codex_worker_listing_keeps_glm_and_kimi_endpoints(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    """A codex worker's list keeps the GLM/Kimi endpoints it can serve.

    The workspace serves these over the same Responses wire codex speaks,
    so filtering them out would hide runnable models from the router while
    the dispatch gate would have accepted them.

    :param monkeypatch: Pytest monkeypatch fixture.
    :param tmp_path: Per-test temp dir.
    """
    _isolate_config(monkeypatch, tmp_path, _GATEWAY_CONFIG)
    page = {
        "data": [
            {"id": name}
            for name in (
                "gpt-5-5",
                "glm-5-2",
                "kimi-k2-6",
                "claude-sonnet-4-6",
                "meta-llama-3-3-70b-instruct",
            )
        ]
    }

    def _handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, json=page)

    listing = list_models_for_worker(
        _worker_spec("codex-native"), "codex-native", transport=httpx.MockTransport(_handler)
    )

    assert {m.id for m in listing.models} == {
        "gpt-5-5",
        "glm-5-2",
        "kimi-k2-6",
    }


def test_openai_compatible_listing_maps_ids_and_context_window(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    """An OpenRouter-style ``/v1/models`` page maps ids + context windows.

    :param monkeypatch: Pytest monkeypatch fixture.
    :param tmp_path: Per-test temp dir.
    """
    monkeypatch.setenv("OPENROUTER_API_KEY", "sk-or-test")
    _isolate_config(
        monkeypatch,
        tmp_path,
        "providers:\n"
        "  openrouter:\n"
        "    kind: gateway\n"
        "    default: true\n"
        "    openai:\n"
        "      base_url: https://openrouter.ai/api/v1\n"
        "      api_key: $OPENROUTER_API_KEY\n"
        "      wire_api: chat\n",
    )
    requests_seen: list[httpx.Request] = []

    def _handler(request: httpx.Request) -> httpx.Response:
        """Serve a realistic OpenRouter models page."""
        requests_seen.append(request)
        return httpx.Response(
            200,
            json={
                "data": [
                    {
                        "id": "openai/gpt-5.4",
                        "name": "OpenAI: GPT-5.4",
                        "context_length": 400000,
                        "pricing": {"prompt": "0.000002", "completion": "0.00001"},
                    },
                    {
                        "id": "moonshotai/kimi-k2.6",
                        "name": "Kimi K2.6",
                        "context_length": 262144,
                        "pricing": {"prompt": "0.0000005", "completion": "0.000002"},
                    },
                ]
            },
        )

    listing = list_models_for_worker(
        _worker_spec("codex-native"), "codex-native", transport=httpx.MockTransport(_handler)
    )

    # The base URL already ends in /v1, so the listing URL appends /models.
    assert str(requests_seen[0].url) == "https://openrouter.ai/api/v1/models"
    assert requests_seen[0].headers["authorization"] == "Bearer sk-or-test"
    assert listing.source == "openai-compatible"
    assert listing.verified is True
    # codex-native keeps the codex-compatible ids (GPT plus the Kimi family
    # it serves over the same wire); the provider-reported context window
    # rides along.
    assert [(m.id, m.context_window) for m in listing.models] == [
        ("openai/gpt-5.4", 400000),
        ("moonshotai/kimi-k2.6", 262144),
    ]


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-611b9becd9b17c"
)
def test_anthropic_api_listing_uses_api_key_headers(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    """A real Anthropic key enumerates via ``/v1/models`` with vendor headers.

    :param monkeypatch: Pytest monkeypatch fixture.
    :param tmp_path: Per-test temp dir.
    """
    monkeypatch.setenv("ANTHROPIC_API_KEY", "sk-ant-test")
    _isolate_config(
        monkeypatch,
        tmp_path,
        "providers:\n"
        "  anthropic:\n"
        "    kind: key\n"
        "    default: true\n"
        "    anthropic:\n"
        "      base_url: https://api.anthropic.com\n"
        "      api_key: $ANTHROPIC_API_KEY\n",
    )
    requests_seen: list[httpx.Request] = []

    def _handler(request: httpx.Request) -> httpx.Response:
        """Serve a realistic Anthropic models page."""
        requests_seen.append(request)
        return httpx.Response(
            200,
            json={
                "data": [
                    {
                        "type": "model",
                        "id": "claude-opus-4-8",
                        "display_name": "Claude Opus 4.8",
                        "max_input_tokens": 1_000_000,
                        "capabilities": {
                            "thinking": {
                                "supported": True,
                                "types": {
                                    "enabled": {"supported": False},
                                    "adaptive": {"supported": True},
                                },
                            },
                            "effort": {
                                "supported": True,
                                "low": {"supported": True},
                                "medium": {"supported": True},
                                "high": {"supported": True},
                                "xhigh": {"supported": True},
                                "max": {"supported": True},
                            },
                        },
                    },
                    {
                        "type": "model",
                        "id": "claude-sonnet-4-6",
                        "display_name": "Claude Sonnet 4.6",
                    },
                ],
                "has_more": False,
            },
        )

    listing = list_models_for_worker(
        _worker_spec("claude-native"), "claude-native", transport=httpx.MockTransport(_handler)
    )

    assert str(requests_seen[0].url) == "https://api.anthropic.com/v1/models"
    # The Anthropic API authenticates via x-api-key + anthropic-version,
    # NOT a bearer header — a Bearer here means the wrong fetcher ran.
    assert requests_seen[0].headers["x-api-key"] == "sk-ant-test"
    assert requests_seen[0].headers["anthropic-version"] == "2023-06-01"
    assert listing.source == "anthropic-api"
    assert [m.id for m in listing.models] == ["claude-opus-4-8", "claude-sonnet-4-6"]
    opus = listing.models[0]
    assert opus.context_window == 1_000_000
    assert opus.metadata.supports(ModelCapability.REASONING) is True
    assert opus.metadata.reasoning is not None
    assert opus.metadata.reasoning.modes == frozenset({ModelReasoningMode.ADAPTIVE})


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-3bdecdf77bd73b"
)
def test_subscription_listing_is_static_and_unverified(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    """A subscription CLI yields an empty static listing, ``verified=False``.

    The curated stand-in lists are gone: the live harness probes are the
    source of truth, so this path honestly reports nothing rather than a
    plausible-but-stale catalog.

    :param monkeypatch: Pytest monkeypatch fixture.
    :param tmp_path: Per-test temp dir.
    """
    _isolate_config(
        monkeypatch,
        tmp_path,
        "providers:\n  claude:\n    kind: subscription\n    cli: claude\n    default: true\n",
    )
    listing = list_models_for_worker(_worker_spec("claude-native"), "claude-native")
    assert listing.source == "static"
    assert listing.verified is False
    assert listing.models == ()
    assert "probing the harness" in listing.note
    payload = model_catalog._listing_payload(listing)
    assert "static_fallback" not in payload


@pytest.mark.parametrize("cache_state", ["fresh", "stale", "empty", "missing"])
@pytest.mark.parametrize("explicit", [False, True], ids=["default-provider", "spec-provider"])
def test_codex_cli_config_uses_native_catalog(
    cache_state: str, explicit: bool, monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    """Discovery uses the selected worker's cached wire IDs, not another provider's."""
    from triune.harnesses.codex_native import app_server
    from triune.models import model_catalog_store

    _isolate_config(
        monkeypatch,
        tmp_path,
        "providers:\n"
        "  ambient:\n    kind: cli-config\n    cli: codex\n"
        f"    model_provider: Ambient\n    default: {str(explicit).lower()}\n"
        "  codex-gateway:\n    kind: cli-config\n    cli: codex\n"
        f"    model_provider: Research\n    default: {str(not explicit).lower()}\n",
    )
    source = tmp_path / "codex-source"
    source.mkdir()
    (source / "config.toml").write_text('model_provider = "Ambient"\n')
    monkeypatch.setattr(app_server, "_codex_home_config_source_from_env", lambda: source)
    monkeypatch.setattr(app_server, "_find_codex_cli", lambda: "/test-bin/codex")
    monkeypatch.setattr(model_catalog_store, "_data_dir", lambda: tmp_path / "data")
    spec = _worker_spec(
        "codex-native", **({"auth": ProviderAuth(name="codex-gateway")} if explicit else {})
    )
    launch = app_server.resolve_native_codex_launch(model=None, spec=spec)
    fingerprint = app_server.codex_catalog_fingerprint(launch)
    model_id = "team/gpt-5-6-sol"
    if explicit:
        ambient = app_server.resolve_native_codex_launch(model=None)
        model_catalog_store.write_catalog(
            "codex-native",
            app_server.codex_catalog_fingerprint(ambient),
            [{"id": "team/gpt-other-provider", "isDefault": True}],
        )
    if cache_state != "missing":
        rows = (
            []
            if cache_state == "empty"
            else [
                {"id": "gpt-5.6-sol", "model": model_id, "isDefault": True},
                {"id": model_id, "model": model_id},
                {"id": "gpt-5.6-terra"},
            ]
        )
        model_catalog_store.write_catalog("codex-native", fingerprint, rows)
        if cache_state == "stale":
            old = time.time() - model_catalog_store.CATALOG_STALE_AFTER_S - 60
            os.utime(model_catalog_store.catalog_path("codex-native", fingerprint), (old, old))

    row = catalog_for_spec(spec)["self"]

    assert row["source"] == ("static" if cache_state == "missing" else "cli")
    assert row["verified"] is (cache_state in {"fresh", "empty"})
    assert row["models"] == (
        []
        if cache_state in {"empty", "missing"}
        else [
            {"id": model_id, "family": "openai"},
            {"id": "gpt-5.6-terra", "family": "openai"},
        ]
    )
    if cache_state == "stale":
        assert "refresh" in str(row["note"])
    assert "no usable model provider" not in str(row["note"])


def test_cli_config_listing_is_static_and_unverified(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    """A cli-config provider yields an empty static listing, not a dead row.

    :param monkeypatch: Pytest monkeypatch fixture.
    :param tmp_path: Per-test temp dir.
    """
    _isolate_config(
        monkeypatch,
        tmp_path,
        "providers:\n  codex-gateway:\n    kind: cli-config\n    cli: codex\n"
        "    model_provider: Research\n    default: true\n",
    )
    listing = list_models_for_worker(_worker_spec("codex-native"), "codex-native")
    assert listing.source == "static"
    assert listing.verified is False
    assert listing.models == ()
    # The note must keep this a working worker, not a credentials preflight
    # failure — the CLI enumerates and authenticates from its own config.
    assert "the CLI's own config" in listing.note
    assert "cannot run here" not in listing.note


@pytest.mark.parametrize("table_key", sorted(_BACKGROUND_TITLE_FALLBACKS))
@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-456d4bb543d7e4"
)
def test_static_model_fallbacks_document_ownership(table_key: str) -> None:
    """Retained static model tables document ownership and provenance."""
    fallback = _BACKGROUND_TITLE_FALLBACKS[table_key]

    assert fallback.model_ids
    assert fallback.owner
    assert fallback.provenance
    assert fallback.discovery_gap


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-4bbabad471a906"
)
def test_codex_default_model_names_a_concrete_variant() -> None:
    """Codex launches with a concrete variant in its own spelling."""
    assert codex_spawn_model(CODEX_DEFAULT_MODEL) == CODEX_DEFAULT_MODEL
    # A bare family alias has no tier segment after the dotted version.
    assert re.fullmatch(r"gpt-\d+\.\d+", CODEX_DEFAULT_MODEL) is None


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-28a4090bd20ef8"
)
def test_cursor_listing_uses_live_cli_base_models(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    """A cursor worker lists base models discovered from cursor-agent.

    :param monkeypatch: Pytest monkeypatch fixture.
    :param tmp_path: Per-test temp dir.
    """
    from triune.harnesses.cursor_native import main as cursor_native

    _isolate_config(monkeypatch, tmp_path, "")
    monkeypatch.setattr(
        cursor_native,
        "list_cursor_cli_model_options",
        lambda: [
            {
                "id": "provider-latest",
                "displayName": "Provider Latest",
                "isDefault": True,
                "isCurrent": False,
            }
        ],
    )
    listing = list_models_for_worker(_worker_spec("cursor-native"), "cursor-native")
    assert listing.source == "cli"
    assert listing.verified is True
    assert [m.id for m in listing.models] == ["provider-latest"]
    assert "live models advertised" in listing.note


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-598fb4f58fb571"
)
def test_cursor_listing_failure_is_empty_and_retryable(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    """A transient Cursor CLI failure does not cache an empty catalog."""
    from triune.harnesses.cursor_native import main as cursor_native

    _isolate_config(monkeypatch, tmp_path, "")
    calls = 0

    def fail() -> list[dict[str, object]]:
        nonlocal calls
        calls += 1
        raise OSError("cursor unavailable")

    monkeypatch.setattr(cursor_native, "list_cursor_cli_model_options", fail)

    first = list_models_for_worker(_worker_spec("cursor-native"), "cursor-native")
    second = list_models_for_worker(_worker_spec("cursor-native"), "cursor-native")

    assert first.models == second.models == ()
    assert calls == 2


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-0dc4ba030f902e"
)
def test_cursor_listing_failure_degrades_to_usable_static_row(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    """A failed cursor listing probe must not report the dead-worker shape.

    cursor-agent brings its own stored login, so a listing-probe failure
    (CLI missing from the probe env, not logged in for listing, transient
    error) says nothing about dispatchability. The row must degrade to the
    ``source="static"`` shape the sibling subscription CLIs report — never
    ``source="none"``, whose note tells orchestrators the worker cannot
    run here.

    :param monkeypatch: Pytest monkeypatch fixture.
    :param tmp_path: Per-test temp dir.
    """
    from triune.harnesses.cursor_native import main as cursor_native

    _isolate_config(monkeypatch, tmp_path, "")

    def fail() -> list[dict[str, object]]:
        raise OSError("cursor unavailable")

    monkeypatch.setattr(cursor_native, "list_cursor_cli_model_options", fail)

    listing = list_models_for_worker(_worker_spec("cursor-native"), "cursor-native")

    assert listing.source == "static"
    assert listing.verified is False
    assert listing.models == ()
    # The note must say the worker still runs, not the dead-worker signal.
    assert "can still run" in listing.note
    assert "cannot run here" not in listing.note


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-4085557e273b02"
)
def test_none_listing_explains_dead_worker(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    """An unresolvable provider yields an empty list with a preflight note.

    :param monkeypatch: Pytest monkeypatch fixture.
    :param tmp_path: Per-test temp dir.
    """
    _isolate_config(monkeypatch, tmp_path, "")
    listing = list_models_for_worker(_worker_spec("claude-native"), "claude-native")
    assert listing.source == "none"
    assert listing.models == ()
    # The note is the dead-worker preflight signal the orchestrator reads.
    assert "cannot run here" in listing.note


# ── TTL cache + failure behavior ───────────────────────────


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-c4d0e398e1ec03"
)
def test_listing_cached_within_ttl_and_refetched_after_expiry(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    """Repeat enumerations replay from the TTL cache until expiry.

    A fan-out turn calls the tool/gate repeatedly; without the cache
    every call would re-hit the provider API. The fake timer proves the
    fetch is wired THROUGH the cache (count stays 1) and that expiry
    re-fetches (count becomes 2).

    :param monkeypatch: Pytest monkeypatch fixture.
    :param tmp_path: Per-test temp dir.
    """
    _isolate_config(monkeypatch, tmp_path, _GATEWAY_CONFIG)
    now = {"t": 0.0}
    monkeypatch.setattr(
        model_catalog, "_listing_cache", TTLCache(maxsize=64, ttl=300.0, timer=lambda: now["t"])
    )
    requests_seen: list[httpx.Request] = []
    transport = _models_transport(requests_seen)

    first = list_models_for_worker(_worker_spec("pi"), "pi", transport=transport)
    second = list_models_for_worker(_worker_spec("pi"), "pi", transport=transport)
    # One fetch served both calls — the second replayed from the cache.
    assert len(requests_seen) == 1
    assert [m.id for m in second.models] == [m.id for m in first.models]

    now["t"] = 301.0
    list_models_for_worker(_worker_spec("pi"), "pi", transport=transport)
    # Past the TTL the cache entry expired and the provider was re-hit.
    assert len(requests_seen) == 2


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-7e3162b8c5f8b6"
)
def test_listing_failure_reported_and_not_cached(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    """A failed fetch reports source ``none`` and retries on the next call.

    Caching a failure would pin a transient provider outage for the full
    TTL; the second call here must succeed once the endpoint recovers.

    :param monkeypatch: Pytest monkeypatch fixture.
    :param tmp_path: Per-test temp dir.
    """
    _isolate_config(monkeypatch, tmp_path, _GATEWAY_CONFIG)
    calls = {"n": 0}

    def _flaky_handler(request: httpx.Request) -> httpx.Response:
        """Fail the first listing call, succeed afterwards."""
        calls["n"] += 1
        if calls["n"] == 1:
            return httpx.Response(503, json={"error": "temporarily unavailable"})
        return httpx.Response(200, json=_MODEL_PAGE)

    transport = httpx.MockTransport(_flaky_handler)
    failed = list_models_for_worker(
        _worker_spec("codex-native"), "codex-native", transport=transport
    )
    assert failed.source == "none"
    assert failed.models == ()
    # The note names the failure so the orchestrator can report it.
    assert "enumeration failed" in failed.note

    recovered = list_models_for_worker(
        _worker_spec("codex-native"), "codex-native", transport=transport
    )
    # Recovery proves the failure was NOT cached for the TTL window.
    assert recovered.source == "openai-compatible"
    assert len(recovered.models) == 1


def test_listing_cache_is_keyed_by_credential_identity(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    """Same provider coordinates + different credential ⇒ separate entries.

    Two tenants sharing kind + base_url but holding different api keys
    must never replay each other's listing through the runner-wide TTL
    cache (the cross-tenant cache-replay).
    The handler encodes the presented bearer into the model id, so a
    cross-credential replay is directly visible in the listing content.

    :param monkeypatch: Pytest monkeypatch fixture.
    :param tmp_path: Per-test temp dir.
    """
    monkeypatch.setenv("GW_LISTING_KEY", "sk-tenant-a")
    _isolate_config(
        monkeypatch,
        tmp_path,
        "providers:\n"
        "  shared-gw:\n"
        "    kind: gateway\n"
        "    default: true\n"
        "    openai:\n"
        "      base_url: https://gw.example.com/v1\n"
        "      api_key: $GW_LISTING_KEY\n"
        "      wire_api: chat\n",
    )
    requests_seen: list[httpx.Request] = []

    def _handler(request: httpx.Request) -> httpx.Response:
        """Serve a listing whose model id names the presented bearer."""
        requests_seen.append(request)
        tenant = request.headers["authorization"].removeprefix("Bearer sk-")
        return httpx.Response(200, json={"data": [{"id": f"model-for-{tenant}"}]})

    transport = httpx.MockTransport(_handler)
    spec = _worker_spec("pi")

    first = list_models_for_worker(spec, "pi", transport=transport)
    assert [m.id for m in first.models] == ["model-for-tenant-a"]

    monkeypatch.setenv("GW_LISTING_KEY", "sk-tenant-b")
    second = list_models_for_worker(spec, "pi", transport=transport)
    # Tenant B got a fresh fetch with ITS credential. Replaying tenant
    # A's cached listing here (count 1 / model-for-tenant-a) is exactly
    # the cross-tenant leak: the cache key ignored credential identity.
    assert [m.id for m in second.models] == ["model-for-tenant-b"]
    assert len(requests_seen) == 2

    monkeypatch.setenv("GW_LISTING_KEY", "sk-tenant-a")
    third = list_models_for_worker(spec, "pi", transport=transport)
    # Both per-credential entries coexist: tenant A replays from its own
    # still-fresh entry without a third fetch. A count of 3 would mean
    # the keys collide and each switch evicts the other tenant.
    assert [m.id for m in third.models] == ["model-for-tenant-a"]
    assert len(requests_seen) == 2


@pytest.mark.parametrize(
    "family, base_url",
    [("gemini", "https://models.example.test/v1"), ("openai", "https://invalid:bad/v1")],
)
def test_unsupported_destination_never_mints_a_token(
    monkeypatch: pytest.MonkeyPatch, family: str, base_url: str
) -> None:
    def reject(*args: object, **kwargs: object) -> None:
        pytest.fail("No token should be minted for this destination")

    monkeypatch.setattr(model_catalog.subprocess, "run", reject)
    provider = ResolvedModelProvider(
        kind="gateway", family=family, base_url=base_url, auth_command="printf sentinel"
    )
    seen: list[httpx.Request] = []
    listing = model_catalog._listing_for_provider(provider, transport=_models_transport(seen))
    assert not listing.verified
    assert not seen
    assert "sentinel" not in repr(provider) + listing.note


def test_rotating_command_uses_the_minted_credential_for_cache_identity(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    provider = ResolvedModelProvider(
        kind="gateway",
        family="openai",
        base_url="https://models.example.test/v1",
        auth_command='printf %s "$TEST_CATALOG_TOKEN"',
    )
    seen: list[httpx.Request] = []
    transport = _models_transport(seen)
    for key in ["token-a", "token-b", "token-a"]:
        monkeypatch.setenv("TEST_CATALOG_TOKEN", key)
        assert model_catalog._listing_for_provider(provider, transport=transport).verified
    assert [request.headers["authorization"] for request in seen] == [
        "Bearer token-a",
        "Bearer token-b",
    ]
    assert "token-" not in repr(list(model_catalog._listing_cache))
    monkeypatch.setenv("TEST_CATALOG_TOKEN", "")
    assert not model_catalog._listing_for_provider(provider, transport=transport).verified
    assert len(seen) == 2


@pytest.mark.parametrize("family", ["openai", "anthropic"])
def test_local_catalog_bypasses_proxy_and_declines_redirect(
    monkeypatch: pytest.MonkeyPatch, family: str
) -> None:
    from unittest.mock import patch

    provider = ResolvedModelProvider(
        kind="key", family=family, base_url="http://127.0.0.1:8000/v1", api_key="local-key"
    )
    seen: list[httpx.Request] = []

    def redirect(request: httpx.Request) -> httpx.Response:
        seen.append(request)
        return httpx.Response(307, headers={"location": "https://unrelated.invalid/v1"})

    monkeypatch.setenv("HTTP_PROXY", "http://proxy.invalid")
    with patch.object(httpx, "Client", wraps=httpx.Client) as client:
        listing = model_catalog._listing_for_provider(
            provider, transport=httpx.MockTransport(redirect)
        )
    assert not listing.verified
    assert client.call_args.kwargs["trust_env"] is False
    assert [str(request.url) for request in seen] == ["http://127.0.0.1:8000/v1/models"]
    assert "local-key" not in listing.note


def test_failed_auth_command_note_never_leaks_the_command(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, caplog: pytest.LogCaptureFixture
) -> None:
    """An ``auth_command`` failure surfaces a category, never the command.

    ``subprocess.CalledProcessError`` stringifies the full ``/bin/sh``
    argv — including the ``auth_command`` and any secret embedded in
    it — and failure notes flow into the LLM-visible,
    transcript-persisted ``sys_list_models`` payload. A leak here writes
    the secret into the conversation store.

    :param monkeypatch: Pytest monkeypatch fixture.
    :param tmp_path: Per-test temp dir.
    """
    secret = "sk-embedded-secret-do-not-leak"
    _isolate_config(
        monkeypatch,
        tmp_path,
        "providers:\n"
        "  leaky:\n"
        "    kind: gateway\n"
        "    default: true\n"
        "    openai:\n"
        "      base_url: https://gw.example.com/v1\n"
        f"      auth_command: printf %s {secret} && exit 1\n"
        "      wire_api: chat\n",
    )

    def _handler(request: httpx.Request) -> httpx.Response:
        """Fail the test if the listing is fetched despite the dead mint."""
        raise AssertionError("the listing must never be fetched when auth minting fails")

    parent = AgentSpec(
        spec_version=1,
        name="orchestrator",
        executor=ExecutorSpec(type="triune", config={"harness": "pi"}),
        sub_agents=[_worker_spec("pi")],
    )
    with caplog.at_level(logging.DEBUG, logger=model_catalog.__name__):
        catalog = catalog_for_spec(parent, transport=httpx.MockTransport(_handler))
    assert secret not in caplog.text

    # The note names the redacted category so the orchestrator can react…
    assert catalog["worker"]["source"] == "none"
    assert "provider auth command failed" in catalog["worker"]["note"]
    # …and the secret embedded in the failing command never reaches ANY
    # part of the serialized tool payload. If this fails, raw exception
    # text (str(CalledProcessError) quotes the argv) leaked into a note.
    assert secret not in json.dumps(catalog)


# ── catalog_for_spec (the tool payload) ────────────────────


def test_catalog_isolates_per_worker_failures(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    """One worker's broken provider never hides the other workers' rows.

    The claude worker resolves a subscription (static, no HTTP) while
    the codex worker's gateway listing 503s — the codex row must degrade
    to ``none`` with the failure note while claude and self stay intact.

    :param monkeypatch: Pytest monkeypatch fixture.
    :param tmp_path: Per-test temp dir.
    """
    _isolate_config(
        monkeypatch,
        tmp_path,
        "providers:\n"
        "  claude:\n"
        "    kind: subscription\n"
        "    cli: claude\n"
        "    default: anthropic\n"
        "  local:\n"
        "    kind: gateway\n"
        "    default: openai\n"
        "    openai:\n"
        "      base_url: https://models.example.test/v1\n"
        "      api_key: sk-test\n"
        "      wire_api: responses\n",
    )
    parent = AgentSpec(
        spec_version=1,
        name="orchestrator",
        executor=ExecutorSpec(type="triune", config={"harness": "claude-sdk"}),
        sub_agents=[
            _worker_spec("claude-native"),
            AgentSpec(
                spec_version=1,
                name="codex",
                executor=ExecutorSpec(type="triune", config={"harness": "codex-native"}),
            ),
        ],
    )

    def _broken_handler(request: httpx.Request) -> httpx.Response:
        """Fail every gateway listing call."""
        return httpx.Response(503, json={"error": "down"})

    catalog = catalog_for_spec(parent, transport=httpx.MockTransport(_broken_handler))

    assert set(catalog) == {"worker", "codex", "self"}
    # The subscription rows (claude worker + the claude-sdk brain) are
    # unaffected by the gateway outage.
    assert catalog["worker"]["source"] == "static"
    assert catalog["worker"]["models"] == []
    assert "probing the harness" in catalog["worker"]["note"]
    assert catalog["self"]["source"] == "static"
    # The broken worker degrades informatively instead of crashing the tool.
    assert catalog["codex"]["source"] == "none"
    assert catalog["codex"]["models"] == []
    assert "enumeration failed" in catalog["codex"]["note"]


def test_catalog_payload_is_json_serializable_and_omits_unknown_context(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    """The payload round-trips through JSON; ``context_window`` only when known.

    :param monkeypatch: Pytest monkeypatch fixture.
    :param tmp_path: Per-test temp dir.
    """
    _isolate_config(monkeypatch, tmp_path, _GATEWAY_CONFIG)
    requests_seen: list[httpx.Request] = []
    parent = AgentSpec(
        spec_version=1,
        name="orchestrator",
        executor=ExecutorSpec(type="triune", config={"harness": "pi"}),
        sub_agents=[_worker_spec("pi")],
    )

    catalog = catalog_for_spec(parent, transport=_models_transport(requests_seen))
    payload = json.loads(json.dumps(catalog))
    assert payload["worker"]["source"] == "openai-compatible"
    assert payload["worker"]["models"]
    assert all("context_window" not in m for m in payload["worker"]["models"])


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-467958f05f8a1d"
)
def test_catalog_payload_serializes_normalized_model_metadata() -> None:
    """Known metadata is exposed without inventing values for unknown fields."""
    listing = ModelListing(
        source="catalog",
        verified=True,
        models=(
            ModelEntry(
                id="provider/model-a",
                family="provider-family",
                metadata=ModelMetadata(
                    supported_capabilities=frozenset({ModelCapability.TOOL_USE}),
                    unsupported_capabilities=frozenset({ModelCapability.VISION}),
                    context_window=200_000,
                    max_output_tokens=16_000,
                    cost_tier=ModelCostTier.STANDARD,
                    wire_apis=frozenset({ModelWireAPI.OPENAI_RESPONSES}),
                    reasoning=ModelReasoningMetadata(
                        modes=frozenset({ModelReasoningMode.ADAPTIVE}),
                        efforts=frozenset({"low", "high"}),
                    ),
                ),
            ),
        ),
        note="test catalog",
    )

    payload = model_catalog._listing_payload(listing)

    assert payload["models"] == [
        {
            "id": "provider/model-a",
            "family": "provider-family",
            "context_window": 200_000,
            "max_output_tokens": 16_000,
            "capabilities": {"tool-use": True, "vision": False},
            "cost_tier": "standard",
            "wire_apis": ["openai-responses"],
            "reasoning": {"modes": ["adaptive"], "efforts": ["high", "low"]},
        }
    ]


def test_bundled_catalog_entries_normalize_capabilities_context_and_cost(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """MLflow model facts become provider-neutral resolver metadata."""
    models = [
        ModelInfo(
            name="provider/model-premium",
            provider="provider",
            mode="chat",
            supports_function_calling=True,
            supports_reasoning=True,
            supports_vision=False,
            supports_structured_output=True,
            max_input_tokens=100_000,
            max_output_tokens=20_000,
            input_price=10.0,
            output_price=30.0,
        ),
        ModelInfo(
            name="provider/model-economy",
            provider="provider",
            mode="chat",
            input_price=0.1,
            output_price=0.2,
        ),
        ModelInfo(
            name="provider/model-standard",
            provider="provider",
            mode="chat",
            input_price=2.0,
            output_price=6.0,
        ),
    ]
    monkeypatch.setattr("triune.onboarding.providers.get_chat_models", lambda _provider: models)

    entries = catalog_model_entries("provider")

    premium = entries[0]
    assert premium.metadata.context_window == 100_000
    assert premium.metadata.max_output_tokens == 20_000
    assert premium.metadata.cost_tier == ModelCostTier.PREMIUM
    assert premium.metadata.supports(ModelCapability.TOOL_USE) is True
    assert premium.metadata.supports(ModelCapability.REASONING) is True
    assert premium.metadata.supports(ModelCapability.VISION) is False
    assert premium.metadata.supports(ModelCapability.STRUCTURED_OUTPUT) is True
    assert entries[1].metadata.cost_tier == ModelCostTier.ECONOMY
    assert entries[2].metadata.cost_tier == ModelCostTier.STANDARD


def test_resolve_catalog_model_uses_intent_and_configured_precedence(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    models = [
        ModelInfo(
            name="model-economy",
            provider="provider",
            mode="chat",
            input_price=0.1,
            output_price=0.2,
        ),
        ModelInfo(
            name="model-premium",
            provider="provider",
            mode="chat",
            input_price=10.0,
            output_price=30.0,
        ),
    ]
    monkeypatch.setattr("triune.onboarding.providers.get_chat_models", lambda _provider: models)

    powerful = resolve_catalog_model("provider", intent=ModelIntent.POWERFUL)
    configured = resolve_catalog_model(
        "provider",
        intent=ModelIntent.POWERFUL,
        configured_default="model-configured",
        family="other",
    )

    assert powerful.model_id == "model-premium"
    assert powerful.source == ModelResolutionSource.LIVE_CATALOG
    assert configured.model_id == "model-configured"
    assert configured.source == ModelResolutionSource.CONFIGURED_DEFAULT


def test_resolve_catalog_default_preserves_provider_policy(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Default resolution skips specialty models after family filtering."""
    models = [
        ModelInfo(name="gpt-audio-new", provider="gateway", mode="chat"),
        ModelInfo(name="gpt-general", provider="gateway", mode="chat"),
        ModelInfo(name="claude-general", provider="gateway", mode="chat"),
    ]
    monkeypatch.setattr("triune.onboarding.providers.get_chat_models", lambda provider: models)

    resolution = resolve_catalog_model("gateway", family="openai")

    assert resolution.model_id == "gpt-general"
    assert resolution.source == ModelResolutionSource.CONFIGURED_DEFAULT


def test_resolve_catalog_default_preserves_provider_tier_policy(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Default resolution retains broadly accessible provider tiers."""
    monkeypatch.setattr(
        "triune.onboarding.providers.get_chat_models",
        lambda _provider: [
            ModelInfo(name="claude-opus-new", provider="anthropic", mode="chat"),
            ModelInfo(name="claude-sonnet-stable", provider="anthropic", mode="chat"),
        ],
    )

    resolution = resolve_catalog_model("anthropic", family="claude")

    assert resolution.model_id == "claude-sonnet-stable"
    assert resolution.source == ModelResolutionSource.CONFIGURED_DEFAULT


def test_resolve_catalog_model_fails_when_discovery_is_empty(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr("triune.onboarding.providers.get_chat_models", lambda provider: [])

    with pytest.raises(
        ModelResolutionError,
        match="configure an explicit model or retry when catalog discovery is available",
    ):
        resolve_catalog_model("provider")


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-a5fb3d8fe16472"
)
def test_spec_harness_derivation() -> None:
    """Harness derives from ``config["harness"]`` then ``executor.type``.

    Mirrors the runner's ``_resolve_harness_config`` rule — a drift here
    would route a worker's provider resolution to the wrong harness.
    """
    assert spec_harness(_worker_spec("codex-native")) == "codex-native"
    assert (
        spec_harness(AgentSpec(spec_version=1, executor=ExecutorSpec(type="claude_sdk")))
        == "claude_sdk"
    )
    assert spec_harness(SimpleNamespace()) is None


@pytest.mark.parametrize(
    ("provider_base", "expected"),
    [
        ("https://api.openai.com/v1", "https://api.openai.com/v1/models"),
        ("https://api.openai.com/v1/", "https://api.openai.com/v1/models"),
        ("https://api.anthropic.com", "https://api.anthropic.com/v1/models"),
        ("https://api.z.ai/api/coding/paas/v4", "https://api.z.ai/api/coding/paas/v4/models"),
        ("https://api.z.ai/api/coding/paas/v4/", "https://api.z.ai/api/coding/paas/v4/models"),
        ("https://gw.example.com/v6", "https://gw.example.com/v6/models"),
        ("https://gw.example.com/v10", "https://gw.example.com/v10/models"),
        ("https://gw.example.com/v1beta", "https://gw.example.com/v1beta/v1/models"),
        ("https://gw.example.com/v4/proxy", "https://gw.example.com/v4/proxy/v1/models"),
        ("https://gw.example.com/v٤", "https://gw.example.com/v٤/v1/models"),
        ("https://v4", "https://v4/v1/models"),
    ],
)
@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-c9b56569407d79"
)
def test_models_url_appends_models_to_any_versioned_base(
    provider_base: str, expected: str
) -> None:
    """A base already ending in ``/v<n>`` lists at ``<base>/models``, not ``/v1/models``."""
    assert model_catalog._models_url(provider_base) == expected


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-916502cf7edb17"
)
def test_openai_compatible_listing_hits_the_versioned_base() -> None:
    """Live discovery for a ``/v4`` base GETs ``<base>/models`` and parses the page."""
    requests_seen: list[httpx.Request] = []

    def _handler(request: httpx.Request) -> httpx.Response:
        requests_seen.append(request)
        if request.url.path != "/api/coding/paas/v4/models":
            return httpx.Response(404, json={"error": "not found"})
        return httpx.Response(
            200,
            json={"data": [{"id": "glm-4.6", "context_length": 200000}, {"id": "glm-4.5-air"}]},
        )

    provider = ResolvedModelProvider(
        kind="key",
        family="openai",
        base_url="https://api.z.ai/api/coding/paas/v4",
        api_key="test-key",
    )

    listing = model_catalog._fetch_openai_compatible_listing(
        provider, transport=httpx.MockTransport(_handler)
    )

    assert [str(request.url) for request in requests_seen] == [
        "https://api.z.ai/api/coding/paas/v4/models"
    ]
    assert [(m.id, m.context_window) for m in listing.models] == [
        ("glm-4.6", 200000),
        ("glm-4.5-air", None),
    ]


def test_openai_compatible_listing_mints_bearer_via_auth_command(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    """A family with only ``auth_command`` mints its bearer via the shell.

    Dynamic-credential providers carry no static key at all — the
    enumerator must run the command and send its stdout as the bearer,
    or every such deployment silently degrades to ``none``.

    :param monkeypatch: Pytest monkeypatch fixture.
    :param tmp_path: Per-test temp dir.
    """
    _isolate_config(
        monkeypatch,
        tmp_path,
        "providers:\n"
        "  mygw:\n"
        "    kind: gateway\n"
        "    default: true\n"
        "    openai:\n"
        "      base_url: https://gw.example.com/v1\n"
        "      auth_command: printf tok-from-cmd\n"
        "      wire_api: chat\n",
    )
    seen_auth: list[str | None] = []

    def _handler(request: httpx.Request) -> httpx.Response:
        """Capture the Authorization header and serve one model."""
        seen_auth.append(request.headers.get("authorization"))
        return httpx.Response(
            200, json={"data": [{"id": "qwen/qwen3.7-plus", "context_length": 131072}]}
        )

    # pi has no family filter, so the qwen id must survive into the row.
    listing = list_models_for_worker(
        _worker_spec("pi"), "pi", transport=httpx.MockTransport(_handler)
    )

    # The minted token (the command's stdout, stripped) is the bearer.
    assert seen_auth == ["Bearer tok-from-cmd"]
    assert listing.source == "openai-compatible"
    assert [m.id for m in listing.models] == ["qwen/qwen3.7-plus"]


def test_keychain_credential_ref_degrades_not_crashes(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    """A ``keychain:`` secret ref (deferred, unsupported) degrades cleanly.

    ``resolve_secret`` raises for keychain refs; the enumerator must
    surface that as a non-crashing degraded row whose note explains the
    credential problem instead of propagating the exception to the tool.

    :param monkeypatch: Pytest monkeypatch fixture.
    :param tmp_path: Per-test temp dir.
    """
    _isolate_config(
        monkeypatch,
        tmp_path,
        "providers:\n"
        "  locked:\n"
        "    kind: gateway\n"
        "    default: true\n"
        "    openai:\n"
        "      base_url: https://gw.example.com/v1\n"
        "      api_key_ref: keychain:my-secret\n"
        "      wire_api: chat\n",
    )

    def _handler(request: httpx.Request) -> httpx.Response:
        """Fail the test if any network call happens without a credential."""
        raise AssertionError("no HTTP call should be made when the secret is unresolvable")

    listing = list_models_for_worker(
        _worker_spec("codex-native"), "codex-native", transport=httpx.MockTransport(_handler)
    )

    assert listing.source == "none"
    assert not listing.models
    assert listing.note, "degraded keychain row must carry an explanatory note"


# ── Generic ACP curation (acp_curated_models) ───────────────────────────────


_GATEWAY_WITH_MODELS = (
    "providers:\n"
    "  bifrost:\n"
    "    kind: gateway\n"
    "    default: true\n"
    "    anthropic:\n"
    "      base_url: https://gw.example.com/anthropic\n"
    "      api_key: sk-anthropic\n"
    "      models:\n"
    "        default: claude-fable-5\n"
    "        opus: claude-opus-x\n"
    "    openai:\n"
    "      base_url: https://gw.example.com/openai\n"
    "      api_key: sk-openai\n"
    "      wire_api: chat\n"
    "      models:\n"
    "        default: gpt-5.4\n"
    "        reasoner: claude-fable-5\n"
)


@pytest.mark.parametrize("harness", ["acp", "acp:custom"])
@pytest.mark.parametrize("has_credentials", [False, True])
def test_acp_listing_uses_only_curated_ids_without_remote_discovery(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
    harness: str,
    has_credentials: bool,
) -> None:
    """ACP discovery matches the configured policy regardless of gateway credentials."""
    _isolate_config(
        monkeypatch,
        tmp_path,
        "providers:\n"
        "  gateway:\n"
        "    kind: gateway\n"
        "    openai:\n"
        "      base_url: https://gateway.example.com/v1\n"
        "      api_key: $ACP_TEST_CATALOG_API_KEY\n"
        "      models:\n"
        "        alternate: vendor/custom-b\n"
        "        primary: gpt-5.4\n"
        "        default: primary\n",
    )
    if has_credentials:
        monkeypatch.setenv("ACP_TEST_CATALOG_API_KEY", "fake-key")
    else:
        monkeypatch.delenv("ACP_TEST_CATALOG_API_KEY", raising=False)
    requests_seen: list[httpx.Request] = []

    def handler(request: httpx.Request) -> httpx.Response:
        requests_seen.append(request)
        return httpx.Response(
            200,
            json={
                "data": [
                    {"id": "gpt-5.4"},
                    {"id": "vendor/custom-b"},
                    {"id": "outside-configured-list"},
                ]
            },
        )

    listing = list_models_for_worker(
        _worker_spec(harness, auth=ProviderAuth(name="gateway")),
        harness,
        transport=httpx.MockTransport(handler),
    )

    assert [entry.id for entry in listing.models] == [
        "gpt-5.4",
        "vendor/custom-b",
    ]
    assert listing.source == "static"
    assert listing.verified is False
    assert requests_seen == []


@pytest.mark.parametrize(
    "models_yaml",
    [
        "",
        "      models:\n        default: gpt-5\n",
        "      models:\n        default: primary\n        primary: gpt-5\n        fast: gpt-5\n",
    ],
)
def test_acp_listing_without_curation_keeps_live_discovery(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, models_yaml: str
) -> None:
    """Default-only and uncurated providers retain their unrestricted remote catalog."""
    _isolate_config(
        monkeypatch,
        tmp_path,
        "providers:\n"
        "  gateway:\n"
        "    kind: gateway\n"
        "    openai:\n"
        "      base_url: https://gateway.example.com/v1\n"
        "      api_key: fake-key\n" + models_yaml,
    )
    requests_seen: list[httpx.Request] = []

    def handler(request: httpx.Request) -> httpx.Response:
        requests_seen.append(request)
        return httpx.Response(
            200,
            json={"data": [{"id": "gpt-5"}, {"id": "vendor/other-model"}]},
        )

    listing = list_models_for_worker(
        _worker_spec("acp:custom", auth=ProviderAuth(name="gateway")),
        "acp:custom",
        transport=httpx.MockTransport(handler),
    )

    assert {entry.id for entry in listing.models} == {"gpt-5", "vendor/other-model"}
    assert listing.source == "openai-compatible"
    assert listing.verified is True
    assert len(requests_seen) == 1


@pytest.mark.parametrize("model", [None, "gpt-5.4", "outside-configured-list"])
def test_acp_curated_models_independent_of_session_model(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, model: str | None
) -> None:
    """A session override cannot expand or reorder the configured shortlist."""
    _isolate_config(monkeypatch, tmp_path, _GATEWAY_WITH_MODELS)
    spec = _worker_spec("acp:custom", model=model, auth=ProviderAuth(name="bifrost"))
    assert model_catalog.acp_curated_models(spec) == (
        "claude-fable-5",
        "claude-opus-x",
        "gpt-5.4",
    )


def test_acp_curated_models_without_models_map_is_unrestricted(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    """Selecting a provider without model curation leaves overrides unrestricted."""
    _isolate_config(
        monkeypatch,
        tmp_path,
        "providers:\n"
        "  bifrost:\n"
        "    kind: gateway\n"
        "    default: true\n"
        "    anthropic:\n"
        "      base_url: https://gw.example.com/anthropic\n"
        "      api_key: sk-anthropic\n",
    )
    spec = _worker_spec("acp:custom", model="claude-x", auth=ProviderAuth(name="bifrost"))
    assert model_catalog.acp_curated_models(spec) == ()
    model_catalog.validate_acp_model(spec, "another-model")


def test_acp_curated_models_provider_default_leads_when_unpinned(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    """The provider's ``models["default"]`` tier leads an unpinned shortlist.

    Gateway deployments curate the default tier as the launch model. When
    neither the spec nor the configured ACP agent pins a model, the picker
    must present that tier first (it becomes the default row) instead of
    falling back to raw config order.
    """
    _isolate_config(monkeypatch, tmp_path, _GATEWAY_WITH_MODELS)
    spec = _worker_spec("acp:custom", auth=ProviderAuth(name="bifrost"))
    assert model_catalog.acp_curated_models(spec) == (
        "claude-fable-5",
        "claude-opus-x",
        "gpt-5.4",
    )


def test_acp_curated_models_default_alias_resolves_to_concrete_id(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    """``default:`` naming another tier resolves to the concrete model id.

    Gateway deployments alias tier names (``deepseek-pro``) to model ids
    (``deepseek-v4-pro``) and reference an alias from ``default:``. Launch
    and picker rows must be concrete ids: the alias itself never appears as
    launch or a list row, and the aliased tier's id stays deduplicated.
    """
    _isolate_config(
        monkeypatch,
        tmp_path,
        "providers:\n"
        "  bifrost:\n"
        "    kind: gateway\n"
        "    default: true\n"
        "    openai:\n"
        "      base_url: https://gw.example.com/v1\n"
        "      api_key: sk-openai\n"
        "      wire_api: chat\n"
        "      models:\n"
        "        gemma: gemma-4-31B-it\n"
        "        deepseek-pro: deepseek-v4-pro\n"
        "        default: deepseek-pro\n",
    )
    spec = _worker_spec("acp:custom", auth=ProviderAuth(name="bifrost"))
    assert model_catalog.acp_curated_models(spec) == (
        "deepseek-v4-pro",
        "gemma-4-31B-it",
    )
    assert model_catalog._acp_launch_model(spec) == "deepseek-v4-pro"


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-fd21069f95d31e"
)
def test_acp_curated_models_empty_without_provider_or_model(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    """No provider config and no model: empty shortlist, no picker."""
    _isolate_config(monkeypatch, tmp_path, "")
    assert model_catalog.acp_curated_models(_worker_spec("acp")) == ()


def test_resolve_provider_acp_slug_canonicalizes_and_prefers_anthropic(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    """``acp:<slug>`` resolves like ``acp``: family-agnostic, anthropic first."""
    _isolate_config(monkeypatch, tmp_path, _GATEWAY_WITH_MODELS)
    provider = resolve_model_provider(
        _worker_spec("acp:whatever", model="claude-fable-5", auth=ProviderAuth(name="bifrost")),
        "acp:whatever",
    )
    assert provider.kind == "gateway"
    assert provider.family == "anthropic"


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-672d8255382926"
)
def test_resolve_provider_acp_reports_none_when_unconfigured(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    """A bare acp session with no provider resolves to kind=none, not an error."""
    _isolate_config(monkeypatch, tmp_path, "")
    provider = resolve_model_provider(_worker_spec("acp"), "acp")
    assert provider.kind == "none"


@pytest.mark.parametrize("model", [None, "gemini-2.5-pro"])
@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-2992f2afd59792"
)
def test_acp_ignores_unrelated_global_provider(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, model: str | None
) -> None:
    """A default provider for other harnesses cannot configure a vendor-owned ACP agent."""
    _isolate_config(monkeypatch, tmp_path, _GATEWAY_WITH_MODELS)
    spec = _worker_spec("acp:gemini", model=model)
    assert model_catalog._acp_launch_model(spec) == model
    assert model_catalog.acp_curated_models(spec) == ()
    assert resolve_model_provider(spec, "acp:gemini").kind == "none"
    model_catalog.validate_acp_model(spec, "another-gemini-model")


@pytest.mark.parametrize(
    "models_yaml",
    [
        "        default: gpt-5\n",
        "        default: primary\n        primary: gpt-5\n        fast: gpt-5\n",
    ],
)
def test_acp_default_only_provider_does_not_restrict_model_selection(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, models_yaml: str
) -> None:
    """One distinct configured model is a default, even when multiple aliases name it."""
    _isolate_config(
        monkeypatch,
        tmp_path,
        "providers:\n"
        "  gateway:\n"
        "    kind: gateway\n"
        "    openai:\n"
        "      base_url: https://gateway.example.com/v1\n"
        "      api_key: fake-key\n"
        "      models:\n" + models_yaml,
    )
    spec = _worker_spec("acp:custom", auth=ProviderAuth(name="gateway"))
    assert model_catalog._acp_launch_model(spec) == "gpt-5"
    assert model_catalog.acp_curated_models(spec) == ()
    spec.executor.model = "another-model"
    assert model_catalog.acp_curated_models(spec) == ()
    model_catalog.validate_acp_model(spec, "another-model")


def test_embedded_acp_agent_uses_explicit_provider_default(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    """An embedded agent without a model uses its selected provider's default."""
    _isolate_config(
        monkeypatch,
        tmp_path,
        _GATEWAY_WITH_MODELS + "acp:\n"
        "  agents:\n"
        "    - name: Other agent\n"
        "      command: other-agent\n"
        "      model: unrelated-model\n",
    )
    spec = _worker_spec("acp:embedded", auth=ProviderAuth(name="bifrost"))
    spec.executor.config["acp_agent"] = {"name": "Embedded", "command": "custom-acp"}
    assert model_catalog._acp_launch_model(spec) == "claude-fable-5"


@pytest.mark.parametrize("embedded", [False, True])
@pytest.mark.parametrize("model", ["lab-custom", "lab/custom"])
@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-02f6382379ebca"
)
def test_explicit_acp_agent_namespaced_model_is_preserved(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, embedded: bool, model: str
) -> None:
    """An agent's explicit model is a vendor-local id, regardless of its prefix."""
    config = (
        f"acp:\n  agents:\n    - name: Custom\n      command: custom-acp\n      model: {model}\n"
    )
    _isolate_config(monkeypatch, tmp_path, config)
    spec = _worker_spec("acp:custom")
    if embedded:
        spec.executor.config["acp_agent"] = {
            "name": "Embedded",
            "command": "embedded-acp",
            "model": model,
        }
    assert model_catalog._acp_launch_model(spec) == model


def test_acp_curated_namespaced_spec_model_is_preserved(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    """Curated provider IDs retain their namespace through launch selection."""
    _isolate_config(
        monkeypatch,
        tmp_path,
        _GATEWAY_WITH_MODELS.replace("claude-opus-x", "lab-custom"),
    )
    spec = _worker_spec("acp:custom", model="lab-custom", auth=ProviderAuth(name="bifrost"))
    assert model_catalog._acp_launch_model(spec) == "lab-custom"
    model_catalog.validate_acp_model(spec, "lab-custom")


def test_acp_curated_models_do_not_include_agent_default(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    """An agent default outside the provider set cannot silently expand its policy."""
    from triune.errors import ErrorCode, TriuneError

    _isolate_config(monkeypatch, tmp_path, _GATEWAY_WITH_MODELS)
    spec = _worker_spec("acp:custom", auth=ProviderAuth(name="bifrost"))
    spec.executor.config["acp_agent"] = {
        "name": "Custom",
        "command": "custom-acp",
        "model": "outside-configured-list",
    }
    launch = model_catalog._acp_launch_model(spec)
    assert launch == "outside-configured-list"
    assert launch not in model_catalog.acp_curated_models(spec)
    with pytest.raises(TriuneError, match="configured model list") as error:
        model_catalog.validate_acp_model(spec, launch)
    assert error.value.code == ErrorCode.INVALID_INPUT
    model_catalog.validate_acp_model(spec, "gpt-5.4")
    model_catalog.validate_acp_model(spec, None)


@pytest.mark.parametrize("model", [None, "another-model"])
def test_acp_missing_explicit_provider_is_not_unrestricted(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, model: str | None
) -> None:
    """A stale provider reference rejects both ordinary selections and resets."""
    from triune.errors import ErrorCode, TriuneError

    _isolate_config(monkeypatch, tmp_path, "")
    spec = _worker_spec("acp:custom", auth=ProviderAuth(name="removed-provider"))
    with pytest.raises(TriuneError, match="no such provider") as error:
        model_catalog.validate_acp_model(spec, model)
    assert error.value.code == ErrorCode.INVALID_INPUT
    with pytest.raises(TriuneError, match="no such provider"):
        model_catalog._acp_launch_model(spec)


def test_acp_provider_resolution_failure_does_not_become_empty_catalog(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    """A failed provider read preserves its cause and never advertises unrestricted models."""
    from triune.errors import ErrorCode, TriuneError

    _isolate_config(monkeypatch, tmp_path, _GATEWAY_WITH_MODELS)
    failure = RuntimeError("provider configuration unavailable")

    def fail_resolution(*_args: object, **_kwargs: object) -> None:
        raise failure

    monkeypatch.setattr("triune.runtime.workflow._resolve_provider_for_build", fail_resolution)
    spec = _worker_spec("acp:custom", auth=ProviderAuth(name="bifrost"))
    with pytest.raises(TriuneError, match="Cannot resolve ACP provider 'bifrost'") as error:
        model_catalog.acp_curated_models(spec)
    assert error.value.code == ErrorCode.INTERNAL_ERROR
    assert error.value.__cause__ is failure
    with pytest.raises(TriuneError, match="Cannot resolve ACP provider"):
        model_catalog._acp_launch_model(spec)

    unbound = _worker_spec("acp:custom")
    assert model_catalog.acp_curated_models(unbound) == ()
    model_catalog.validate_acp_model(unbound, "another-model")
