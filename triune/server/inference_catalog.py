# Modified for Triune.
"""Owner-scoped model discovery for immutable managed-sandbox inference profiles."""

from __future__ import annotations

import asyncio
import copy
from typing import Any
from urllib.parse import urlsplit

import httpx

from triune.errors import ErrorCode, TriuneError
from triune.harness_aliases import canonicalize_harness
from triune.inference_config import (
    HarnessInferenceBinding,
    binding_for_harness,
    inference_revision,
    normalize_inference_harness,
    parse_inference_config,
    resolve_bound_provider,
    validate_inference_credentials,
)
from triune.llms.routing import is_retired_model_route, validate_model_route
from triune.models import model_catalog
from triune.models.model_catalog import ModelEntry, ResolvedModelProvider
from triune.models.model_metadata import ModelCapability, ModelWireAPI
from triune.onboarding.provider_config import ProviderEntry, load_providers, resolve_secret
from triune.server.auth import RESERVED_USER_LOCAL


def _invalid(message: str) -> TriuneError:
    return TriuneError(message, code=ErrorCode.INVALID_INPUT)


def _endpoint(value: object) -> str:
    if not isinstance(value, str):
        raise _invalid("Inference endpoints must be literal HTTP or HTTPS URLs.")
    parsed = urlsplit(value)
    if (
        parsed.scheme not in {"http", "https"}
        or not parsed.hostname
        or parsed.username is not None
        or parsed.password is not None
        or parsed.query
        or parsed.fragment
        or "$" in value
    ):
        raise _invalid("Inference endpoints must be literal URLs without credentials or queries.")
    return value.rstrip("/")


def _family(provider: ProviderEntry, harness: str, model: str | None = None) -> str:
    canonical = canonicalize_harness(normalize_inference_harness(harness))
    if canonical in {"claude-native", "claude-sdk"}:
        family = "anthropic"
    elif canonical in {
        "codex",
        "codex-native",
        "openai-agents",
        "qwen",
        "jcode",
        "opencode-native",
    }:
        family = "openai"
    elif canonical in {"pi", "pi-native", "acp"}:
        preferred = (
            ("openai", "anthropic")
            if canonical in {"pi", "pi-native"} and model and "claude" not in model.lower()
            else ("anthropic", "openai")
        )
        family = next((name for name in preferred if name in provider.families), "")
    else:
        raise _invalid(f"Harness {harness!r} does not support managed inference profiles.")
    if family not in provider.families:
        raise _invalid(f"Provider {provider.name!r} has no {family} endpoint for {harness!r}.")
    return family


def _wire(provider: ProviderEntry, harness: str, model: str | None = None) -> ModelWireAPI:
    family = _family(provider, harness, model)
    if family == "anthropic":
        return ModelWireAPI.ANTHROPIC_MESSAGES
    protocol = provider.families[family].wire_api
    canonical = canonicalize_harness(normalize_inference_harness(harness))
    if canonical in {"codex", "codex-native"} and protocol == "chat":
        raise _invalid("Codex requires a Responses endpoint; configure wire_api: responses.")
    if canonical in {"opencode-native", "jcode", "qwen"}:
        if protocol == "responses":
            raise _invalid(
                f"{harness} requires a Chat Completions gateway with wire_api: chat. "
                "Configure a separate named gateway provider for this harness."
            )
        return ModelWireAPI.OPENAI_CHAT
    return ModelWireAPI.OPENAI_CHAT if protocol == "chat" else ModelWireAPI.OPENAI_RESPONSES


def _configured_wires(provider: ProviderEntry) -> set[ModelWireAPI]:
    wires = set()
    if "anthropic" in provider.families:
        wires.add(ModelWireAPI.ANTHROPIC_MESSAGES)
    if "openai" in provider.families:
        wires.add(
            ModelWireAPI.OPENAI_CHAT
            if provider.families["openai"].wire_api == "chat"
            else ModelWireAPI.OPENAI_RESPONSES
        )
    return wires


def _alias(model: str, tiers: dict[str, str]) -> str:
    seen: set[str] = set()
    while model in tiers and tiers[model] != model:
        if model in seen:
            raise _invalid("The configured provider's model aliases contain a cycle.")
        seen.add(model)
        model = tiers[model]
    return model


