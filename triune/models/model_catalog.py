# Modified for Triune.
"""Deterministic model enumeration for sub-agent model awareness.

Backs the ``sys_list_models`` runner builtin: for each sub-agent worker
of an orchestrator's spec (plus the orchestrator brain itself), resolve
the model provider the spawn/launch paths would actually use — the same
precedence as :func:`triune.runtime.workflow._resolve_provider_for_build`
followed by the legacy auth fallthrough the spawn-env builders apply —
and enumerate that provider's live model listing.

Enumeration is deterministic per provider kind:

- ``key`` with the ``anthropic`` family → ``GET <base_url>/v1/models``
  with ``x-api-key`` headers (source ``"anthropic-api"``).
- ``key`` (openai family) / ``gateway`` / ``local`` →
  ``GET <base_url>/v1/models`` with a bearer token (source
  ``"openai-compatible"``).
- ``subscription`` → live CLI discovery for Cursor; curated static aliases for
  CLIs without a listing API (source ``"static"``, ``verified: false``).
- ``cli-config`` → native Claude/Codex shared probe catalogs (source ``"cli"``)
  when available, otherwise an empty static listing. Credentials are
  resolved by the CLI at launch.
- anything unresolvable → source ``"none"`` with an explanatory note,
  which doubles as a dead-worker preflight signal.
"""

from __future__ import annotations

import hashlib
import json
import logging
import os
import re
import subprocess
import threading
from dataclasses import dataclass, field, replace
from typing import TYPE_CHECKING, Any, Literal, TypeAlias, cast
from urllib.parse import urlsplit

import click
import httpx
from cachetools import TTLCache
from triune_client._http import is_loopback_url

from triune._platform import default_shell_argv
from triune.harness_aliases import canonicalize_harness
from triune.llms.anthropic_model_metadata import parse_anthropic_model_metadata
from triune.llms.routing import is_retired_model_route
from triune.models.model_metadata import (
    ModelCapability,
    ModelCostTier,
    ModelIntent,
    ModelMetadata,
)
from triune.models.model_override import is_codex_compatible_model, model_family_mismatch
from triune.models.model_resolver import (
    ModelResolution,
    ModelResolutionError,
    ModelResolutionRequest,
    resolve_model,
)
from triune.onboarding.provider_config import (
    ANTHROPIC_FAMILY,
    BEDROCK_KIND,
    CLI_CONFIG_KIND,
    GATEWAY_KIND,
    KEY_KIND,
    LOCAL_KIND,
    OPENAI_FAMILY,
    SUBSCRIPTION_KIND,
    ProviderEntry,
    valid_setup_endpoint,
)
from triune.util.json_types import JsonObject as _JsonObject

if TYPE_CHECKING:
    from triune.onboarding.providers import ModelInfo
    from triune.spec.types import AgentSpec

_logger = logging.getLogger(__name__)

# Sentinel kind for "no usable provider resolved" rows.
NONE_KIND = "none"

# ~5 min: provider listings change rarely; a turn that fans out many
# dispatches should never re-fetch per call.
_CATALOG_TTL_S = 300.0
_HTTP_TIMEOUT_S = 10.0
_AUTH_COMMAND_TIMEOUT_S = 15.0

# Header version the Anthropic models API requires (same value as
# ``triune/llms/adapters/anthropic.py``).
_ANTHROPIC_API_VERSION = "2023-06-01"

_ProviderHarness: TypeAlias = Literal[
    "claude-sdk",
    "codex",
    "pi",
    "openai-agents-sdk",
    "kimi",
    "qwen",
    "acp",
]

# Harness spellings -> the workflow harness whose provider resolution they
# share; natives resolve via their SDK sibling (the resolve_native_* rule).
_PROVIDER_RESOLUTION_HARNESS: dict[str, _ProviderHarness] = {
    "claude-sdk": "claude-sdk",
    "claude_sdk": "claude-sdk",
    "claude": "claude-sdk",
    "claude-native": "claude-sdk",
    "native-claude": "claude-sdk",
    "codex": "codex",
    "codex-native": "codex",
    "native-codex": "codex",
    "pi": "pi",
    "pi-native": "pi",
    "native-pi": "pi",
    "openai-agents": "openai-agents-sdk",
    "openai-agents-sdk": "openai-agents-sdk",
    "agents_sdk": "openai-agents-sdk",
    # Kimi Code CLI is multi-provider; it shares no resolution path with an
    # existing harness. The identity entry keeps callers that iterate this
    # map (e.g. ``list_models_for_worker``) finding the harness so they
    # don't fall through to a noisy "unknown harness" branch.
    "kimi": "kimi",
    "kimi-code": "kimi",
    # Native Kimi TUI harness shares the multi-provider kimi resolution path.
    "kimi-native": "kimi",
    # Generic ACP (and its acp:<slug> ids, canonicalized before lookup) is
    # family-agnostic like kimi; the curated picker reads every family's
    # models: map from the resolved entry (see acp_curated_models).
    "acp": "acp",
    "qwen": "qwen",
}

# These credentials belong to their own SDK or native process. Only native
# Cursor can use the separate cursor-agent CLI catalog.
_HARNESS_OWNED_AUTH = frozenset({"antigravity", "antigravity-native", "cursor", "copilot"})
_CURSOR_HARNESSES = frozenset({"cursor-native", "native-cursor"})

# devin authenticates through its own ``devin auth login`` (Triune stores no
# Devin credential), so — like cursor-agent — the CLI is the authority on which
# models the account may use and the listing is a live CLI probe, not a
# provider-config lookup.
_DEVIN_HARNESSES: frozenset[str] = frozenset({"devin-native", "native-devin"})

# Preferred inline family per single-family harness (pi consumes both).
_KEY_AUTH_FAMILY: dict[str, str] = {
    "claude-sdk": ANTHROPIC_FAMILY,
    "codex": OPENAI_FAMILY,
    "openai-agents-sdk": OPENAI_FAMILY,
    "qwen": OPENAI_FAMILY,
}

# Multi-family providers (pi): anthropic first, matching _apply_provider_to_pi.
_FAMILY_PREFERENCE = (ANTHROPIC_FAMILY, OPENAI_FAMILY)


@dataclass(frozen=True)
class ModelEntry:
    """One model a worker can run.

    :param id: Provider-local model id, e.g.
        ``"claude-sonnet-4-6"`` or ``"gpt-5.4-mini"``.
    :param family: Vendor family token — ``"claude"``, ``"openai"``, or
        ``"other"``.
    :param metadata: Provider-neutral capabilities and limits. Metadata fields
        remain unknown when the listing API reports only a model id.
    """

    id: str
    family: str
    metadata: ModelMetadata = field(default_factory=ModelMetadata)

    @property
    def context_window(self) -> int | None:
        """Return the normalized context window for compatibility callers."""
        return self.metadata.context_window


