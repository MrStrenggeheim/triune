# Modified for Triune.
"""Resolve a native Pi provider and write a private per-session configuration."""

from __future__ import annotations

import json
import logging
import os
import subprocess
from collections.abc import Callable
from contextlib import suppress
from copy import deepcopy
from dataclasses import dataclass, field, replace
from pathlib import Path
from typing import TYPE_CHECKING, NamedTuple, NotRequired, TypeAlias, TypedDict, TypeGuard

import httpx

from triune._platform import default_shell_argv
from triune.harnesses.pi_native.auth_command import (
    AUTH_DIR_ENV,
    AUTH_DIR_NAME,
    wrap_auth_command,
)
from triune.harnesses.pi_native.bridge import _atomic_text
from triune.harnesses.pi_native.model_scope import ScopableModel, scope_models
from triune.inner._proc import kill_tree, spawn_kwargs
from triune.llms.routing import is_retired_model_route, validate_model_route
from triune.models import model_catalog
from triune.models.pi_model_compatibility import (
    PiModelEntry,
    pi_generic_model_json_entry,
    pi_model_with_thinking_defaults,
)
from triune.onboarding.provider_config import (
    ANTHROPIC_FAMILY,
    CHAT_WIRE_API,
    GATEWAY_KIND,
    KEY_KIND,
    LOCAL_KIND,
    OPENAI_FAMILY,
    PI_SURFACE,
    SUBSCRIPTION_KIND,
    FamilyConfig,
    ProviderEntry,
    default_provider_for_harness,
    load_config,
    load_providers,
)
from triune.util.reasoning_effort import (
    EFFORT_CLEAR_VALUES,
    to_pi_thinking_level,
    validate_effort_id,
)

if TYPE_CHECKING:
    from triune.spec.types import ExecutorAuth

_LOGGER = logging.getLogger(__name__)
PI_CODING_AGENT_DIR_ENV_VAR = "PI_CODING_AGENT_DIR"

_PI_PROVIDER_ID = "triune"
_PI_OPENAI_PROVIDER_ID = "triune-openai"
_PI_COMPLETIONS_PROVIDER_ID = "triune-completions"
_WIRE_PROVIDER_IDS = {
    "anthropic-messages": _PI_PROVIDER_ID,
    "openai-responses": _PI_OPENAI_PROVIDER_ID,
    "openai-completions": _PI_COMPLETIONS_PROVIDER_ID,
}
_PI_MANAGED_PROVIDER_IDS = frozenset(_WIRE_PROVIDER_IDS.values())
_PiModelEntry: TypeAlias = PiModelEntry


def _split_pi_native_model_selection(selection: str | None) -> tuple[str, str] | None:
    """Split a Triune-managed ``provider/model`` picker value."""
    if not selection:
        return None
    provider_id, separator, model_id = selection.partition("/")
    if separator and provider_id in _PI_MANAGED_PROVIDER_IDS and model_id:
        return provider_id, model_id
    return None


class _PiProviderCompat(TypedDict, total=False):
    forceAdaptiveThinking: bool


class _PiProviderPayload(TypedDict):
    baseUrl: str
    apiKey: str
    api: str
    models: list[_PiModelEntry]
    authHeader: NotRequired[bool]
    compat: NotRequired[_PiProviderCompat]


class _PiModelsConfig(TypedDict):
    providers: dict[str, _PiProviderPayload]


def _is_str_object_dict(value: object) -> TypeGuard[dict[str, object]]:
    return isinstance(value, dict) and all(isinstance(key, str) for key in value)