def _binding_key(config: dict[str, Any], harness: str) -> str:
    canonical = normalize_inference_harness(harness)
    for key in config["inference"]["harnesses"]:
        if normalize_inference_harness(key) == canonical:
            return key
    return "acp"


def _resolve_alias(provider: ProviderEntry, harness: str, model: str) -> str:
    """Resolve across supported families, rejecting conflicting tier definitions."""
    validate_model_route(model)
    canonical = canonicalize_harness(normalize_inference_harness(harness))
    families = (
        [name for name in ("anthropic", "openai") if name in provider.families]
        if canonical in {"pi", "pi-native", "acp"}
        else [_family(provider, harness)]
    )
    resolved = {
        _alias(model, provider.families[name].models)
        for name in families
        if model in provider.families[name].models
    }
    if len(resolved) > 1:
        raise _invalid(
            f"Model alias {model!r} is ambiguous across provider families. Use an exact model ID."
        )
    return next(iter(resolved), model)


def ambient_gateway_providers(
    host_config: dict[str, Any] | None, model_discovery: dict[str, Any] | None
) -> dict[str, ProviderEntry]:
    """Gateways an unbound target can list through ``sandbox.model_discovery``."""
    raw = host_config or {}
    discovery = model_discovery or {}
    if not discovery:
        return {}
    try:
        if parse_inference_config(raw):
            return {}
        providers = load_providers(raw)
    except (TriuneError, ValueError):
        # Startup rejects malformed YAML host_config; a programmatic target gets no preview.
        return {}
    return {
        name: entry
        for name, entry in providers.items()
        if isinstance(discovery.get(name), dict) and entry.kind in {"gateway", "key", "local"}
    }