@dataclass(frozen=True)
class ModelListing:
    """A worker's enumerated model list plus its provenance.

    :param source: Where the list came from —
        ``"openai-compatible"``, ``"anthropic-api"``, ``"cli"``,
        ``"static"``, or ``"none"``.
    :param verified: ``True`` when the list was fetched live from the
        provider; ``False`` for static/curated or empty listings.
    :param models: The enumerated models, e.g.
        ``(ModelEntry(id="gpt-5-4", family="openai"),)``.
    :param note: Human-readable provenance / failure explanation.
    """

    source: str
    verified: bool
    models: tuple[ModelEntry, ...]
    note: str


@dataclass(frozen=True)
class ResolvedModelProvider:
    """The model provider a worker's spawn/launch path would route through.

    :param kind: Provider kind — ``"key"`` / ``"gateway"`` / ``"local"``
        / ``"subscription"`` / ``"cli-config"`` from
        the provider config layer, or ``"none"`` when no usable provider
        resolved.
    :param family: ``"anthropic"`` / ``"openai"`` for inline-family
        kinds, else ``None``.
    :param base_url: Endpoint base URL for inline-family kinds, e.g.
        ``"https://openrouter.ai/api/v1"``.
    :param api_key: Resolved static credential for inline-family kinds.
        Never serialized into tool output.
    :param auth_command: Shell command printing a bearer token, for
        providers configured with a dynamic credential.
    :param cli: ``"claude"`` / ``"codex"`` / ``"cursor-agent"`` for
        ``kind="subscription"``; ``"claude"`` / ``"codex"`` for
        ``kind="cli-config"``.
    :param model_provider: Codex config.toml provider id for ``kind="cli-config"``.
    :param detail: Non-secret descriptor of how the provider resolved,
        e.g. ``"provider 'openrouter'"`` — used in listing notes.
    """

    kind: str
    family: str | None = None
    base_url: str | None = None
    api_key: str | None = field(default=None, repr=False)
    auth_command: str | None = field(default=None, repr=False)
    cli: str | None = None
    model_provider: str | None = None
    detail: str = ""


def _validated_model_base_url(value: str) -> str:
    """Require an unambiguous API root before using a credential or running a helper."""
    error = "Expected an HTTP(S) model base URL without credentials, query or fragment"
    if not valid_setup_endpoint(value) or re.search(r"[?#$]", value):
        raise ValueError(error)
    try:
        url = httpx.URL(value)
    except (ValueError, httpx.InvalidURL):
        raise ValueError(error) from None
    if not url.host or "%" in url.host or url.port == 0:
        raise ValueError(error)
    return value


def openai_agents_base_url(override: str | None) -> str:
    """Pin discovery and generation to the same explicit, inherited or default endpoint."""
    from triune.onboarding.configure_models import default_base_url_for_family

    # The SDK merges custom headers after its bearer header. A second auth
    # source or a different virtual host would invalidate the selected pair.
    for line in os.environ.get("OPENAI_CUSTOM_HEADERS", "").splitlines():
        name, separator, _ = line.partition(":")
        if separator and name.strip().lower() in {
            "host",
            "authorization",
            "proxy-authorization",
            "api-key",
            "x-api-key",
            "cookie",
        }:
            raise ValueError("OPENAI_CUSTOM_HEADERS cannot override host or authentication")
    if override is None:
        override = os.environ.get("OPENAI_BASE_URL")
    if override is None:
        override = default_base_url_for_family(OPENAI_FAMILY)
    return _validated_model_base_url(override)


def _model_configuration_host(base_url: str) -> str | None:
    """Extract a host without carrying URL userinfo into browser metadata."""
    try:
        parsed = urlsplit(base_url if "://" in base_url else f"//{base_url}")
        if not parsed.hostname:
            return None
        hostname = f"[{parsed.hostname}]" if ":" in parsed.hostname else parsed.hostname
        port = parsed.port
    except ValueError:
        return None
    return f"{hostname}:{port}" if port is not None else hostname


def model_configuration_source(
    provider: ResolvedModelProvider, *, harness: str | None = None
) -> dict[str, str] | None:
    """Return non-secret coordinates describing how a model is reached."""
    if provider.kind == NONE_KIND:
        return None

    # Native Claude deliberately ignores legacy api_key auth and uses its own
    # CLI login. Named key providers still route through the configured key.
    if (
        harness in {"claude-native", "native-claude"}
        and provider.kind == KEY_KIND
        and provider.detail == "api_key auth"
    ):
        return {"kind": SUBSCRIPTION_KIND, "label": "Subscription", "name": "claude"}

    source: dict[str, str] = {"kind": provider.kind}
    if provider.kind == SUBSCRIPTION_KIND:
        source.update(label="Subscription", name=provider.cli or "CLI login")
    elif provider.kind in {"gateway", "local"}:
        source["label"] = "AI Gateway" if provider.kind == "gateway" else "Local"
        name = provider.detail.removeprefix("provider '").removesuffix("'")
        if name:
            source["name"] = name
    elif provider.kind == CLI_CONFIG_KIND:
        source.update(label="CLI config", name=provider.detail or provider.cli or "Codex")
    elif provider.kind == BEDROCK_KIND:
        source["label"] = "Bedrock"
        name = provider.detail.removeprefix("provider '").removesuffix("'")
        if name:
            source["name"] = name
    else:
        source["label"] = "API key"
        name = provider.family or provider.detail.removeprefix("provider '").removesuffix("'")
        if name:
            source["name"] = name
    if provider.base_url and (host := _model_configuration_host(provider.base_url)):
        source["host"] = host
    return source


def is_direct_openai_provider(provider: ResolvedModelProvider) -> bool:
    """Return whether *provider* targets OpenAI's canonical models API."""
    if provider.family != OPENAI_FAMILY or not provider.base_url:
        return False
    from triune.onboarding.configure_models import default_base_url_for_family

    canonical = default_base_url_for_family(OPENAI_FAMILY)
    return _models_url(provider.base_url).lower() == _models_url(canonical).lower()


# Unfiltered listings keyed by provider identity. TTLCache is not thread-safe
# and enumeration runs via asyncio.to_thread, so accesses lock; the HTTP fetch
# stays outside it (duplicate fetches are benign, corruption is not).
_listing_cache: TTLCache[tuple[str, ...], ModelListing] = TTLCache(maxsize=64, ttl=_CATALOG_TTL_S)
_listing_cache_lock = threading.Lock()


def _credential_fingerprint(provider: ResolvedModelProvider) -> str:
    """Non-secret identity of the provider's credential for cache keying.

    Two providers sharing kind + base_url but holding different
    credentials may see different listings, so the cache key must carry
    credential identity without ever storing the secret itself.

    :param provider: The resolved provider descriptor.
    :returns: A sha256-prefix hex digest of the resolved credential,
        e.g. ``"9f86d081884c7d65"``; ``""``
        when the provider carries no inline credential.
    """
    if not provider.api_key:
        return ""
    return hashlib.sha256(provider.api_key.encode()).hexdigest()[:16]