@dataclass(frozen=True)
class PiProviderConfig:
    """One native Pi route and its configured models.

    Only the selected family's credential is resolved.
    Picker references to other families carry no credential or endpoint.
    """

    provider_id: str
    base_url: str
    api: str
    model: str
    api_key: str = field(repr=False)
    auth_header: bool
    credential_warning: str | None = None
    model_notice: str | None = None
    extra_models: list[_PiModelEntry] = field(default_factory=list, hash=False)
    listing_provider: model_catalog.ResolvedModelProvider | None = field(
        default=None, hash=False, compare=False, repr=False
    )
    curated_models: bool = False
    model_allowlist: tuple[str, ...] | None = None
    inference_bound: bool = False
    picker_models: tuple[ScopableModel, ...] = ()

    def unroutable_model_warning(self) -> str | None:
        """Explain a model that falls outside the session's configured policy."""
        if self.model_allowlist is not None and self.model not in self.model_allowlist:
            return f"Pi model {self.model!r} is not in the configured model list."
        return None

    def to_models_config(self) -> _PiModelsConfig:
        """Render the selected family's models and authentication for Pi."""
        warning = self.unroutable_model_warning()
        if warning:
            raise ValueError(warning)
        models = list(self.extra_models)
        if not any(row["id"] == self.model for row in models):
            models.append(pi_generic_model_json_entry(self.model))
        for row in models:
            validate_model_route(row["id"])
            if self.model_allowlist is not None and row["id"] not in self.model_allowlist:
                raise ValueError("Pi model is outside the configured model list.")
        provider: _PiProviderPayload = {
            "baseUrl": self.base_url,
            "api": self.api,
            "apiKey": self.api_key,
            "models": models,
        }
        if self.auth_header:
            provider["authHeader"] = True
        if self.api == "anthropic-messages":
            provider["compat"] = {"forceAdaptiveThinking": True}
            provider["models"] = [pi_model_with_thinking_defaults(entry) for entry in models]
        return {"providers": {self.provider_id: provider}}


def global_pi_agent_dir() -> Path:
    """Return Pi's own agent config root (``~/.pi/agent`` by default).

    Honours Pi's ``PI_CODING_AGENT_DIR`` override so the pre-launch catalog
    reads the same login the launched Pi would.
    """
    override = os.environ.get(PI_CODING_AGENT_DIR_ENV_VAR, "").strip()
    if override:
        return Path(override)
    return Path.home() / ".pi" / "agent"


def _read_json_object(path: Path) -> dict[str, object]:
    """Load a JSON object from *path*, returning ``{}`` when absent/invalid."""
    try:
        raw = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}
    return raw if _is_str_object_dict(raw) else {}


def _pi_enabled_model_patterns(root: Path) -> list[str]:
    """Read Pi's own model curation (``settings.json`` ``enabledModels``).

    :param root: Pi agent dir whose settings to read.
    :returns: The non-empty string patterns, ``[]`` when unset or malformed.
    """
    raw = _read_json_object(root / "settings.json").get("enabledModels")
    if not isinstance(raw, list):
        return []
    return [pattern for pattern in raw if isinstance(pattern, str) and pattern.strip()]


def _pi_own_login_models(root: Path) -> list[ScopableModel]:
    """Read Pi's available model inventory before applying picker curation."""
    logged_in = set(_read_json_object(root / "auth.json"))
    catalogs: list[tuple[str, object]] = [
        (provider_id, payload)
        for provider_id, payload in _read_json_object(root / "models-store.json").items()
        if provider_id in logged_in
    ]
    declared = _read_json_object(root / "models.json").get("providers")
    for provider_id, payload in declared.items() if _is_str_object_dict(declared) else ():
        api_key = payload.get("apiKey") if _is_str_object_dict(payload) else None
        if provider_id in logged_in or (isinstance(api_key, str) and api_key):
            # Declared models follow the cache so their names win on duplicate references.
            catalogs.append((provider_id, payload))
    catalog: dict[str, ScopableModel] = {}
    for provider_id, payload in catalogs:
        if not _is_str_object_dict(payload):
            continue
        if provider_id in _PI_MANAGED_PROVIDER_IDS:
            # pi_own_login_model_arg() strips these ids as a stale managed pick,
            # so the launch could not address such a row.
            continue
        models = payload.get("models")
        for model in models if isinstance(models, list) else []:
            if not _is_str_object_dict(model):
                continue
            model_id = model.get("id")
            if (
                not isinstance(model_id, str)
                or not model_id
                or is_retired_model_route(model_id)
                or is_retired_model_route(f"{provider_id}/{model_id}")
            ):
                continue
            name = model.get("name")
            entry = ScopableModel(
                provider=provider_id,
                model_id=model_id,
                name=name if isinstance(name, str) and name else None,
            )
            catalog[entry.reference] = entry
    return list(catalog.values())