class SandboxInferenceService:
    """Load a static target once, then discover through its saved configuration."""

    def __init__(self, app_state: Any, *, transport: httpx.BaseTransport | None = None) -> None:
        self._state = app_state
        self._transport = transport

    async def prepare(
        self,
        provider: str | None,
        harness: str,
        user_id: str | None,
        agent_auth: object = None,
    ) -> dict[str, Any] | None:
        """Capture nonsecret launch inputs and verify the selected provider's catalog."""
        deployment = getattr(self._state, "sandbox_config", None)
        if deployment is None:
            return None
        target = deployment.for_provider(provider)
        if target is None:
            offered = ", ".join(deployment.launchable_providers()) or "none"
            raise _invalid(
                f"sandbox provider '{provider}' is not configured "
                f"on this server — available: {offered}"
            )
        raw: dict[str, Any] = copy.deepcopy(target.host_config or {})
        if not parse_inference_config(raw):
            return None
        harness = normalize_inference_harness(harness)
        discovery = copy.deepcopy(getattr(target, "model_discovery", None) or {})
        try:
            validate_inference_credentials(raw, discovery)
        except ValueError:
            raise _invalid(
                "Inference credentials must use supported api_key_ref references or "
                "auth_command; inline keys are not allowed."
            ) from None
        for discovery_entry in discovery.values():
            if not isinstance(discovery_entry, dict):
                raise _invalid("Model discovery entries must be mappings.")
            _endpoint(discovery_entry.get("base_url"))
        bound = resolve_bound_provider(raw, harness, agent_auth, allow_empty=True)
        owner = user_id or RESERVED_USER_LOCAL
        runtime: dict[str, Any] = {
            "providers": copy.deepcopy(raw.get("providers", {})),
            "inference": copy.deepcopy(raw.get("inference", {})),
        }
        providers = load_providers(runtime)
        if bound is not None and providers[bound.name].kind not in {"gateway", "key", "local"}:
            raise _invalid("Managed inference requires a gateway, key, or local provider.")
        for name in providers:
            for family_name in ("anthropic", "openai", "gemini"):
                original_family = raw["providers"][name].get(family_name, {})
                if original_family.get("api_key") is not None:
                    raise _invalid("Keep inference credentials in api_key_ref or auth_command.")
                if original_family.get("base_url") is not None:
                    _endpoint(original_family["base_url"])
            for family in providers[name].families.values():
                _endpoint(family.base_url)
        for saved_harness, saved in runtime["inference"]["harnesses"].items():
            entry = providers[saved["provider"]]
            if not entry.families:
                continue
            if saved.get("model_allowlist") is not None:
                saved["model_allowlist"] = list(
                    dict.fromkeys(
                        _resolve_alias(entry, saved_harness, model)
                        for model in saved["model_allowlist"]
                    )
                )
            if saved.get("default_model"):
                saved["default_model"] = _resolve_alias(
                    entry, saved_harness, saved["default_model"]
                )
        target_id = f"sandbox:{target.provider or 'default'}"
        snapshot: dict[str, Any] = {
            "version": 1,
            "target_id": target_id,
            "configuration_revision": inference_revision(
                raw,
                {
                    "model_discovery": discovery,
                    "target_id": target_id,
                    "harness": harness,
                },
            ),
            "harness": harness,
            "owner_id": owner,
            "runtime_config": runtime,
            "model_discovery": discovery,
        }
        preview = await self.catalog(snapshot)
        snapshot["catalog"] = preview
        if preview["status"] == "ready":
            saved_binding = runtime["inference"]["harnesses"][_binding_key(runtime, harness)]
            saved_binding["default_model"] = preview["default_model"]
        return copy.deepcopy(snapshot)

    async def ambient_catalog(
        self, provider: str | None, harness: str, user_id: str | None
    ) -> dict[str, Any] | None:
        """Advisory preview of an unbound target's gateway via server-side discovery.

        No snapshot, revision, or default marker; ``None`` when this harness has
        no discoverable gateway on the target.
        """
        deployment = getattr(self._state, "sandbox_config", None)
        target = deployment.for_provider(provider) if deployment is not None else None
        if target is None:
            return None
        raw: dict[str, Any] = copy.deepcopy(target.host_config or {})
        discovery = copy.deepcopy(getattr(target, "model_discovery", None) or {})
        harness = normalize_inference_harness(harness)
        compatible: list[tuple[ProviderEntry, str]] = []
        for entry in ambient_gateway_providers(raw, discovery).values():
            try:
                _wire(entry, harness)
            except TriuneError:
                continue
            compatible.append((entry, _family(entry, harness)))
        if not compatible:
            return None
        chosen = next(
            (entry for entry, family in compatible if family in entry.default_families),
            compatible[0][0],
        )
        runtime = {
            "providers": raw.get("providers", {}),
            "inference": {"harnesses": {harness: {"provider": chosen.name}}},
        }
        target_id = f"sandbox:{target.provider or 'default'}"
        result = await self.catalog(
            {
                "configuration_revision": inference_revision(
                    runtime,
                    {"model_discovery": discovery, "target_id": target_id, "harness": harness},
                ),
                "harness": harness,
                "owner_id": user_id or RESERVED_USER_LOCAL,
                "runtime_config": runtime,
                "model_discovery": discovery,
            }
        )
        for row in result["models"]:
            row["isDefault"] = False
        if result["status"] == "empty":
            result["error"] = "The gateway lists no usable models for this harness."
        result.update(configured=False, configuration_revision=None, default_model=None)
        return result

    def _gateway_models(
        self, snapshot: dict[str, Any], provider: ProviderEntry
    ) -> tuple[ModelEntry, ...]:
        discovery = snapshot.get("model_discovery", {}).get(provider.name)
        if not isinstance(discovery, dict):
            raise _invalid(
                f"Configure sandbox.model_discovery.{provider.name} "
                "for server-side model discovery."
            )
        base_url = _endpoint(discovery.get("base_url"))
        secret_ref = discovery.get("api_key_ref")
        family = discovery.get("family", "openai")
        descriptor = ResolvedModelProvider(
            kind="key" if family == "anthropic" else "gateway",
            family=family,
            base_url=base_url,
            api_key=resolve_secret(secret_ref) if secret_ref else None,
            auth_command=discovery.get("auth_command"),
            detail=f"sandbox:{snapshot['configuration_revision']}:{snapshot['owner_id']}:{provider.name}",
        )
        listing = model_catalog._listing_for_provider(descriptor, transport=self._transport)
        if not listing.verified:
            raise _invalid(
                "Model discovery is unavailable. Check the gateway and discovery credential."
            )
        return listing.models

    def _static_catalog(
        self,
        result: dict[str, Any],
        binding: HarnessInferenceBinding,
        provider: ProviderEntry,
    ) -> dict[str, Any]:
        """Serve the operator's curated list when no server discovery is configured.

        Trusts ``model_allowlist`` instead of listing the gateway: no server-side
        credential is resolved and no public catalog is consulted. Availability
        errors surface when the harness uses the selected model.
        """
        if binding.model_allowlist is None:
            result["error"] = (
                "Configure sandbox.model_discovery for this provider "
                "or a model_allowlist for this harness."
            )
            return result
        ids = list(binding.model_allowlist)
        if not ids:
            result.update(status="empty", error="No models are permitted for this harness.")
            return result
        default = binding.default_model or ids[0]
        if default not in ids:
            raise _invalid("The configured default model is not in the harness model list.")
        source = {"kind": provider.kind, "label": result["provider_label"], "name": provider.name}
        result.update(
            status="ready",
            default_model=default,
            models=[
                {
                    "id": model,
                    "model": model,
                    "displayName": model,
                    "isDefault": model == default,
                    "source": source,
                }
                for model in ids
            ],
        )
        return result

    async def catalog(self, snapshot: dict[str, Any]) -> dict[str, Any]:
        """Recheck saved owner/endpoint/model policy without reading the latest target."""
        result: dict[str, Any] = {
            "models": [],
            "configured": True,
            "configuration_revision": snapshot["configuration_revision"],
            "provider_label": None,
            "default_model": None,
            "status": "unavailable",
        }
        try:
            config = snapshot["runtime_config"]
            harness = snapshot["harness"]
            binding = binding_for_harness(config, harness)
            if binding is None:
                result.update(configured=False, status="unconfigured")
                return result
            provider = load_providers(config)[binding.provider]
            if snapshot.get("connections", {}).get(provider.name):
                raise _invalid(
                    "This saved connection is no longer supported. Configure a new provider."
                )
            result["provider_label"] = (
                config["providers"][provider.name].get("display_name")
                or provider.display_name
                or provider.name
            )
            for model in binding.model_allowlist or ():
                validate_model_route(model)
            if binding.default_model:
                validate_model_route(binding.default_model)
            result["default_model"] = binding.default_model
            _wire(provider, harness)
            if not isinstance(snapshot.get("model_discovery", {}).get(provider.name), dict):
                return self._static_catalog(result, binding, provider)
            entries = await asyncio.to_thread(self._gateway_models, snapshot, provider)
            available = {
                entry.id: entry
                for entry in entries
                if (
                    not entry.metadata.wire_apis
                    or (
                        bool(_configured_wires(provider) & entry.metadata.wire_apis)
                        if canonicalize_harness(normalize_inference_harness(harness)) == "acp"
                        else _wire(provider, harness, entry.id) in entry.metadata.wire_apis
                    )
                )
                and not is_retired_model_route(entry.id)
                and entry.metadata.supports(ModelCapability.TOOL_USE) is not False
            }
            ids = (
                list(available)
                if binding.model_allowlist is None
                else [model for model in binding.model_allowlist if model in available]
            )
            if not ids:
                result.update(
                    status="empty",
                    error="No usable models match this harness's configured model list.",
                )
                return result
            default = binding.default_model
            if default is not None and default not in ids:
                raise _invalid("The configured default model is unavailable for this harness.")
            if default is None:
                family = provider.families[_family(provider, harness)]
                candidate = (
                    _alias(family.default_model, family.models) if family.default_model else None
                )
                default = candidate if candidate in ids else ids[0]
            source = {
                "kind": provider.kind,
                "label": result["provider_label"],
                "name": provider.name,
            }
            rows = []
            effort_order = {
                name: i
                for i, name in enumerate(
                    ("none", "minimal", "low", "medium", "high", "xhigh", "max")
                )
            }
            for model in ids:
                row: dict[str, Any] = {
                    "id": model,
                    "model": model,
                    "displayName": model,
                    "isDefault": model == default,
                    "source": source,
                }
                reasoning = available[model].metadata.reasoning
                if reasoning and reasoning.efforts:
                    row["supportedReasoningEfforts"] = [
                        {"reasoningEffort": effort}
                        for effort in sorted(
                            reasoning.efforts, key=lambda e: (effort_order.get(e, 99), e)
                        )
                    ]
                rows.append(row)
            result.update(status="ready", models=rows, default_model=default)
        except TriuneError as exc:
            result["error"] = exc.message
        except Exception:  # noqa: BLE001 - discovery failures expose no credential or upstream body
            result["error"] = (
                "Model discovery is unavailable. Check the provider connection and catalog access."
            )
        return result