def _listing_cache_key(provider: ResolvedModelProvider) -> tuple[str, ...]:
    """Cache identity for one provider's unfiltered listing.

    Carries the full provider coordinates — kind, family,
    base URL, CLI, the non-secret ``detail`` (provider name), and a
    credential fingerprint — so distinct providers never replay each
    other's listings.

    :param provider: The resolved provider descriptor.
    :returns: A hashable tuple of non-secret identity strings.
    """
    return (
        provider.kind,
        provider.family or "",
        provider.base_url or "",
        provider.cli or "",
        provider.detail,
        _credential_fingerprint(provider),
    )


def clear_model_catalog_cache() -> None:
    """Drop every cached provider listing.

    Listings are cached per provider identity for
    :data:`_CATALOG_TTL_S`; call this after reconfiguring providers (or
    between tests) to force a fresh fetch.
    """
    with _listing_cache_lock:
        _listing_cache.clear()


def model_family_token(model_id: str) -> str:
    """Tag a model id with the harness family that can serve it.

    Shares the token rule with
    :func:`triune.models.model_override.model_family_mismatch`: Claude ids
    contain ``"claude"``; the ``"openai"`` token covers every
    codex-compatible id (gpt/codex plus the GLM and Kimi families, which
    serve on the same Responses wire).

    :param model_id: Model id, e.g. ``"claude-opus-4-8"``.
    :returns: ``"claude"``, ``"openai"``, or ``"other"``.
    """
    if "claude" in model_id.lower():
        return "claude"
    if is_codex_compatible_model(model_id):
        return "openai"
    return "other"


def catalog_model_entries(provider_name: str) -> tuple[ModelEntry, ...]:
    """Load provider chat models as normalized resolver candidates.

    The upstream MLflow catalog is fetched and cached by
    :func:`triune.onboarding.providers.get_chat_models`. This adapter keeps
    provider discovery separate from selection while preserving catalog order
    as the resolver's deterministic tie-breaker.

    :param provider_name: MLflow catalog provider, e.g. ``"openai"`` or
        ``"anthropic"``.
    :returns: Normalized model entries, newest/preferred catalog entries first.
    """
    from triune.onboarding.providers import get_chat_models

    if not provider_name.strip() or provider_name.strip().lower() == "databricks":
        raise ModelResolutionError("Choose a supported catalog provider explicitly.")
    models = get_chat_models(provider_name)
    cost_tiers = _catalog_cost_tiers(models)
    entries: list[ModelEntry] = []
    for index, model in enumerate(models):
        supported: set[ModelCapability] = set()
        unsupported: set[ModelCapability] = set()
        for capability, value in (
            (ModelCapability.TOOL_USE, model.supports_function_calling),
            (ModelCapability.REASONING, model.supports_reasoning),
            (ModelCapability.VISION, model.supports_vision),
            (ModelCapability.STRUCTURED_OUTPUT, model.supports_structured_output),
        ):
            if value is True:
                supported.add(capability)
            elif value is False:
                unsupported.add(capability)
        entries.append(
            ModelEntry(
                id=model.name,
                family=model_family_token(model.name),
                metadata=ModelMetadata(
                    supported_capabilities=frozenset(supported),
                    unsupported_capabilities=frozenset(unsupported),
                    context_window=model.max_input_tokens,
                    max_output_tokens=model.max_output_tokens,
                    cost_tier=cost_tiers.get(index),
                ),
            )
        )
    return tuple(entries)


def resolve_catalog_model(
    provider_name: str,
    *,
    intent: ModelIntent = ModelIntent.DEFAULT,
    configured_default: str | None = None,
    family: str | None = None,
) -> ModelResolution:
    """Resolve a model from the live bundled provider catalog.

    Default intent preserves the onboarding provider's general-purpose model
    policy after family constraints are applied. Other
    intents continue to rank all compatible catalog candidates by metadata.

    :param provider_name: MLflow catalog provider name.
    :param intent: Stable selection intent.
    :param configured_default: Optional provider-configured model. It is
        represented as a candidate in *family* so provider configuration keeps
        precedence even when the remote catalog has not learned the id yet.
    :param family: Optional normalized catalog family (``"claude"`` /
        ``"openai"`` / ``"other"``).
    :returns: The resolver result with source and normalized metadata.
    :raises ModelResolutionError: When no compatible catalog model exists.
    """
    from triune.onboarding.providers import default_chat_model

    if configured_default and is_retired_model_route(configured_default):
        raise ModelResolutionError("Unsupported model route. Choose a new default model.")
    models = list(catalog_model_entries(provider_name))

    if configured_default is None and intent == ModelIntent.DEFAULT:
        compatible_ids = {model.id for model in models if family is None or model.family == family}
        preferred_default = default_chat_model(
            provider_name,
            allowed_models=compatible_ids,
        )
        if preferred_default is not None and (
            family is None or model_family_token(preferred_default) == family
        ):
            configured_default = preferred_default

    if configured_default is not None and all(model.id != configured_default for model in models):
        models.insert(
            0,
            ModelEntry(
                id=configured_default,
                family=family or model_family_token(configured_default),
            ),
        )
    try:
        return resolve_model(
            ModelResolutionRequest(
                intent=intent,
                configured_default=configured_default,
                allowed_families=(frozenset({family}) if family is not None else frozenset()),
            ),
            models,
        )
    except ModelResolutionError as exc:
        family_detail = f" for family {family!r}" if family is not None else ""
        raise ModelResolutionError(
            f"no compatible model resolved from provider {provider_name!r}{family_detail}; "
            "configure an explicit model or retry when catalog discovery is available"
        ) from exc


def _catalog_cost_tiers(models: list[ModelInfo]) -> dict[int, ModelCostTier]:
    """Assign provider-relative thirds from reported token prices."""
    priced: list[tuple[int, float]] = []
    for index, model in enumerate(models):
        input_price = getattr(model, "input_price", None)
        output_price = getattr(model, "output_price", None)
        if isinstance(input_price, (int, float)) and isinstance(output_price, (int, float)):
            priced.append((index, float(input_price) + float(output_price)))
    distinct = sorted({price for _, price in priced})
    if not distinct:
        return {}
    if len(distinct) == 1:
        return {index: ModelCostTier.STANDARD for index, _ in priced}
    tiers: dict[int, ModelCostTier] = {}
    price_rank = {price: rank / (len(distinct) - 1) for rank, price in enumerate(distinct)}
    for index, price in priced:
        percentile = price_rank[price]
        if percentile <= 1 / 3:
            tiers[index] = ModelCostTier.ECONOMY
        elif percentile >= 2 / 3:
            tiers[index] = ModelCostTier.PREMIUM
        else:
            tiers[index] = ModelCostTier.STANDARD
    return tiers