def pi_own_login_model_options(agent_dir: Path | None = None) -> list[dict[str, object]]:
    """List logged-in and keyed custom models with Pi's enabledModels curation.

    Use the full inventory when curation is empty or unavailable.

    :param agent_dir: Pi agent dir override (tests); defaults to the host's
        own Pi agent dir.
    :returns: Picker options shaped like :func:`pi_native_model_options`,
        qualified as ``provider/model`` — the reference form Pi's ``--model``
        resolves natively against its own providers.
    """
    root = agent_dir if agent_dir is not None else global_pi_agent_dir()
    entries = _pi_own_login_models(root)
    patterns = _pi_enabled_model_patterns(root)
    if patterns:
        scoped = scope_models(patterns, entries)
        if scoped:
            entries = scoped
    return [
        {
            "id": entry.reference,
            "model": entry.reference,
            "displayName": entry.name or entry.model_id,
        }
        for entry in sorted(entries, key=lambda entry: entry.reference)
    ]


def pi_own_login_model_arg(selection: str) -> str | None:
    """Return the ``--model`` value for a Pi running on its own login.

    A managed ``provider/model`` picker value names a provider that does not
    exist without triune-managed config, so only the model id survives; any
    other reference (``anthropic/claude-...`` or a bare id) passes through
    unchanged for Pi's own resolver.

    A managed selection whose model id itself contains a ``/`` (e.g.
    ``triune/moonshotai/kimi-k2.5``) is refused with ``None``: stripping the
    managed prefix would leave a bare slash-bearing id whose leading segment
    Pi's ``--model`` parser reads as a *provider*, silently mis-routing the
    launch to an unrelated built-in provider. Such a pick is unresolvable
    without the managed provider, so the launch falls back to Pi's own
    default model instead.
    """
    validate_model_route(selection)
    split = _split_pi_native_model_selection(selection)
    if split is None:
        return selection
    validate_model_route(split[1])
    return None if "/" in split[1] else split[1]


def pi_own_login_serves_reference(reference: str | None, agent_dir: Path | None = None) -> bool:
    """Check a saved Pi reference independently of the picker shortlist."""
    if not reference:
        return False
    root = agent_dir if agent_dir is not None else global_pi_agent_dir()
    return any(model.reference == reference for model in _pi_own_login_models(root))


def pi_native_model_options(
    *,
    config_loader: Callable[[], dict[str, object]] | None = None,
    transport: httpx.BaseTransport | None = None,
) -> list[dict[str, object]]:
    """Return the pre-launch Pi model choices for this host.

    Prefers the provider configured through ``triune setup``; key/gateway/local
    providers render their endpoint's live model listing, so the picker offers
    the models the endpoint actually serves rather than only the configured
    default. When none is configured the launched Pi runs on its own login, so
    that login's models (:func:`pi_own_login_model_options`) are the honest
    catalog.

    :param config_loader: Injection seam for tests; ``None`` uses
        :func:`load_config` through
        :func:`resolve_pi_native_provider`.
    :param transport: Optional httpx transport override for tests, forwarded to
        the live listing fetch.
    :returns: One pre-launch option per model, sorted by qualified id. The row
        Pi opens when no model is selected carries ``isDefault``.
    """
    # Forward only the config_loader seam: tests replace the module-level
    # resolver with a zero-argument callable, so a bare picker call must stay
    # bare. The transport is NOT threaded through resolution — the listing is
    # fetched below, off the launch path.
    if config_loader is None:
        provider = resolve_pi_native_provider()
    else:
        provider = resolve_pi_native_provider(config_loader=config_loader)
    if provider is None:
        return pi_own_login_model_options()
    listed = _live_family_model_entries(provider, transport=transport)
    entries = [ScopableModel(provider.provider_id, model["id"]) for model in listed]
    if not any(row.model_id == provider.model for row in entries):
        entries.append(ScopableModel(provider.provider_id, provider.model))
    entries.extend(provider.picker_models)
    return [
        {
            "id": entry.reference,
            "model": entry.reference,
            "displayName": entry.name or entry.model_id,
            "isDefault": entry.reference == f"{provider.provider_id}/{provider.model}",
        }
        for entry in sorted(entries, key=lambda row: row.reference)
    ]