def spec_harness(spec: object) -> str | None:
    """Resolve the declared harness for a (sub-)agent spec.

    Mirrors the runner's harness derivation
    (``executor.config["harness"]`` falling back to ``executor.type``)
    with defensive attribute access so structural spec stubs degrade to
    ``None`` instead of raising.

    :param spec: An :class:`AgentSpec` (or structural equivalent).
    :returns: Harness id, e.g. ``"codex-native"``, or ``None``.
    """
    executor = getattr(spec, "executor", None)
    if executor is None:
        return None
    config = getattr(executor, "config", None)
    harness = config.get("harness") if isinstance(config, dict) else None
    if isinstance(harness, str) and harness:
        return harness
    executor_type = getattr(executor, "type", None)
    return executor_type if isinstance(executor_type, str) and executor_type else None


def resolve_model_provider(spec: object, harness: str | None) -> ResolvedModelProvider:
    """Resolve the model provider a worker's launch path would use.

    Report malformed settings as a provider with kind ``"none"`` so one
    worker's configuration error does not prevent listing other workers.

    :param spec: The worker's (sub-)agent spec.
    :param harness: The worker's harness id, e.g. ``"claude-native"``.
    :returns: A :class:`ResolvedModelProvider`; ``kind="none"`` when the
        provider cannot be determined.
    """
    try:
        return _resolve_model_provider_unsafe(spec, harness)
    except Exception as exc:  # noqa: BLE001 - isolate workers without logging raw credentials
        reason = type(exc).__name__
        _logger.debug("model provider resolution failed (%s)", reason)
        return ResolvedModelProvider(
            kind=NONE_KIND, detail=f"provider resolution failed: {reason}"
        )


def _resolve_model_provider_unsafe(spec: object, harness: str | None) -> ResolvedModelProvider:
    """Resolve the provider, propagating failures to the catch-all wrapper.

    Step 1 reuses :func:`~triune.runtime.workflow._resolve_provider_for_build`
    verbatim (the precedence the spawn-env builders and native launch
    paths share). Step 2 mirrors the builders' PER-HARNESS legacy
    fallthrough (see :func:`_provider_from_legacy_auth`) — the builders
    diverge in which legacy auth fields they actually consume.

    :param spec: The worker's (sub-)agent spec.
    :param harness: The worker's harness id, e.g. ``"pi"``.
    :returns: A :class:`ResolvedModelProvider`.
    """
    # Imported lazily; workflow.py imports broadly and this module is
    # consumed from the runner's dispatch path.
    from triune.runtime.workflow import _resolve_provider_for_build

    canonical_harness = canonicalize_harness(harness) or harness
    if (
        canonical_harness in _HARNESS_OWNED_AUTH
        or canonicalize_harness(spec_harness(spec)) in _HARNESS_OWNED_AUTH
    ):
        return ResolvedModelProvider(
            kind=NONE_KIND, detail="this harness manages its own credentials"
        )
    if (canonical_harness or "") in _CURSOR_HARNESSES:
        return ResolvedModelProvider(
            kind=SUBSCRIPTION_KIND, cli="cursor-agent", detail="cursor-agent CLI login"
        )
    if (harness or "") in _DEVIN_HARNESSES:
        return ResolvedModelProvider(kind=SUBSCRIPTION_KIND, cli="devin", detail="devin CLI login")

    harness_type = _PROVIDER_RESOLUTION_HARNESS.get(canonical_harness or "")
    if harness_type is None:
        return ResolvedModelProvider(
            kind=NONE_KIND,
            detail=f"harness {harness or 'unknown'!r} has no model-provider resolution",
        )

    agent_spec = cast("AgentSpec", spec)
    is_openai_agents = harness_type == "openai-agents-sdk"
    entry = (
        _acp_provider_entry(agent_spec)
        if harness_type == "acp"
        else _resolve_provider_for_build(
            agent_spec,
            harness_type=harness_type,
            actual_harness=None if is_openai_agents else harness,
            for_launch=is_openai_agents,
        )
    )
    provider = (
        _provider_from_entry(entry, harness_type)
        if entry is not None
        else _provider_from_legacy_auth(agent_spec, harness_type)
    )
    if canonical_harness in ("claude-native", "native-claude") and (
        provider.kind == SUBSCRIPTION_KIND
        or (entry is None and provider.kind == NONE_KIND and agent_spec.executor.auth is None)
    ):
        from triune.onboarding.ambient import claude_managed_gateway_routes

        base_url = claude_managed_gateway_routes()
        if base_url:
            return ResolvedModelProvider(
                kind=CLI_CONFIG_KIND,
                cli="claude",
                base_url=base_url,
                detail="Claude Code managed settings",
            )
    return provider


def _provider_from_legacy_auth(
    spec: AgentSpec, harness_type: _ProviderHarness
) -> ResolvedModelProvider:
    """Read inline API keys only for harnesses whose launch path consumes them."""
    from triune.onboarding.configure_models import default_base_url_for_family
    from triune.runtime.workflow import _load_global_auth
    from triune.spec.types import ApiKeyAuth

    auth = spec.executor.auth
    if harness_type in ("claude-sdk", "openai-agents-sdk"):
        if auth is None:
            auth = _load_global_auth()
        if isinstance(auth, ApiKeyAuth) and auth.api_key:
            family = _KEY_AUTH_FAMILY[harness_type]
            return ResolvedModelProvider(
                kind=KEY_KIND,
                family=family,
                base_url=(
                    openai_agents_base_url(auth.base_url)
                    if harness_type == "openai-agents-sdk"
                    else auth.base_url or default_base_url_for_family(family)
                ),
                api_key=auth.api_key,
                detail="api_key auth",
            )
    if auth is not None:
        return ResolvedModelProvider(
            kind=NONE_KIND,
            detail=(
                f"the {harness_type} spawn path does not consume this auth block; "
                "configure a 'providers:' entry instead"
            ),
        )
    return ResolvedModelProvider(kind=NONE_KIND, detail="no model provider configured")


def _acp_launch_model(spec: AgentSpec) -> str | None:
    """The model an ACP worker launches with, mirroring the spawn builder.

    :param spec: The worker's (sub-)agent spec.
    :returns: The spec model, else the embedded/configured agent's model,
        else the explicitly selected provider's default.
    """
    model = getattr(spec.executor, "model", None)
    from triune.inference_config import (
        binding_for_harness,
        load_runtime_inference_config,
        resolve_bound_model,
    )

    config = load_runtime_inference_config()
    harness = str(spec.executor.config.get("harness") or "acp")
    if binding_for_harness(config, harness) is not None:
        return resolve_bound_model(config, harness, model)
    if isinstance(model, str) and model:
        return model
    # Imported lazily: the onboarding config read should stay off the
    # listing hot path (mirrors the cursor builder's own lazy read).
    from triune.onboarding.acp_auth import acp_agents, resolve_acp_agent

    cfg = getattr(spec.executor, "config", None)
    if isinstance(cfg, dict) and "acp_agent" in cfg:
        embedded = cfg.get("acp_agent")
        embedded_model = embedded.get("model") if isinstance(embedded, dict) else None
        if isinstance(embedded_model, str) and embedded_model:
            return embedded_model
    else:
        raw_harness = str(cfg.get("harness") or "") if isinstance(cfg, dict) else ""
        slug = raw_harness.split(":", 1)[1] if raw_harness.startswith("acp:") else ""
        agent = resolve_acp_agent(slug) if slug else None
        if agent is None:
            agents = acp_agents()
            agent = agents[0] if agents else None
        if agent is not None and agent.model:
            return agent.model
    entry = _acp_provider_entry(spec)
    if entry is not None:
        return _acp_provider_default(entry) or next(iter(acp_curated_models(spec)), None)
    return None


def _acp_provider_entry(spec: AgentSpec) -> ProviderEntry | None:
    """Resolve only a provider explicitly selected for this ACP agent.

    :param spec: The worker's agent spec.
    :returns: The named provider, or ``None`` when the vendor owns its config.
    :raises TriuneError: If the explicitly selected provider cannot be resolved.
    """
    from triune.errors import ErrorCode, TriuneError
    from triune.inference_config import load_runtime_inference_config, resolve_bound_provider
    from triune.runtime.workflow import _resolve_provider_for_build
    from triune.spec.types import ProviderAuth

    bound = resolve_bound_provider(
        load_runtime_inference_config(),
        str(spec.executor.config.get("harness") or "acp"),
        spec.executor.auth,
    )
    if bound is not None:
        return bound

    if not isinstance(spec.executor.auth, ProviderAuth):
        return None
    try:
        return _resolve_provider_for_build(spec, harness_type=cast(Any, "acp"))
    except TriuneError:
        raise
    except Exception as exc:
        raise TriuneError(
            f"Cannot resolve ACP provider {spec.executor.auth.name!r}. "
            "Check the provider configuration.",
            code=ErrorCode.INTERNAL_ERROR,
        ) from exc


def _acp_provider_default(entry: ProviderEntry) -> str | None:
    """Return the first configured provider default with tier aliases resolved.

    :param entry: The provider explicitly selected for an ACP agent.
    :returns: The concrete default model id, or ``None``.
    """
    for family in entry.families.values():
        if family.default_model:
            return family.resolve_model_tier(family.default_model)
    return None


def acp_curated_models(spec: object) -> tuple[str, ...]:
    """Curated model shortlist for a generic-ACP worker's picker.

    Only an explicitly selected ``executor.auth`` provider supplies models.
    Its default leads, followed by the family ``models:`` values in config
    order, deduplicated after resolving aliases. Session overrides and ACP
    agent defaults never expand or reorder the deployment's configured set.
    Credentials are not consulted: the vendor CLI authenticates itself.

    :param spec: The worker's (sub-)agent spec.
    :returns: At least two distinct configured model ids, provider default
        first; empty for unbound, unconfigured, or default-only providers.
    :raises TriuneError: If an explicitly selected provider cannot be resolved.
    """
    from triune.inference_config import binding_for_harness, load_runtime_inference_config

    agent_spec = cast("AgentSpec", spec)
    binding = binding_for_harness(
        load_runtime_inference_config(),
        str(agent_spec.executor.config.get("harness") or "acp"),
    )
    entry = _acp_provider_entry(agent_spec)
    if binding is not None and binding.model_allowlist is not None:
        return binding.model_allowlist
    if entry is None:
        return ()
    default = _acp_provider_default(entry)
    models = [default] if default else []
    models.extend(
        family.resolve_model_tier(model_id)
        for family in entry.families.values()
        for model_id in family.models.values()
        if model_id
    )
    curated = tuple(dict.fromkeys(models))
    return curated if len(curated) > 1 else ()


def validate_acp_model(spec: object, model: str | None) -> None:
    """Reject a requested model outside the ACP agent's configured shortlist.

    :param spec: The worker's (sub-)agent spec.
    :param model: Requested model id, or ``None`` to reset to the default.
    :raises TriuneError: If the provider cannot be resolved or excludes the model.
    """
    from triune.errors import ErrorCode, TriuneError
    from triune.inference_config import (
        binding_for_harness,
        load_runtime_inference_config,
        resolve_bound_model,
    )

    agent_spec = cast("AgentSpec", spec)
    config = load_runtime_inference_config()
    harness = str(agent_spec.executor.config.get("harness") or "acp")
    if binding_for_harness(config, harness) is not None:
        _acp_provider_entry(agent_spec)
        resolve_bound_model(config, harness, model)
        return

    curated = acp_curated_models(spec)
    if model is not None and curated and model not in curated:
        raise TriuneError(
            f"Model {model!r} is not in this ACP agent's configured model list. "
            "Choose a listed model or add it to the provider's models configuration.",
            code=ErrorCode.INVALID_INPUT,
        )


def _provider_from_entry(entry: ProviderEntry, harness_type: str) -> ResolvedModelProvider:
    """Map a resolved :class:`ProviderEntry` to a provider descriptor.

    :param entry: The provider entry resolved for the worker.
    :param harness_type: The workflow harness type, e.g. ``"codex"``.
    :returns: A :class:`ResolvedModelProvider`; ``kind="none"`` when an
        inline-family provider has no usable family for the harness.
    """
    from triune.errors import TriuneError

    if entry.kind == SUBSCRIPTION_KIND:
        return ResolvedModelProvider(
            kind=SUBSCRIPTION_KIND, cli=entry.cli, detail=f"provider {entry.name!r}"
        )
    if entry.kind == CLI_CONFIG_KIND:
        if harness_type == "openai-agents-sdk":
            # Only Codex can consume this config or its cached CLI catalog.
            return ResolvedModelProvider(
                kind=NONE_KIND, detail="OpenAI Agents requires an API provider"
            )
        # The provider table (base_url + credential) lives in the CLI's own
        # config file and the CLI resolves it at launch — there is nothing
        # to resolve statically here, so the entry is usable as-is. Falling
        # through to the inline-family loop would misreport it as "no
        # resolvable credentials" (cli-config entries carry no families).
        return ResolvedModelProvider(
            kind=CLI_CONFIG_KIND,
            cli=entry.cli,
            model_provider=entry.model_provider,
            detail=(
                f"provider {entry.name!r} (codex config.toml model provider "
                f"{entry.model_provider!r})"
            ),
        )
    # Inline-family kinds: single-family harnesses get exactly their family;
    # pi and generic acp take the first whose credential resolves, anthropic
    # preferred (acp vendors own their routing, so no single key family exists).
    if harness_type in ("pi", "acp"):
        preferred = None
    else:
        preferred = _KEY_AUTH_FAMILY[harness_type]
    candidates = (preferred,) if preferred is not None else _FAMILY_PREFERENCE
    for family_name in candidates:
        try:
            family = entry.family(family_name)
        except TriuneError:
            # Credential unset/unresolvable: skip (the pi optional-family rule).
            continue
        if family is None:
            continue
        return ResolvedModelProvider(
            kind=entry.kind,
            family=family_name,
            base_url=(
                openai_agents_base_url(family.base_url or "")
                if harness_type == "openai-agents-sdk"
                else family.base_url
            ),
            api_key=family.api_key,
            auth_command=family.auth_command,
            detail=f"provider {entry.name!r}",
        )
    return ResolvedModelProvider(
        kind=NONE_KIND,
        detail=(
            f"provider {entry.name!r} configures no family with resolvable "
            f"credentials for this harness"
        ),
    )