_AUTH_COMMAND_REAP_TIMEOUT_S = 2.0


def _run_auth_command(auth_command: str, *, timeout: float = 15.0) -> str | None:
    """Run *auth_command* and return its stdout as a bearer token.

    Used to obtain a short-lived token when listing picker choices for the
    one-shot model-catalog API call. Returns ``None`` on any failure so
    callers can fall back gracefully.

    Runs through the host's default shell, as Pi runs a ``!command`` apiKey,
    so pipelines, quoting and ``~`` behave here exactly as they do at request
    time. The shell gets its own process group, so a stalled helper is torn
    down with it on timeout instead of outliving this call.

    :param auth_command: Shell command string, e.g.
        ``"jq -r .access_token ~/token.json"``.
    :param timeout: Maximum seconds to wait for the command.
    :returns: Stripped stdout (the token), or ``None`` when the command
        fails, times out, or produces empty output.
    """
    try:
        process = subprocess.Popen(
            default_shell_argv(auth_command),
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            text=True,
            **spawn_kwargs(),
        )
    except Exception:  # noqa: BLE001 — a command that cannot start is a failed mint
        return None
    try:
        stdout, _ = process.communicate(timeout=timeout)
    except Exception:  # noqa: BLE001 — a stalled or undecodable helper is a failed mint
        kill_tree(process)
        # Reap the shell, but never wait on a detached descendant that kept
        # the pipe open; the mint has already failed.
        with suppress(Exception):
            process.communicate(timeout=_AUTH_COMMAND_REAP_TIMEOUT_S)
        return None
    if process.returncode != 0:
        return None
    return stdout.strip() or None


def _family_tier_ids(family: FamilyConfig) -> list[str]:
    """Resolve configured tier names while preserving literal endpoint IDs."""
    return list(
        dict.fromkeys(
            family.resolve_model_tier(model) for model in family.models.values() if model
        )
    )


def _pi_family(
    entry: ProviderEntry, model: str | None, *, picker_provider: str | None = None
) -> str:
    """Choose one family before reading any secrets, including for opaque IDs."""
    families = [name for name in (ANTHROPIC_FAMILY, OPENAI_FAMILY) if name in entry.families]
    if not families:
        raise ValueError(f"Configured provider {entry.name!r} cannot route Pi.")
    if len(families) == 1:
        return families[0]
    if not model:
        return next((name for name in families if entry.family_default_model(name)), families[0])
    matches = [name for name in families if model in _family_tier_ids(entry.families[name])]
    if len(matches) == 1:
        return matches[0]
    if picker_provider:
        # An opaque ID returned by a live listing belongs to the family that listed it.
        return ANTHROPIC_FAMILY if picker_provider == _PI_PROVIDER_ID else OPENAI_FAMILY
    return (
        ANTHROPIC_FAMILY if model_catalog.model_family_token(model) == "claude" else OPENAI_FAMILY
    )


def _pi_api(name: str, family: FamilyConfig) -> str:
    if name == ANTHROPIC_FAMILY:
        return "anthropic-messages"
    return "openai-completions" if family.wire_api == CHAT_WIRE_API else "openai-responses"


_FAMILY_FOR_MODEL_TOKEN = {"claude": "anthropic", "openai": "openai"}