def list_models_for_worker(
    spec: object,
    harness: str | None,
    *,
    transport: httpx.BaseTransport | None = None,
) -> ModelListing:
    """Enumerate the models one worker can run, family-filtered.

    Resolves the worker's provider, fetches (or replays from the TTL
    cache) its unfiltered model listing, then applies the harness's
    family rule from :func:`~triune.models.model_override.model_family_mismatch`
    — claude harnesses keep Claude ids, codex harnesses keep GPT ids,
    pi keeps everything. Curated generic ACP workers return their configured
    shortlist without resolving credentials or querying the gateway.

    :param spec: The worker's (sub-)agent spec.
    :param harness: The worker's harness id, e.g. ``"codex-native"``.
    :param transport: Optional httpx transport override so tests mock at
        the HTTP boundary; ``None`` uses the default transport.
    :returns: The worker's :class:`ModelListing`.
    """
    canonical = canonicalize_harness(harness)
    if canonical in _HARNESS_OWNED_AUTH:
        return ModelListing(
            source="static",
            verified=False,
            models=(),
            note=f"{canonical} model discovery is unavailable before launch.",
        )
    if canonical == "acp":
        curated = acp_curated_models(spec)
        if curated:
            return ModelListing(
                source="static",
                verified=False,
                models=tuple(
                    ModelEntry(id=model_id, family=model_family_token(model_id))
                    for model_id in curated
                ),
                note="Configured ACP provider model shortlist; vendor CLI owns authentication.",
            )
    provider = resolve_model_provider(spec, harness)
    listing = _listing_for_provider(provider, transport=transport)
    if harness is None:
        return listing
    from triune.inference_config import binding_for_harness, load_runtime_inference_config

    if harness == "agents_sdk":
        harness = "openai-agents"
    binding = binding_for_harness(load_runtime_inference_config(), harness)
    if binding is not None:
        if binding.model_allowlist is None:
            return listing
        by_id = {model.id: model for model in listing.models}
        return replace(
            listing,
            models=tuple(by_id[mid] for mid in binding.model_allowlist if mid in by_id),
        )
    filtered = tuple(m for m in listing.models if model_family_mismatch(harness, m.id) is None)
    return replace(listing, models=filtered)


def catalog_for_spec(
    spec: object,
    *,
    transport: httpx.BaseTransport | None = None,
) -> dict[str, _JsonObject]:
    """Build the full ``sys_list_models`` payload for an agent spec.

    One row per declared sub-agent, keyed by sub-agent name, plus a
    ``"self"`` row for the calling agent's own (brain) harness. Failures
    are isolated per worker: one broken provider yields a ``"none"`` row
    with the failure in its note and never hides the other workers.

    :param spec: The calling agent's spec (sub-agents enumerated from
        ``spec.sub_agents``).
    :param transport: Optional httpx transport override for tests.
    :returns: Mapping of worker name → row dict with ``source`` /
        ``verified`` / ``models`` / ``note`` keys.
    """
    rows: dict[str, _JsonObject] = {}
    for sub in getattr(spec, "sub_agents", None) or []:
        name = getattr(sub, "name", None)
        if not isinstance(name, str) or not name:
            continue
        rows[name] = _worker_row(sub, transport=transport)
    rows["self"] = _worker_row(spec, transport=transport)
    return rows


def _worker_row(
    spec: object,
    *,
    transport: httpx.BaseTransport | None,
) -> _JsonObject:
    """Build one worker's catalog row, never raising.

    :param spec: The worker's (sub-)agent spec.
    :param transport: Optional httpx transport override for tests.
    :returns: Row dict with ``source`` / ``verified`` / ``models`` /
        ``note`` keys.
    """
    harness = spec_harness(spec)
    try:
        listing = list_models_for_worker(spec, harness, transport=transport)
    except Exception as exc:  # noqa: BLE001 - one broken worker must not hide sibling rows
        _logger.debug("worker model enumeration failed (%s)", type(exc).__name__)
        listing = ModelListing(
            source=NONE_KIND,
            verified=False,
            models=(),
            note=f"model enumeration failed: {_redacted_failure_reason(exc)}",
        )
    return _listing_payload(listing)


def _listing_payload(listing: ModelListing) -> _JsonObject:
    """Serialize a :class:`ModelListing` into the tool's JSON row shape.

    :param listing: The listing to serialize.
    :returns: Row dict; ``context_window`` appears only when known.
    """
    models: list[_JsonObject] = []
    for entry in listing.models:
        row: _JsonObject = {"id": entry.id, "family": entry.family}
        metadata = entry.metadata
        if metadata.context_window is not None:
            row["context_window"] = metadata.context_window
        if metadata.max_output_tokens is not None:
            row["max_output_tokens"] = metadata.max_output_tokens
        capabilities = {
            capability.value: supported
            for supported, values in (
                (True, metadata.supported_capabilities),
                (False, metadata.unsupported_capabilities),
            )
            for capability in sorted(values, key=lambda value: value.value)
        }
        if capabilities:
            row["capabilities"] = capabilities
        if metadata.cost_tier is not None:
            row["cost_tier"] = metadata.cost_tier.value
        if metadata.wire_apis:
            row["wire_apis"] = sorted(wire_api.value for wire_api in metadata.wire_apis)
        if metadata.reasoning is not None:
            row["reasoning"] = {
                "modes": sorted(mode.value for mode in metadata.reasoning.modes),
                "efforts": sorted(metadata.reasoning.efforts),
            }
        models.append(row)
    payload: _JsonObject = {
        "source": listing.source,
        "verified": listing.verified,
        "models": models,
        "note": listing.note,
    }
    return payload


def _redacted_failure_reason(exc: Exception) -> str:
    """Map an enumeration failure to a secret-free note category.

    Raw exception text can embed secrets — ``CalledProcessError`` /
    ``TimeoutExpired`` stringify the full ``auth_command`` — and the
    note flows into ``sys_list_models`` output (LLM-visible, persisted
    in the transcript). Logs use the same redaction boundary.

    :param exc: The enumeration failure.
    :returns: A redacted human-readable category, e.g.
        ``"listing endpoint returned HTTP 503"``.
    """
    if isinstance(exc, subprocess.TimeoutExpired):
        return "provider auth command timed out"
    if isinstance(exc, subprocess.SubprocessError):
        return "provider auth command failed"
    if isinstance(exc, click.ClickException):
        return "CLI model listing failed"
    if isinstance(exc, httpx.HTTPStatusError):
        return f"listing endpoint returned HTTP {exc.response.status_code}"
    if isinstance(exc, httpx.HTTPError):
        return "listing endpoint unreachable"
    if isinstance(exc, json.JSONDecodeError):
        return "listing endpoint returned malformed JSON"
    if isinstance(exc, (ValueError, httpx.InvalidURL)):
        return "invalid model listing configuration or response"
    if isinstance(exc, OSError):
        return "provider credentials or network unavailable"
    return type(exc).__name__