def _cross_family_routing_warning(
    entry: ProviderEntry, family_name: str, model_id: str
) -> str | None:
    """Warn when a known model family uses a translating proxy."""
    expected = _FAMILY_FOR_MODEL_TOKEN.get(model_catalog.model_family_token(model_id))
    if expected is None or expected == family_name:
        return None
    return (
        f"Provider '{entry.name}' routes '{model_id}' through its '{family_name}' endpoint. "
        f"This model usually uses '{expected}'. If the endpoint cannot translate requests, "
        "choose another model or configure the matching family."
    )


def _live_family_model_entries(
    provider: PiProviderConfig,
    *,
    transport: httpx.BaseTransport | None,
) -> list[_PiModelEntry]:
    """Enumerate a key/gateway endpoint's models for the pre-launch picker.

    :param provider: The resolved provider; its ``listing_provider`` names the
        endpoint to list and ``extra_models`` holds the configured default.
    :param transport: Optional httpx transport override for tests.
    :returns: The configured entries followed by every live model id, deduped;
        unchanged when the listing fails.
    """
    if provider.curated_models or provider.model_allowlist is not None:
        return list(provider.extra_models)
    listing_provider = provider.listing_provider
    if listing_provider is None:
        return list(provider.extra_models)
    if listing_provider.auth_command:
        token = _run_auth_command(listing_provider.auth_command)
        if not token:
            _LOGGER.info("Pi model listing skipped because its credential command failed")
            return list(provider.extra_models)
        listing_provider = replace(listing_provider, auth_command=None, api_key=token)
    try:
        # Mirror the catalog's routing: only a real Anthropic key speaks the
        # Anthropic models API; a gateway's family endpoint proxies messages,
        # so its inventory comes from the OpenAI-compatible listing.
        if listing_provider.kind == KEY_KIND and listing_provider.family == ANTHROPIC_FAMILY:
            listing = model_catalog._fetch_anthropic_listing(listing_provider, transport=transport)
        else:
            listing = model_catalog._fetch_openai_compatible_listing(
                listing_provider, transport=transport
            )
    except (httpx.HTTPError, ValueError, OSError) as error:
        _LOGGER.info(
            "Pi model listing unavailable (%s), using configured models", type(error).__name__
        )
        return list(provider.extra_models)

    entries = list(provider.extra_models)
    seen = {entry.get("id") for entry in entries}
    for model_entry in listing.models:
        if model_entry.id in seen or is_retired_model_route(model_entry.id):
            continue
        seen.add(model_entry.id)
        entries.append(pi_generic_model_json_entry(model_entry.id))
    return entries