def listing_for_provider(provider: ResolvedModelProvider) -> ModelListing:
    """Enumerate one provider's model listing (cached, failures not cached).

    The public face of :func:`_listing_for_provider` for callers that already
    hold a :class:`ResolvedModelProvider` — e.g. a harness executor asking
    what its gateway transport serves — rather than an agent spec.

    :param provider: The resolved provider descriptor.
    :returns: The provider's :class:`ModelListing`; ``verified`` is ``False``
        with a ``note`` when the fetch failed.
    """
    return _listing_for_provider(provider, transport=None)


def _listing_for_provider(
    provider: ResolvedModelProvider,
    *,
    transport: httpx.BaseTransport | None,
) -> ModelListing:
    """Enumerate (or replay from cache) one provider's unfiltered listing.

    Live fetches are cached for :data:`_CATALOG_TTL_S` keyed by provider
    identity; failures are returned (not cached) so a transient outage
    retries on the next call.

    :param provider: The resolved provider descriptor.
    :param transport: Optional httpx transport override for tests.
    :returns: The provider's :class:`ModelListing`.
    """
    if provider.kind == NONE_KIND:
        return ModelListing(
            source=NONE_KIND,
            verified=False,
            models=(),
            note=(
                f"no usable model provider ({provider.detail}) — dispatches to "
                "this worker cannot run here"
            ),
        )
    if provider.kind == SUBSCRIPTION_KIND and provider.cli not in ("cursor-agent", "devin"):
        return _static_subscription_listing(provider)
    if provider.kind == CLI_CONFIG_KIND:
        return _static_cli_config_listing(provider)

    try:
        if provider.kind in (KEY_KIND, GATEWAY_KIND, LOCAL_KIND):
            if provider.family not in (OPENAI_FAMILY, ANTHROPIC_FAMILY):
                raise ValueError("Unsupported model listing family")
            # A command can mint tokens for different accounts between calls.
            # Fingerprint the actual token and use it for this request only.
            if provider.auth_command is not None:
                _validated_model_base_url(provider.base_url or "")
                provider = replace(
                    provider, api_key=_resolve_bearer_token(provider), auth_command=None
                )
        cache_key = _listing_cache_key(provider)
        with _listing_cache_lock:
            cached = cast(ModelListing | None, _listing_cache.get(cache_key))
        if cached is not None:
            return cached
        if provider.kind == SUBSCRIPTION_KIND:
            listing = (
                _fetch_devin_cli_listing(provider)
                if provider.cli == "devin"
                else _fetch_cursor_cli_listing(provider)
            )
        elif provider.kind == KEY_KIND and provider.family == ANTHROPIC_FAMILY:
            listing = _fetch_anthropic_listing(provider, transport=transport)
        elif provider.kind in (KEY_KIND, GATEWAY_KIND, LOCAL_KIND):
            listing = _fetch_openai_compatible_listing(provider, transport=transport)
        else:
            return ModelListing(
                source=NONE_KIND,
                verified=False,
                models=(),
                note=f"Model enumeration is unsupported for provider kind {provider.kind!r}",
            )
    except (
        click.ClickException,
        httpx.HTTPError,
        httpx.InvalidURL,
        OSError,
        ValueError,
        subprocess.SubprocessError,
    ) as exc:
        _logger.debug("model enumeration failed (%s)", _redacted_failure_reason(exc))
        if provider.kind == SUBSCRIPTION_KIND:
            # A failed cursor-agent listing probe says nothing about
            # dispatchability: the CLI brings its own stored login, so the
            # worker still runs. Degrade to the usable pre-launch shape the
            # other subscription CLI logins report, not the dead-worker
            # "none" that tells orchestrators the worker cannot run here.
            return ModelListing(
                source="static",
                verified=False,
                models=(),
                note=(
                    f"model listing failed for {provider.detail or provider.kind} "
                    f"({_redacted_failure_reason(exc)}); the CLI launches with its "
                    "own stored login, so dispatches to this worker can still run"
                ),
            )
        return ModelListing(
            source=NONE_KIND,
            verified=False,
            models=(),
            note=(
                f"model enumeration failed for {provider.detail or provider.kind}: "
                f"{_redacted_failure_reason(exc)}"
            ),
        )
    with _listing_cache_lock:
        _listing_cache[cache_key] = listing
    return listing


def _fetch_cursor_cli_listing(provider: ResolvedModelProvider) -> ModelListing:
    """Build a live listing from the installed Cursor CLI."""
    from triune.harnesses.cursor_native.main import list_cursor_cli_model_options

    options = list_cursor_cli_model_options()
    return ModelListing(
        source="cli",
        verified=True,
        models=tuple(
            ModelEntry(id=str(option["id"]), family=model_family_token(str(option["id"])))
            for option in options
        ),
        note=f"live models advertised by the {provider.cli or 'cursor-agent'} CLI",
    )


def _fetch_devin_cli_listing(provider: ResolvedModelProvider) -> ModelListing:
    """Build a live listing from the installed Devin CLI.

    Lists Devin model *families* (``claude-opus-5``, ``swe-2``, …) rather than
    the ~400 raw variants: a variant id encodes the reasoning effort as a
    suffix, and Triune carries effort as its own axis which
    ``resolve_devin_launch_model`` recombines at launch.
    """
    from triune.harnesses.devin_native.main import list_devin_cli_model_options

    options = list_devin_cli_model_options()
    return ModelListing(
        source="cli",
        verified=True,
        models=tuple(
            ModelEntry(id=str(option["id"]), family=model_family_token(str(option["id"])))
            for option in options
        ),
        note=f"live models advertised by the {provider.cli or 'devin'} CLI",
    )


def _static_subscription_listing(provider: ResolvedModelProvider) -> ModelListing:
    """Build the (empty) pre-launch listing for a subscription CLI login.

    Subscription logins expose no model-listing API, and the curated
    stand-ins this used to serve are gone — the live harness probes are the
    source of truth, so a path that cannot probe reports nothing rather
    than a plausible-but-stale list.

    :param provider: A ``kind="subscription"`` provider descriptor.
    :returns: A ``source="static"`` listing with no models.
    """
    return ModelListing(
        source="static",
        verified=False,
        models=(),
        note=(
            f"the {provider.cli or 'unknown'} CLI login exposes no model-listing "
            "API before launch; the live listing comes from probing the harness"
        ),
    )


def _static_cli_config_listing(provider: ResolvedModelProvider) -> ModelListing:
    """Read a CLI-owned catalog, or report that it has not been probed yet.

    Claude managed gateways and Codex config.toml providers share their
    native launch catalogs. Credentials remain the CLI's responsibility.

    :param provider: A ``kind="cli-config"`` provider descriptor.
    :returns: A probe-backed listing when cached, else an empty static listing.
    """
    from triune.models import model_catalog_store

    probe: tuple[str, str, str] | None = None
    if provider.cli == "claude":
        from triune.harnesses.claude_native.main import claude_catalog_fingerprint

        probe = ("claude-native", claude_catalog_fingerprint(None), "Claude Code")
    elif provider.cli == "codex" and provider.model_provider:
        from triune.harnesses.codex_native.app_server import (
            NativeCodexLaunch,
            codex_catalog_fingerprint,
        )

        # Pin the worker's selected provider rather than resolving the ambient default.
        launch = NativeCodexLaunch(
            config_overrides=[f"model_provider={json.dumps(provider.model_provider)}"],
            model=None,
        )
        probe = ("codex-native", codex_catalog_fingerprint(launch), "Codex")
    if probe is not None:
        harness, fingerprint, label = probe
        rows = model_catalog_store.read_catalog(harness, fingerprint)
        if rows is not None:
            stale = model_catalog_store.catalog_is_stale(harness, fingerprint)
            model_ids = dict.fromkeys(str(row.get("model") or row["id"]) for row in rows)
            return ModelListing(
                source="cli",
                verified=not stale,
                models=tuple(
                    ModelEntry(id=model_id, family=model_family_token(model_id))
                    for model_id in model_ids
                ),
                note=(
                    f"cached {label} model probe; catalog needs refreshing"
                    if stale
                    else f"models advertised by the {label} model probe"
                ),
            )
    return ModelListing(
        source="static",
        verified=False,
        models=(),
        note=(
            f"{provider.detail} enumerates its models only from the CLI's own "
            "config at launch; the live listing comes from probing the harness"
        ),
    )


def _models_url(base_url: str) -> str:
    """Derive the model-listing URL from a provider base URL.

    :param base_url: Endpoint base URL, e.g.
        ``"https://openrouter.ai/api/v1"`` or
        ``"https://api.anthropic.com"``.
    :returns: The listing URL — ``<base>/models`` when the base already
        ends in a version segment (``/v1``, ``/v4``, …), else
        ``<base>/v1/models``.
    """
    trimmed = base_url.rstrip("/")
    # A base that already names its API version lists at <base>/models;
    # appending /v1 again builds a path no server serves.
    if re.search(r"/v[0-9]+\Z", urlsplit(trimmed).path):
        return f"{trimmed}/models"
    return f"{trimmed}/v1/models"


def _resolve_bearer_token(provider: ResolvedModelProvider) -> str:
    """Resolve the provider's credential to a bearer-token string.

    :param provider: An inline-family provider descriptor.
    :returns: The token, e.g. ``"sk-or-..."``.
    :raises ValueError: When the provider carries no credential or its
        ``auth_command`` prints nothing.
    :raises subprocess.SubprocessError: When the ``auth_command`` fails.
    """
    if provider.api_key is not None:
        if provider.auth_command is not None or not provider.api_key.strip():
            raise ValueError("Expected one nonempty provider credential")
        return provider.api_key
    if provider.auth_command and provider.auth_command.strip():
        # Same trust model as the harness executors, which run the
        # user-configured auth_command to mint gateway tokens.
        result = subprocess.run(
            default_shell_argv(provider.auth_command),
            capture_output=True,
            text=True,
            timeout=_AUTH_COMMAND_TIMEOUT_S,
            check=True,
        )
        token = result.stdout.strip()
        if not token:
            raise ValueError("provider auth_command printed no token")
        return token
    raise ValueError("provider has no credential to list models with")


def _fetch_openai_compatible_listing(
    provider: ResolvedModelProvider,
    *,
    transport: httpx.BaseTransport | None,
) -> ModelListing:
    """List models from an OpenAI-compatible ``/v1/models`` endpoint.

    :param provider: An inline-family provider descriptor (an OpenAI key
        or an OpenRouter/LiteLLM-style gateway/local endpoint).
    :param transport: Optional httpx transport override for tests.
    :returns: A ``source="openai-compatible"`` listing; entries carry
        ``context_window`` when the endpoint reports ``context_length``.
    :raises ValueError: When the provider has no base URL or credential.
    :raises httpx.HTTPError: On transport/HTTP failures.
    """
    base_url = _validated_model_base_url(provider.base_url or "")
    token = _resolve_bearer_token(provider)
    with httpx.Client(
        transport=transport, timeout=_HTTP_TIMEOUT_S, trust_env=not is_loopback_url(base_url)
    ) as client:
        resp = client.get(
            _models_url(base_url),
            headers={"Authorization": f"Bearer {token}"},
        )
        resp.raise_for_status()
        payload = resp.json()
    models: list[ModelEntry] = []
    data = payload.get("data") if isinstance(payload, dict) else None
    for item in data if isinstance(data, list) else []:
        if not isinstance(item, dict):
            continue
        model_id = item.get("id")
        if not isinstance(model_id, str) or not model_id:
            continue
        context_length = item.get("context_length")
        models.append(
            ModelEntry(
                id=model_id,
                family=model_family_token(model_id),
                metadata=ModelMetadata(
                    context_window=context_length if isinstance(context_length, int) else None
                ),
            )
        )
    return ModelListing(
        source="openai-compatible",
        verified=True,
        models=tuple(models),
        note=f"models reported by {_model_configuration_host(base_url)}",
    )


def _fetch_anthropic_listing(
    provider: ResolvedModelProvider,
    *,
    transport: httpx.BaseTransport | None,
) -> ModelListing:
    """List models from the Anthropic models API (real keys only).

    :param provider: A ``kind="key"`` anthropic-family descriptor.
    :param transport: Optional httpx transport override for tests.
    :returns: A ``source="anthropic-api"`` listing.
    :raises ValueError: When the provider has no base URL or credential.
    :raises httpx.HTTPError: On transport/HTTP failures (subscription
        OAuth tokens are rejected here — only real API keys work).
    """
    base_url = _validated_model_base_url(provider.base_url or "")
    token = _resolve_bearer_token(provider)
    with httpx.Client(
        transport=transport, timeout=_HTTP_TIMEOUT_S, trust_env=not is_loopback_url(base_url)
    ) as client:
        resp = client.get(
            _models_url(base_url),
            headers={"x-api-key": token, "anthropic-version": _ANTHROPIC_API_VERSION},
        )
        resp.raise_for_status()
        payload = resp.json()
    models: list[ModelEntry] = []
    data = payload.get("data") if isinstance(payload, dict) else None
    for item in data if isinstance(data, list) else []:
        if not isinstance(item, dict):
            continue
        model_id = item.get("id")
        if not isinstance(model_id, str) or not model_id:
            continue
        models.append(
            ModelEntry(
                id=model_id,
                family=model_family_token(model_id),
                metadata=parse_anthropic_model_metadata(item),
            )
        )
    return ModelListing(
        source="anthropic-api",
        verified=True,
        models=tuple(models),
        note=f"models reported by {_model_configuration_host(base_url)}",
    )