def _inline_family_pi_provider(
    entry: ProviderEntry,
    *,
    model: str | None,
    selection: tuple[str, str] | None = None,
    inference_bound: bool = False,
    allowlist: tuple[str, ...] | None = None,
) -> PiProviderConfig:
    """Bind one endpoint to its own credential and model shortlist."""
    family_name = _pi_family(
        entry, model, picker_provider=selection[0] if selection and allowlist is None else None
    )
    dual = ANTHROPIC_FAMILY in entry.families and OPENAI_FAMILY in entry.families
    raw = entry.families[family_name]
    api = _pi_api(family_name, raw)
    # A standalone, unbound endpoint already has the stable "triune" picker ID.
    provider_id = _WIRE_PROVIDER_IDS[api] if inference_bound or dual else _PI_PROVIDER_ID
    if selection and selection[0] != provider_id:
        raise ValueError("Pi model selection is not available on the configured endpoint.")
    selected = model or raw.resolve_model_tier(raw.default_model or "")
    if not selected:
        raise ValueError(f"Configure a default Pi model for provider {entry.name!r}.")
    validate_model_route(selected)

    tiers = _family_tier_ids(raw)
    curated = allowlist is not None or len(tiers) > 1
    model_ids = [selected]
    picker_models = []
    if allowlist is not None:
        for model_id in allowlist:
            validate_model_route(model_id)
            name = _pi_family(entry, model_id)
            if name != family_name:
                wire = _pi_api(name, entry.families[name])
                picker_models.append(ScopableModel(_WIRE_PROVIDER_IDS[wire], model_id))
            elif model_id != selected:
                model_ids.append(model_id)
    else:
        if curated:
            model_ids.extend(tier for tier in tiers if tier != selected)
        if dual:
            other = OPENAI_FAMILY if family_name == ANTHROPIC_FAMILY else ANTHROPIC_FAMILY
            other_config = entry.families[other]
            other_id = _WIRE_PROVIDER_IDS[_pi_api(other, other_config)]
            picker_models.extend(
                ScopableModel(other_id, tier) for tier in _family_tier_ids(other_config)
            )

    family = entry.family(family_name)
    if family is None or not family.base_url.strip():
        raise ValueError(f"Missing Pi endpoint for provider {entry.name!r}.")
    if family.auth_command:
        api_key = f"!{family.auth_command}"
    elif family.api_key and family.api_key.strip() and not family.api_key.startswith("!"):
        api_key = family.api_key
    else:
        raise ValueError(f"Invalid Pi credential for provider {entry.name!r}.")
    models = []
    for model_id in model_ids:
        validate_model_route(model_id)
        models.append(
            pi_generic_model_json_entry(
                model_id,
                configured_context_window=family.context_window,
                configured_max_output_tokens=family.max_output_tokens,
            )
        )
    return PiProviderConfig(
        provider_id=provider_id,
        base_url=family.base_url,
        api=api,
        model=selected,
        api_key=api_key,
        auth_header=bool(family.auth_command),
        credential_warning=_cross_family_routing_warning(entry, family_name, selected),
        extra_models=models,
        curated_models=curated,
        model_allowlist=allowlist,
        inference_bound=inference_bound,
        picker_models=tuple(picker_models),
        listing_provider=model_catalog.ResolvedModelProvider(
            kind=entry.kind,
            family=family_name,
            base_url=family.base_url,
            api_key=family.api_key,
            auth_command=family.auth_command,
            detail=f"provider {entry.name!r}",
        ),
    )


def resolve_pi_native_provider(
    *,
    model: str | None = None,
    config_loader: Callable[[], dict[str, object]] = load_config,
    auth: ExecutorAuth | None = None,
) -> PiProviderConfig | None:
    """Resolve the selected Pi endpoint or leave an unconfigured Pi on its own login."""
    from triune.inference_config import (
        binding_for_harness,
        load_runtime_inference_config,
        resolve_bound_model,
        resolve_bound_provider,
    )
    from triune.onboarding.provider_config import _load_config
    from triune.spec.types import ApiKeyAuth, ProviderAuth

    try:
        base_config = _load_config() if config_loader is load_config else config_loader()
    except OSError:
        _LOGGER.warning("Pi could not read local provider settings")
        base_config = {}
    config = load_runtime_inference_config(base_config)
    binding = binding_for_harness(config, "pi-native")
    selection = _split_pi_native_model_selection(model)
    if selection:
        allowed = binding.model_allowlist if binding else None
        if allowed is not None and model in allowed and selection[1] not in allowed:
            # An allowlisted literal may itself start with a managed provider ID.
            selection = None
        else:
            model = selection[1]
    if model:
        validate_model_route(model)
    if binding is not None:
        bound = resolve_bound_provider(config, "pi-native", auth)
        if bound is None:
            raise ValueError("The Pi inference binding has no configured provider.")
        selected = resolve_bound_model(config, "pi-native", model)
        # Binding resolution copies its shared allowlist to every family.
        # Use the original tier maps to identify which endpoint serves each ID.
        entry = load_providers(config)[bound.name]
        return _inline_family_pi_provider(
            entry,
            model=selected,
            selection=selection,
            inference_bound=True,
            allowlist=binding.model_allowlist,
        )

    explicit_default = None
    if auth is None:
        from triune.spec.parser import _parse_executor_auth

        explicit_default = default_provider_for_harness(config, PI_SURFACE)
        if explicit_default is None:
            auth = _parse_executor_auth(config)
    if isinstance(auth, ApiKeyAuth):
        from triune.onboarding.configure_models import default_base_url_for_family

        if not model or (selection and selection[0] != _PI_PROVIDER_ID):
            raise ValueError("Select an available Pi model for the explicit API key.")
        if not auth.api_key.strip() or auth.api_key.startswith("!"):
            raise ValueError("Invalid Pi API key.")
        base_url = (
            auth.base_url
            if auth.base_url is not None
            else default_base_url_for_family(OPENAI_FAMILY)
        )
        if not base_url.strip():
            raise ValueError("The Pi API base URL must be nonempty.")
        # The spec parser has already resolved this credential, including literal dollars.
        return PiProviderConfig(
            provider_id=_PI_PROVIDER_ID,
            base_url=base_url,
            api="openai-responses",
            api_key=auth.api_key,
            auth_header=False,
            model=model,
            extra_models=[pi_generic_model_json_entry(model)],
        )
    if isinstance(auth, ProviderAuth):
        providers = load_providers(config)
        if auth.name not in providers:
            raise ValueError(f"Unknown Pi provider {auth.name!r}.")
        entry = providers[auth.name]
    elif auth is not None:
        raise ValueError("Unsupported Pi authentication.")
    else:
        entry = explicit_default
        if model and not selection and "/" in model:
            prefix, _, bare = model.partition("/")
            providers = load_providers(config)
            if bare and prefix in providers:
                entry = providers[prefix]
                model = bare
                validate_model_route(model)
            elif pi_own_login_serves_reference(model):
                _LOGGER.warning("Pi will use its own login for model %r", model)
                return None

    if entry is None or (entry.kind == SUBSCRIPTION_KIND and entry.cli == "pi"):
        if selection:
            raise ValueError("The selected Pi model requires a configured provider.")
        return None
    if entry.kind not in (KEY_KIND, GATEWAY_KIND, LOCAL_KIND):
        raise ValueError(f"Configured provider {entry.name!r} cannot route Pi.")
    return _inline_family_pi_provider(entry, model=model, selection=selection)


def write_pi_models_config(
    agent_dir: Path,
    provider: PiProviderConfig,
    rendered: _PiModelsConfig | None = None,
) -> Path:
    """Write *provider* as ``models.json`` into a managed Pi config dir.

    :param agent_dir: The managed Pi config dir (``PI_CODING_AGENT_DIR``).
    :param provider: The resolved provider config to render.
    :param rendered: An already-rendered config to write, so a caller that also
        inspects it renders (and logs) only once. Defaults to rendering here.
    :returns: Path to the written ``models.json``.
    """
    if rendered is None:
        rendered = provider.to_models_config()
    if agent_dir.resolve() == global_pi_agent_dir().expanduser().resolve():
        raise ValueError("Pi requires a separate directory for its session settings.")
    agent_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
    os.chmod(agent_dir, 0o700)
    rendered = deepcopy(rendered)
    for provider_id, config in rendered["providers"].items():
        api_key = config.get("apiKey")
        # Windows Pi can use a configured PowerShell; preserve its own resolver.
        if os.name == "posix" and isinstance(api_key, str) and api_key.startswith("!"):
            config["apiKey"] = wrap_auth_command(agent_dir, provider_id, api_key[1:])
    models_path = agent_dir / "models.json"
    _atomic_text(models_path, json.dumps(rendered, indent=2, sort_keys=True) + "\n")
    return models_path


def _enabled_model_refs(rendered: _PiModelsConfig) -> list[str]:
    """Build provider-qualified ``enabledModels`` refs for a rendered config.

    This is a picker preference; users can toggle back to all models.

    :param rendered: The rendered ``models.json`` mapping.
    :returns: ``["provider/model", ...]`` refs in rendered order (deterministic,
        matching the picker's listing order).
    """
    refs: list[str] = []
    providers = rendered.get("providers", {})
    for provider_id, payload in providers.items():
        if not isinstance(payload, dict):
            continue
        for model in payload.get("models", []):
            if isinstance(model, dict) and isinstance(model.get("id"), str) and model["id"]:
                refs.append(f"{provider_id}/{model['id']}")
    return refs


class PiNativeLaunch(NamedTuple):
    """Env, CLI args and any effort notice for a managed pi-native launch.

    :param env: Env vars to merge into the terminal spec.
    :param args: ``--provider``/``--model``/``--thinking`` args to append.
    :param effort_warning: User-facing notice when the requested effort could
        not be honoured; ``None`` otherwise.
    """

    env: dict[str, str]
    args: list[str]
    effort_warning: str | None = None


def pi_native_provider_launch(
    agent_dir: Path,
    provider: PiProviderConfig,
    reasoning_effort: str | None = None,
    *,
    selection: str | None = None,
) -> PiNativeLaunch:
    """Write the managed config and return the launch env + CLI args for Pi.

    :param agent_dir: The managed Pi config dir for this session.
    :param provider: The resolved provider config.
    :param reasoning_effort: Canonical triune effort for the session, e.g.
        ``"high"``. Passed as ``--thinking`` on the selected provider; Pi
        applies the model's reasoning capabilities.
    :param selection: Optional provider-qualified picker value.
    :returns: The launch env, CLI args and any effort warning.
    """
    rendered = provider.to_models_config()
    model_provider_id = provider.provider_id
    selected_model = provider.model
    selection_parts = _split_pi_native_model_selection(selection)
    if selection_parts is not None and selection != provider.model:
        candidate_provider, candidate_model = selection_parts
        if candidate_provider != model_provider_id or not any(
            row["id"] == candidate_model
            for row in rendered["providers"][model_provider_id]["models"]
        ):
            raise ValueError("Pi model selection is not available in managed configuration")
        selected_model = candidate_model
    write_pi_models_config(agent_dir, provider, rendered)
    # Session effort or Pi's default selects thinking; don't inherit a global
    # thinking preference that may belong to a different provider.
    from triune.inner.pi_settings import prepare_managed_pi_agent_dir

    overlay: dict[str, object] = {"defaultThinkingLevel": None}
    # Only configured shortlists override the user's picker preferences.
    # Qualified refs distinguish managed models from built-in providers.
    enabled_refs = _enabled_model_refs(rendered)
    if provider.curated_models and enabled_refs:
        overlay["enabledModels"] = enabled_refs
    prepare_managed_pi_agent_dir(
        agent_dir, overlay=overlay, global_agent_dir=global_pi_agent_dir().expanduser()
    )
    env = {PI_CODING_AGENT_DIR_ENV_VAR: str(agent_dir)}
    if os.name == "posix" and any(
        config.get("apiKey", "").startswith("!") for config in rendered["providers"].values()
    ):
        env[AUTH_DIR_ENV] = str(agent_dir / AUTH_DIR_NAME)
    if provider.inference_bound:
        env["TRIUNE_PI_INFERENCE_BOUND"] = "1"
    # When the model id contains a "/" Pi's arg parser splits on the first
    # slash and treats the left part as a provider name, overriding
    # --provider. Pass the fully-qualified "provider/model" reference so Pi's
    # findExactModelReferenceMatch matches the canonical form exactly and
    # routes to our custom provider, not a builtin with the same model id.
    model_arg = (
        f"{model_provider_id}/{selected_model}" if "/" in selected_model else selected_model
    )
    args = ["--provider", model_provider_id, "--model", model_arg]
    thinking: str | None = None
    effort_warning: str | None = None
    if reasoning_effort and (
        reasoning_effort == "off" or reasoning_effort not in EFFORT_CLEAR_VALUES
    ):
        try:
            effort = validate_effort_id(reasoning_effort)
        except ValueError as exc:
            effort = None
            effort_warning = str(exc)
            _LOGGER.warning("pi-native: %s", exc)
        if effort is not None:
            thinking = to_pi_thinking_level(effort)
    if thinking is not None:
        args.extend(["--thinking", thinking])
    return PiNativeLaunch(env=env, args=args, effort_warning=effort_warning)
