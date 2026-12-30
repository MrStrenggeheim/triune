"""Agent execution workflow — the core agent loop.

Load agent → build prompt → call LLM → execute tools → repeat.
All durably checkpointed for crash recovery.
"""

# Modified for Triune.

from __future__ import annotations

import json
import logging
import os
import shlex
from dataclasses import dataclass, replace
from pathlib import Path
from typing import TYPE_CHECKING, Any, Literal

import yaml

if TYPE_CHECKING:
    # Lazy: PolicyEngine + PolicyResult are pulled in at runtime via
    # the function-local imports inside ``_handle_policy_ask`` and
    # ``_enforce_policy``-using helpers (see uses below). The
    # TYPE_CHECKING import is only here so static type-checkers + ruff
    # can resolve the names in deferred annotations (``from __future__
    # import annotations`` is in effect).
    from triune.inner.datamodel import OSEnvSpec

from triune.cli_invocation import cli_invocation
from triune.entities import (
    NON_CONTENT_ITEM_TYPES,
    CompactionData,
    ConversationItem,
    NewConversationItem,
)
from triune.errors import (
    ErrorCode,
    StaleCursorError,
    TriuneError,
    restart_on_stale_cursor,
)
from triune.harness_aliases import is_claude_sdk_harness_name
from triune.llms import Client as LLMClient
from triune.llms.routing import validate_model_route
from triune.models.model_catalog import model_family_token, resolve_catalog_model
from triune.models.model_resolver import ModelResolutionError
from triune.onboarding.ambient import claude_managed_gateway
from triune.onboarding.detected import (
    codex_config_provider_dismissed,
    effective_config_with_detected,
)
from triune.onboarding.provider_config import (
    ANTHROPIC_FAMILY,
    BEDROCK_KIND,
    CHAT_WIRE_API,
    CLI_CONFIG_KIND,
    KEY_KIND,
    OPENAI_FAMILY,
    RESPONSES_WIRE_API,
    SUBSCRIPTION_KIND,
    FamilyConfig,
    ProviderEntry,
    default_provider_for_harness,
    first_available_provider,
    harness_family,
    load_config,
    load_providers,
)
from triune.runtime import (
    get_artifact_store,
    get_conversation_store,
    get_file_store,
)
from triune.runtime.compaction import (
    CompactionResult,
    SummaryMetadata,
    _CompactionState,
    compact,
    compaction_to_history_items,
    count_tokens,
)
from triune.runtime.content_resolver import resolve_content_references
from triune.runtime.prompt import build_instructions, history_to_input_items
from triune.spec import AgentSpec
from triune.spec.parser import check_unresolved_env_vars
from triune.spec.types import (
    ApiKeyAuth,
    LLMConfig,
    ProviderAuth,
    RetryPolicy,
)
from triune.stores import ConversationStore
from triune.util.env_credentials import expand_envvars_with_triune_prefix

# ── Module-level constants ────────────────────────────────────

_logger = logging.getLogger(__name__)

# Task kind for background `@tool(synchronous=False)` work items —
# the unit the parent loop separates from the polling-based
# sub-agent path so each kind uses the right collection mechanism.
# Kinds whose completion arrives via the async_work_complete drain
# and that can block the parent turn from finalizing. Tools,
# sub-agents, and client tools belong here: they represent jobs the
# parent expects to finish, and blocking the turn so the LLM sees
# the result in-line is a real UX win.

# Per-payload character cap for sub-agent output piggy-backed on
# the async_work_complete signal (matches the @tool path's
# ``truncate_for_llm`` budget — keeps the LLM-facing system
# message under control regardless of which kind produced it).

# G20: cadence for `response.heartbeat` SSE events emitted while
# the parent loop is blocked on the async-tool drain. 15 s keeps
# proxies that close idle connections at 30 s safely under their
# threshold without flooding the channel with pings.

# How often the blocking drain wakes to poll the conversation
# store for steering messages. Decoupled from
# ``_HEARTBEAT_INTERVAL_S`` because they answer different
# questions: heartbeat is for SSE-proxy keepalive (ceiling on
# how long a connection can stay idle), steering poll is for
# user-perceived latency (floor on how quickly the agent
# reacts to a mid-flight "hello"). 1 s is fast enough that
# steering feels instant while keeping conv_store load to
# 1 QPS per blocked workflow.

# Generic type variable used by ``_to_thread`` (pure helper).

# Hard upper bound on LLM turns per execution. Prevents runaway
# loops. See designs/AGENTLOOP.md "Not Yet" for making this
# configurable.

# SSE event types emitted for reasoning content (set by the
# streaming accumulator and consumed by the terminal frontend).

# Executor storage layout — each (conversation, agent) gets a
# stable subdir under ``_EXECUTOR_STORAGE_BASE`` that persists
# across tasks. The artifact-store key prefix mirrors the disk
# layout so snapshots round-trip cleanly.

# Client-side tool result polling — used by
# ``_build_await_tool_output`` while waiting for a PATCH'd
# function_call_output to arrive. 50 ms keeps interactive REPL
# turns snappy (a 5-tool turn loses at most 250 ms to polling
# instead of 2.5 s) while keeping the DB query cost negligible
# (~20 short SELECTs/sec while waiting). See
# designs/REPL_STREAMING_THROUGHPUT.md bottleneck #2.
# Translates Triune spec executor types (underscore) to harness subprocess names
# (hyphen), e.g. ``"claude_sdk"`` → ``"claude-sdk"`` used by ``_HARNESS_MODULES``.


AgentHarnessType = Literal[
    "claude-sdk", "codex", "pi", "openai-agents-sdk", "antigravity", "kimi", "qwen", "goose"
]


# Lazy singleton — created on first LLM call so import doesn't
# fail when provider API keys are not yet set.
_llm_client: LLMClient | None = None


def _get_llm_client() -> LLMClient:
    """Return the shared LLM client, creating it on first use."""
    global _llm_client
    if _llm_client is None:
        _llm_client = LLMClient()
    return _llm_client


def _get_runner_client_for_compaction(
    conversation_id: str | None,
) -> Any | None:
    """
    Return the httpx client for the runner handling *conversation_id*.

    This routes summarization through the runner's credentials.

    Returns ``None`` when:
    - ``conversation_id`` is ``None`` (in-process / no-server mode).
    - No ``RunnerRouter`` is wired up (unit tests, direct execution).
    - The conversation is not yet pinned to a runner.

    Propagates :class:`TriuneError` when the pinned runner is
    offline so the caller can surface the error cleanly.

    :param conversation_id: Conversation id, e.g.
        ``"conv_0123456789abcdef"``, or ``None``.
    :returns: An :class:`httpx.AsyncClient` tunneled to the runner,
        or ``None`` when no runner is available.
    """
    if conversation_id is None:
        return None
    from triune.runtime import get_runner_router

    router = get_runner_router()
    if router is None:
        return None
    routed = router.client_for_existing_conversation(conversation_id)
    return routed.client if routed else None


# Pi selects a family for each model separately.
_PROVIDER_HARNESS_FAMILY: dict[AgentHarnessType, str] = {
    "claude-sdk": ANTHROPIC_FAMILY,
    "codex": OPENAI_FAMILY,
    "openai-agents-sdk": OPENAI_FAMILY,
    "qwen": OPENAI_FAMILY,
}

_GATEWAY_ENV_PREFIX: dict[AgentHarnessType, str] = {
    "claude-sdk": "HARNESS_CLAUDE_SDK",
    "codex": "HARNESS_CODEX",
    "qwen": "HARNESS_QWEN",
}


def _provider_harness_name(harness_type: AgentHarnessType) -> str:
    """Translate a workflow harness type to the provider-config harness name.

    The Chunk-1a provider-config layer keys harness→family with
    ``"openai-agents"`` (no ``-sdk`` suffix), whereas this module's
    :data:`AgentHarnessType` uses ``"openai-agents-sdk"``. Every other
    harness name matches verbatim, so only that one differs.

    :param harness_type: Canonical workflow harness type, e.g.
        ``"openai-agents-sdk"`` or ``"claude-sdk"``.
    :returns: The provider-config harness name, e.g. ``"openai-agents"`` or
        ``"claude-sdk"``.
    """
    return "openai-agents" if harness_type == "openai-agents-sdk" else harness_type


def _provider_auth_command(family: FamilyConfig) -> str:
    """Only operator-configured commands can be passed as shell arguments."""
    if family.api_key is None and family.auth_command and family.auth_command.strip():
        return family.auth_command
    raise TriuneError(
        "Provider requires exactly one nonempty API key or auth command.",
        code=ErrorCode.INVALID_INPUT,
    )


def _apply_provider_auth(env: dict[str, str], prefix: str, family: FamilyConfig) -> None:
    """Bind the selected credential without interpolating secrets into commands."""
    if family.api_key and family.api_key.strip() and family.auth_command is None:
        env[f"{prefix}_API_KEY"] = family.api_key
    else:
        env[f"{prefix}_GATEWAY_AUTH_COMMAND"] = _provider_auth_command(family)


def configure_agent_harness_with_provider(
    env: dict[str, str],
    entry: ProviderEntry,
    *,
    harness_type: AgentHarnessType,
) -> None:
    """Inject per-harness model, URL, and auth from a generic provider.

    - ``key`` / ``gateway`` / ``local`` — resolve the harness's family and
      emit the ``HARNESS_*_GATEWAY_*`` env vars (see
      :func:`_apply_provider_family`).
    - ``subscription`` — the native/CLI harness carries its own login; no
      gateway vars. For codex, pin the built-in ``openai`` provider
      (``HARNESS_CODEX_MODEL_PROVIDER``) so a custom default in the user's
      ``~/.codex/config.toml`` cannot shadow the subscription.
    - ``cli-config`` — pin the entry's ``model_provider``
      (``HARNESS_CODEX_MODEL_PROVIDER``); the provider table + credential
      come from the user's ``~/.codex/config.toml``, which the executor
      bridges into the per-session ``CODEX_HOME``. Codex harness only.
    - ``bedrock`` — rejected (raises): AWS Bedrock mode is wired only into
      the native ``triune claude`` launch, not the in-process / gateway
      harnesses.

    :param env: Mutable spawn-env dict, modified in place.
    :param entry: The resolved provider entry to apply.
    :param harness_type: Canonical harness type, e.g. ``"claude-sdk"``.
    :raises TriuneError: If an inline-family provider lacks the family
        the harness requires, no model can be resolved for it, or the harness
        is ``antigravity`` (which is Gemini-native and has no gateway path).
    """
    if harness_type == "antigravity":
        # The Antigravity SDK authenticates Gemini-natively (a direct API key
        # or Vertex AI) and has no OpenAI-compatible base_url, so it cannot
        # consume a generic provider / gateway. ``_build_antigravity_spawn_env``
        # threads HARNESS_ANTIGRAVITY_API_KEY / _VERTEX directly instead, so
        # this path must never run for it — fail loud rather than emit inert
        # gateway env vars the executor no longer reads.
        raise TriuneError(
            "The 'antigravity' harness authenticates Gemini-natively (API key "
            "or Vertex AI) and does not support generic providers or gateway "
            "routing. Set executor.auth to an api_key, or executor.config "
            "vertex/project/location, instead of a 'providers:' entry.",
            code=ErrorCode.INVALID_INPUT,
        )
    if entry.kind == BEDROCK_KIND:
        # Bedrock mode is wired only into the native ``triune claude`` launch
        # (:func:`triune.harnesses.claude_native.main._bedrock_config_for_native_claude`),
        # which sets CLAUDE_CODE_USE_BEDROCK + AWS_BEARER_TOKEN_BEDROCK directly.
        # The in-process / gateway harnesses have no Bedrock path, so emitting
        # the generic ``HARNESS_*_GATEWAY_*`` vars would silently point the
        # harness at the Bedrock endpoint as if it spoke the Anthropic Messages
        # API and fail at request time. Fail loud instead.
        raise TriuneError(
            f"provider {entry.name!r} (kind 'bedrock') is only supported by the "
            f"native 'triune claude' terminal, not the {harness_type!r} harness. "
            "For agents / 'triune run', use a 'gateway' provider "
            "(OpenAI/Anthropic-compatible endpoint), or a 'key' provider.",
            code=ErrorCode.INVALID_INPUT,
        )
    if entry.kind == SUBSCRIPTION_KIND:
        if harness_type == "codex":
            # Keep a custom CLI default from overriding the selected ChatGPT login.
            env["HARNESS_CODEX_MODEL_PROVIDER"] = "openai"
        return

    if entry.kind == CLI_CONFIG_KIND:
        if harness_type != "codex":
            raise TriuneError(
                f"provider {entry.name!r} (kind 'cli-config') pins a provider in "
                f"~/.codex/config.toml and can only drive the 'codex' harness, "
                f"not {harness_type!r}. Configure a key/gateway provider for this "
                "harness in ~/.triune/config.yaml.",
                code=ErrorCode.INVALID_INPUT,
            )
        # entry.model_provider is required by the cli-config parse branch.
        env["HARNESS_CODEX_MODEL_PROVIDER"] = str(entry.model_provider)
        return

    # Inline-family kinds: key / gateway / local.
    if harness_type == "pi":
        _apply_provider_to_pi(env, entry)
        return
    family_name = _PROVIDER_HARNESS_FAMILY[harness_type]
    family = entry.family(family_name)
    if family is None:
        raise TriuneError(
            f"provider {entry.name!r} has no {family_name!r} family, required by the "
            f"{harness_type!r} harness. Add a '{family_name}:' block to that provider in "
            f"~/.triune/config.yaml.",
            code=ErrorCode.INVALID_INPUT,
        )
    if harness_type == "openai-agents-sdk":
        _apply_provider_to_openai_agents(env, family)
    else:
        _apply_provider_family(env, harness_type, family)


# Maps a triune provider family to the bundled catalog provider name
# whose default model serves it. The two happen to share names today
# (``anthropic`` family ⇄ ``anthropic`` catalog, ``openai`` family ⇄
# ``openai`` catalog), but routing through this map keeps the family→catalog
# coupling explicit and one place to change if a family ever fans out to a
# differently-named catalog (e.g. an openai-compatible vendor).
_FAMILY_CATALOG_TARGET: dict[str, tuple[str, str]] = {
    ANTHROPIC_FAMILY: ("anthropic", "claude"),
    OPENAI_FAMILY: ("openai", "openai"),
}


def _resolve_catalog_default_model(
    provider_name: str,
    family: str,
    *,
    context: str,
) -> str:
    """Resolve one live catalog default or raise an actionable input error."""
    try:
        return resolve_catalog_model(provider_name, family=family).model_id
    except ModelResolutionError as exc:
        raise TriuneError(
            f"No default model resolved for {context}: the {provider_name!r} model "
            f"catalog has no compatible {family!r} entry. Set 'executor.model' in "
            "the agent YAML or a provider 'models.default', or retry when catalog "
            "discovery is available.",
            code=ErrorCode.INVALID_INPUT,
        ) from exc


def _catalog_default_model(family_name: str) -> str:
    """Look up a compatible model when neither spec nor provider supplies one.

    :param family_name: The triune family, ``"anthropic"`` or
        ``"openai"``.
    :returns: The live catalog's preferred model id.
    :raises TriuneError: If the family is unknown or discovery has no
        compatible model.
    """
    target = _FAMILY_CATALOG_TARGET.get(family_name)
    if target is None:
        raise TriuneError(
            f"No model catalog is configured for provider family {family_name!r}.",
            code=ErrorCode.INVALID_INPUT,
        )
    provider_name, catalog_family = target
    return _resolve_catalog_default_model(
        provider_name,
        catalog_family,
        context=f"provider family {family_name!r}",
    )


def _apply_provider_family(
    env: dict[str, str],
    harness_type: AgentHarnessType,
    family: FamilyConfig,
) -> None:
    """Apply a provider family to Claude SDK, Codex or Qwen.

    :param env: Mutable spawn-env dict, modified in place.
    :param harness_type: Harness with a command-based gateway transport.
    :param family: The resolved provider family for this harness.
    :raises TriuneError: If no model is resolvable (neither the spec nor
        the family declares one), or if a Codex provider is configured for
        the unsupported Chat Completions wire API.
    """
    if harness_type == "codex" and family.wire_api == CHAT_WIRE_API:
        raise TriuneError(
            "The 'codex' harness requires an OpenAI Responses API endpoint, but "
            "the selected provider endpoint is configured with "
            "'wire_api: chat'. Choose a Responses-capable endpoint and set "
            "'wire_api: responses', or use a harness that supports Chat Completions.",
            code=ErrorCode.INVALID_INPUT,
        )

    prefix = _GATEWAY_ENV_PREFIX[harness_type]
    env[f"{prefix}_GATEWAY"] = "true"
    env[f"{prefix}_GATEWAY_BASE_URL"] = family.base_url
    _apply_provider_auth(env, prefix, family)
    model_key = f"{prefix}_MODEL"
    if model_key not in env:
        env[model_key] = family.default_model or _catalog_default_model(
            _PROVIDER_HARNESS_FAMILY[harness_type]
        )
    if harness_type == "codex":
        # Codex defaults to the Responses wire API; OpenRouter-style
        # chat-only gateways set wire_api: chat. See codex_harness.py.
        env["HARNESS_CODEX_WIRE_API"] = family.wire_api or RESPONSES_WIRE_API


def _apply_provider_to_openai_agents(env: dict[str, str], family: FamilyConfig) -> None:
    """Apply a provider family to the openai-agents-sdk harness.

    Unlike the gateway harnesses, the OpenAI-Agents executor takes the API
    key and base URL directly (no ``GATEWAY`` enable flag). A static key uses
    ``HARNESS_OPENAI_AGENTS_API_KEY``; a dynamic token command uses the
    gateway auth command. ``wire_api`` maps to ``USE_RESPONSES``.

    :param env: Mutable spawn-env dict, modified in place.
    :param family: The resolved ``openai`` provider family.
    :raises TriuneError: If no model is resolvable (neither the spec nor
        the family declares one).
    """
    env["HARNESS_OPENAI_AGENTS_GATEWAY_BASE_URL"] = family.base_url
    _apply_provider_auth(env, "HARNESS_OPENAI_AGENTS", family)
    if "HARNESS_OPENAI_AGENTS_MODEL" not in env:
        env["HARNESS_OPENAI_AGENTS_MODEL"] = family.default_model or _catalog_default_model(
            OPENAI_FAMILY
        )
    if family.wire_api is not None:
        env["HARNESS_OPENAI_AGENTS_USE_RESPONSES"] = (
            "true" if family.wire_api == RESPONSES_WIRE_API else "false"
        )


def _apply_provider_to_pi(env: dict[str, str], entry: ProviderEntry) -> None:
    """Bind the selected Pi model to one endpoint and its own credential.

    Prefer an explicit family model list, then Pi's model heuristic for
    mixed providers. Without a model, prefer the first usable family.
    """
    model = env.get("HARNESS_PI_MODEL")
    families = [name for name in (ANTHROPIC_FAMILY, OPENAI_FAMILY) if name in entry.families]
    if model and len(families) > 1:
        matches = [
            name
            for name in families
            if any(
                entry.families[name].resolve_model_tier(value) == model
                for value in entry.families[name].models.values()
            )
        ]
        if len(matches) == 1:
            families = matches
        else:
            families = [
                ANTHROPIC_FAMILY if model_family_token(model) == "claude" else OPENAI_FAMILY
            ]

    errors: list[str] = []
    for name in families:
        try:
            family = entry.family(name)
        except TriuneError as exc:
            errors.append(str(exc))
            continue
        if family is None:
            continue
        endpoint = "claude" if name == ANTHROPIC_FAMILY else "openai"
        env["HARNESS_PI_GATEWAY"] = "true"
        env["HARNESS_PI_GATEWAY_BASE_URLS"] = json.dumps({endpoint: family.base_url})
        _apply_provider_auth(env, "HARNESS_PI", family)
        default = family.resolve_model_tier(family.default_model) if family.default_model else None
        env["HARNESS_PI_MODEL"] = model or default or _catalog_default_model(name)
        if name == OPENAI_FAMILY:
            if family.wire_api:
                env["HARNESS_PI_GATEWAY_OPENAI_WIRE_API"] = family.wire_api
            elif "HARNESS_PI_PRESERVE_MODEL_IDS" in env:
                env["HARNESS_PI_GATEWAY_OPENAI_WIRE_API"] = RESPONSES_WIRE_API
        return

    detail = f" ({'; '.join(errors)})" if errors else ""
    raise TriuneError(
        f"pi harness: provider {entry.name!r} configures no family "
        f"whose credentials resolve{detail}",
        code=ErrorCode.INVALID_INPUT,
    )


class _ResolvedCodexProvider(ProviderEntry):
    """Inline credentials are already resolved and may contain literal dollar signs."""

    def family(self, name: str) -> FamilyConfig | None:
        return self.families.get(name)


def _synthesize_codex_api_key_provider(auth: ApiKeyAuth) -> ProviderEntry:
    """Route a resolved inline key through Codex's provider transport.

    :param auth: Spec or global API-key authentication, including its endpoint.
    :returns: An in-memory OpenAI-compatible provider; never persisted.
    """
    return _ResolvedCodexProvider(
        name="api_key",
        kind=KEY_KIND,
        families={
            OPENAI_FAMILY: FamilyConfig(
                base_url=auth.base_url or "https://api.openai.com/v1",
                api_key=auth.api_key,
                wire_api=RESPONSES_WIRE_API,
            )
        },
    )


def _resolve_provider_for_build(
    spec: AgentSpec,
    *,
    harness_type: AgentHarnessType,
    for_launch: bool = False,
    actual_harness: str | None = None,
) -> ProviderEntry | None:
    """Resolve the provider that should route *harness_type*, if any.

    A session binding takes priority over explicit spec credentials.
    Without either, try a configured default, global API key, then a detected
    default or managed Claude login. Only launches try a compatible non-default
    credential. Codex launches wrap inline keys in the provider transport.

    :param spec: The agent spec.
    :param harness_type: Canonical workflow harness type, e.g. ``"codex"``.
    :param for_launch: Enable launch-only resolution for the spawn builders.
    :param actual_harness: Preserve a native harness identity when its transport
        reuses an SDK provider adapter.
    :returns: The :class:`ProviderEntry` to route through, or ``None``.
    :raises TriuneError: If a named :class:`ProviderAuth` references a
        provider absent from the ``providers:`` block.
    """
    from triune.inference_config import load_runtime_inference_config, resolve_bound_provider

    explicit_config = load_runtime_inference_config(load_config())
    identity = actual_harness or str(spec.executor.config.get("harness") or harness_type)
    bound = resolve_bound_provider(explicit_config, identity, spec.executor.auth)
    if bound is not None:
        if for_launch and harness_type == "pi":
            # The launch model was checked against the binding's shared allowlist.
            # Use the original per-family lists to identify the endpoint for opaque IDs.
            return load_providers(explicit_config)[bound.name]
        return bound
    harness = _provider_harness_name(harness_type)
    auth = spec.executor.auth
    if isinstance(auth, ProviderAuth):
        # A named provider is resolved against the explicit config merged with
        # ambient detections, so a spec may name a detected provider too.
        providers = load_providers(effective_config_with_detected(explicit_config))
        entry = providers.get(auth.name)
        if entry is None and os.environ.get("TRIUNE_INFERENCE_CONFIG"):
            # The managed-sandbox overlay replaces the local providers block, so an
            # explicitly named provider from ~/.triune/config.yaml would vanish.
            # Server bindings already won above; fall back to the local config.
            from triune.onboarding.provider_config import _load_config

            local_providers = load_providers(effective_config_with_detected(_load_config()))
            entry = local_providers.get(auth.name)
        if entry is None:
            raise TriuneError(
                f"executor.auth references provider {auth.name!r}, but no such provider is "
                "configured under 'providers:' in ~/.triune/config.yaml. "
                f"Run `{cli_invocation()} setup` to configure one.",
                code=ErrorCode.INVALID_INPUT,
            )
        return entry
    if auth is not None:
        if not auth.api_key.strip() or (auth.base_url is not None and not auth.base_url.strip()):
            raise TriuneError(
                "The executor API key and any explicit base URL must be nonempty.",
                code=ErrorCode.INVALID_INPUT,
            )
        if for_launch and harness_type == "codex":
            return _synthesize_codex_api_key_provider(auth)
        # ApiKeyAuth — threaded by the claude-sdk / openai-agents builders.
        return None

    # No spec auth. Most explicit wins, ambient last, then a launch-only fallback.
    explicit_default = default_provider_for_harness(explicit_config, harness)
    if explicit_default is not None:
        return explicit_default
    global_auth = _load_global_auth()
    if global_auth is not None:
        if for_launch and harness_type == "codex":
            return _synthesize_codex_api_key_provider(global_auth)
        # Global ApiKeyAuth — threaded by the builder's global-auth branch.
        return None
    effective = effective_config_with_detected(explicit_config)
    ambient_default = default_provider_for_harness(effective, harness)
    if ambient_default is not None:
        return ambient_default
    # A saved CLI subscription suppresses its ambient detection. Keep managed
    # Claude auth/model ahead of unrelated, unselected saved API keys.
    if (
        harness_type == "claude-sdk"
        and is_claude_sdk_harness_name(identity)
        and claude_managed_gateway()[1]
    ):
        for entry in load_providers(effective).values():
            if entry.kind == SUBSCRIPTION_KIND and entry.cli == "claude":
                return entry
    if for_launch:
        family = harness_family(harness)
        if family is not None:
            return first_available_provider(effective, family)
    return None


def _resolve_spec_model(spec: AgentSpec) -> str | None:
    """
    Return the model identifier from the spec's executor block.

    :param spec: The agent spec.
    :returns: The model identifier, or ``None`` when the spec
        declares no model.
    """
    return spec.executor.model


def _resolve_bound_launch_model(spec: AgentSpec, harness: str) -> str | None:
    """Validate the selected model against this session's inference binding."""
    from triune.inference_config import load_runtime_inference_config, resolve_bound_model

    identity = str(spec.executor.config.get("harness") or harness)
    model = resolve_bound_model(
        load_runtime_inference_config(load_config()), identity, _resolve_spec_model(spec)
    )
    if model is not None:
        validate_model_route(model)
    return model


def _add_claude_sdk_skills_env(
    env: dict[str, str],
    spec: AgentSpec,
    workdir: Path | None,
) -> None:
    """
    Populate the skills-related ``HARNESS_CLAUDE_SDK_*`` env vars.

    Threads ``spec.skills_filter`` (always — the harness wrap
    falls back to ``"all"`` on a missing var, which would
    silently override an explicit ``skills: none``), ``spec.name``,
    and the bundle's extracted on-disk path so the harness wrap
    can wire ``ClaudeAgentOptions.plugins`` for agent-bundled
    skills.

    :param env: Dict mutated in-place with the new keys.
    :param spec: The agent spec.
    :param workdir: The bundle's on-disk path (extracted by the
        agent cache). ``None`` skips the plugin-dir wiring.
    """
    # ``skills_filter`` is JSON-encoded because the value can be
    # ``"all"`` / ``"none"`` / a list of skill names. Always set:
    # the harness wrap's ``_resolve_skills_filter`` falls back to
    # ``"all"`` on a missing var, which would silently override
    # an explicit ``skills: none`` from the spec. (The original
    # regression that motivated this whole bridge.)
    env["HARNESS_CLAUDE_SDK_SKILLS_FILTER"] = json.dumps(spec.skills_filter)
    if spec.name:
        env["HARNESS_CLAUDE_SDK_AGENT_NAME"] = spec.name
    if workdir is not None:
        env["HARNESS_CLAUDE_SDK_BUNDLE_DIR"] = str(workdir)


def _build_claude_sdk_spawn_env(
    spec: AgentSpec,
    *,
    cwd: Path | None = None,
    workdir: Path | None = None,
) -> dict[str, str]:
    """
    Build the env-var dict the claude-sdk harness wrap reads.

    Maps spec.executor fields → the ``HARNESS_CLAUDE_SDK_*`` env
    vars defined in ``triune/inner/claude_sdk_harness.py``.
    Per the v1 spec-config-flow design (see §Step 5b in the
    design doc), per-spawn env overrides are how Triune threads
    per-spec config into the subprocess without polluting
    ``os.environ``.

    :param spec: The agent spec.
    :param workdir: The bundle's on-disk path (extracted by the
        agent cache). Threaded through as
        ``HARNESS_CLAUDE_SDK_BUNDLE_DIR`` so the harness wrap can
        wire the SDK ``--plugin-dir`` for agent-bundled skills.
    :returns: A dict of env-var overrides for
        :meth:`HarnessProcessManager.get_client(env=...)`.
    """
    env: dict[str, str] = {}
    model = _resolve_bound_launch_model(spec, "claude-sdk")
    if model is not None:
        from triune.inference_config import binding_for_harness, load_runtime_inference_config

        # Specs may pin the provider-routed spelling ("anthropic/<name>") so
        # generic clients route correctly, but the claude CLI rejects
        # vendor prefixes. A bound gateway owns its literal model namespace.
        env["HARNESS_CLAUDE_SDK_MODEL"] = (
            model
            if binding_for_harness(load_runtime_inference_config(), "claude-sdk") is not None
            else model.removeprefix("anthropic/")
        )
    # Session workspace (the selected working folder), not the bundle workdir.
    # Without this the SDK subprocess inherits the runner's launch cwd — see
    # ``HARNESS_CLAUDE_SDK_CWD`` in ``triune/inner/claude_sdk_harness.py``.
    if cwd is not None:
        env["HARNESS_CLAUDE_SDK_CWD"] = str(cwd)

    provider = _resolve_provider_for_build(spec, harness_type="claude-sdk", for_launch=True)
    if provider is not None:
        configure_agent_harness_with_provider(env, provider, harness_type="claude-sdk")
    else:
        # Claude Code reads direct keys through its CLI apiKeyHelper.
        auth = spec.executor.auth or _load_global_auth()
        if isinstance(auth, ApiKeyAuth):
            env["HARNESS_CLAUDE_SDK_API_KEY"] = auth.api_key
            if auth.base_url:
                env["HARNESS_CLAUDE_SDK_GATEWAY_BASE_URL"] = auth.base_url
                env["HARNESS_CLAUDE_SDK_GATEWAY"] = "true"
    _add_claude_sdk_skills_env(env, spec, workdir)
    # OS env: enabling this in the inner ClaudeSDKExecutor is
    # what gates the SDK-native ``Bash/Read/Edit/Write/Glob/Grep``
    # tools. The legacy non-AP path enables them by default
    # for triune-style specs (the inner CLI auto-creates a
    # ``caller_process`` os_env when ``--os`` is set, and the
    # SDK's bundled CLI exposes the natives unconditionally in
    # some configurations); routing through Triune mode without a
    # similar default leaves Triune mode users staring at a
    # tool list that's ~80% smaller. Forward the spec's
    # OSEnvSpec verbatim when present; default to
    # ``caller_process + sandbox=none`` otherwise so the parity
    # holds.
    os_env_payload = _serialize_os_env(spec.os_env)
    if os_env_payload is not None:
        env["HARNESS_CLAUDE_SDK_OS_ENV"] = os_env_payload
    # Phase 1f: thread the spec's RetryPolicy through to the
    # claude-sdk subprocess so the inner ``ClaudeSDKExecutor``
    # picks up custom retry budgets (``ANTHROPIC_MAX_RETRIES``,
    # ``ANTHROPIC_REQUEST_TIMEOUT_SECONDS``) instead of falling
    # back to the executor's hard-coded ``RetryPolicy()`` default.
    # Omitted when the policy matches defaults — see
    # :func:`_serialize_retry_policy`.
    retry_payload = _serialize_retry_policy(_resolve_retry_policy(spec))
    if retry_payload is not None:
        env["HARNESS_CLAUDE_SDK_RETRY_POLICY"] = retry_payload
    # Permission mode: controls whether Claude asks for approval before
    # calling native tools. When set to anything other than the default
    # ``"bypassPermissions"``, the SDK's ``can_use_tool`` callback is
    # active and approval requests surface via Triune elicitation. Read from
    # Omitted when not set — harness falls back to ``"bypassPermissions"``.
    permission_mode = spec.executor.config.get("permission_mode")
    if permission_mode is not None:
        env["HARNESS_CLAUDE_SDK_PERMISSION_MODE"] = str(permission_mode)
    # Explicitly clear inherited presets for agents that have not opted in.
    preset = spec.executor.config.get("system_prompt_preset")
    env["HARNESS_CLAUDE_SDK_SYSTEM_PROMPT_PRESET"] = str(preset) if preset is not None else ""
    return env


def _apply_harness_path_override(
    env: dict[str, str],
    harness: str,
) -> None:
    """Thread a config ``harness.<canonical>.command`` into ``TRIUNE_<NAME>_PATH``.

    The harness wraps read ``TRIUNE_<NAME>_PATH`` to locate their vendor
    CLI (the headless CLI-subprocess family historically read ``HARNESS_*_PATH``;
    both are honored, ``TRIUNE_*`` canonical). A user can set that path via
    config (``harness.codex.command: /usr/local/bin/codex``); this threads it
    into the spawn env when the ambient env var isn't already set (ambient
    wins, per the shared ``env > config > default`` precedence). A no-op when
    config has no ``command`` for *harness* or the ambient env var is set.

    :param env: The spawn-env dict being built (mutated in place).
    :param harness: A harness id (canonical or alias), e.g. ``"codex"``.
    """
    from triune.harness_aliases import canonicalize_harness
    from triune.harness_startup_config import (
        _harness_path_env_var,
        config_harness_path_override,
    )

    path = config_harness_path_override(harness, load_config())
    if path is not None:
        env[_harness_path_env_var(canonicalize_harness(harness) or harness)] = path


def _build_codex_spawn_env(
    spec: AgentSpec,
    *,
    cwd: Path | None = None,
    workdir: Path | None = None,
) -> dict[str, str]:
    """
    Build the env-var dict the codex harness wrap reads.

    Maps spec.executor fields → the ``HARNESS_CODEX_*`` env vars
    defined in ``triune/inner/codex_harness.py``. Mirrors
    :func:`_build_claude_sdk_spawn_env` — same per-spawn env-var
    pattern from §Step 5a. The codex-specific env vars
    (``HARNESS_CODEX_PATH``, ``HARNESS_CODEX_ENABLE_WEB_SEARCH``,
    ``HARNESS_CODEX_DISABLE_NATIVE_TOOLS``) are not threaded
    through here in v1: the legacy
    :func:`triune.inner.executor_factory.create_executor`
    path doesn't surface them either, so AP-side parity is
    preserved by leaving them at the inner executor's defaults.
    Operators who want non-default values set those env vars
    on the Triune server directly (they propagate to the subprocess
    through normal env inheritance — the wrap's per-spawn
    overrides only override, they don't filter).

    :param spec: The agent spec.
    :param workdir: The bundle's on-disk path (extracted by the
        agent cache). Threaded through as
        ``HARNESS_CODEX_BUNDLE_DIR`` so the harness wrap's executor
        can also source bundled skills from
        ``<bundle>/skills/<dir>/``.
    :returns: A dict of env-var overrides for
        :meth:`HarnessProcessManager.get_client(env=...)`.
    """
    env: dict[str, str] = {}
    model = _resolve_bound_launch_model(spec, "codex")
    if model is not None:
        env["HARNESS_CODEX_MODEL"] = model

    provider = _resolve_provider_for_build(spec, harness_type="codex", for_launch=True)
    if provider is not None:
        configure_agent_harness_with_provider(env, provider, harness_type="codex")
    elif codex_config_provider_dismissed(load_config()):
        # No credential resolved. If the user Removed codex's custom
        # ~/.codex/config.toml provider (dismissed), pin the built-in ``openai``
        # provider so the dismissal holds at run time — the executor's bridged
        # config.toml would otherwise still route this launch through that removed
        # default model_provider. (Gateway mode never reaches here: it resolves a
        # provider above, and the executor rejects a double pin.)
        env["HARNESS_CODEX_MODEL_PROVIDER"] = "openai"
    # Skills bridge — same shape as the claude-sdk variant. Always
    # set so the harness wrap doesn't fall back to its ``"all"``
    # default and override an explicit ``skills: none`` spec.
    env["HARNESS_CODEX_SKILLS_FILTER"] = json.dumps(spec.skills_filter)
    if spec.name:
        env["HARNESS_CODEX_AGENT_NAME"] = spec.name
    # Session workspace (the selected working folder), not the bundle workdir.
    # Without this the codex subprocess inherits the runner's launch cwd — see
    # ``HARNESS_CODEX_CWD`` in ``triune/inner/codex_harness.py``.
    if cwd is not None:
        env["HARNESS_CODEX_CWD"] = str(cwd)
    if workdir is not None:
        env["HARNESS_CODEX_BUNDLE_DIR"] = str(workdir)
    os_env_payload = _serialize_os_env(spec.os_env)
    if os_env_payload is not None:
        env["HARNESS_CODEX_OS_ENV"] = os_env_payload
    # Phase 1f: thread the spec's RetryPolicy through to the
    # codex subprocess. See :func:`_build_claude_sdk_spawn_env`
    # for the rationale.
    retry_payload = _serialize_retry_policy(_resolve_retry_policy(spec))
    if retry_payload is not None:
        env["HARNESS_CODEX_RETRY_POLICY"] = retry_payload
    _apply_harness_path_override(env, "codex")
    return env


def _build_pi_spawn_env(
    spec: AgentSpec,
    *,
    cwd: Path | None = None,
    workdir: Path | None = None,
) -> dict[str, str]:
    """
    Build the env-var dict the pi harness wrap reads.

    Maps spec.executor fields → the ``HARNESS_PI_*`` env vars
    defined in ``triune/inner/pi_harness.py``. Mirrors
    :func:`_build_claude_sdk_spawn_env` /
    :func:`_build_codex_spawn_env` — same per-spawn env-var
    pattern from §Step 5a.

    :param spec: The agent spec.
    :param cwd: Runtime working directory for the Pi CLI. This is the
        session workspace, not the agent bundle workdir.
    :param workdir: The bundle's on-disk path (extracted by the
        agent cache). Threaded through as ``HARNESS_PI_BUNDLE_DIR``
        so the harness wrap's executor can source bundled skills
        from ``<bundle>/skills/<dir>/`` and ``<bundle>/.pi/skills/<dir>/``,
        extensions from ``<bundle>/.pi/extensions``, and a bundle-root
        context file (``AGENTS.md`` et al.).
    :returns: A dict of env-var overrides for
        :meth:`HarnessProcessManager.get_client(env=...)`.
    """
    env: dict[str, str] = {}
    model = _resolve_bound_launch_model(spec, "pi")
    from triune.inference_config import binding_for_harness, load_runtime_inference_config

    if binding_for_harness(load_runtime_inference_config(), "pi") is not None:
        env["HARNESS_PI_PRESERVE_MODEL_IDS"] = "true"
    if model is not None:
        env["HARNESS_PI_MODEL"] = model

    provider = _resolve_provider_for_build(spec, harness_type="pi", for_launch=True)
    if provider is not None:
        configure_agent_harness_with_provider(env, provider, harness_type="pi")
    # Skills bridge — same shape as the claude-sdk + codex variants.
    # Always set so the harness wrap doesn't fall back to ``"all"``
    # and override an explicit ``skills: none`` from the spec.
    env["HARNESS_PI_SKILLS_FILTER"] = json.dumps(spec.skills_filter)
    env["HARNESS_PI_CONTEXT_FILES"] = json.dumps(spec.executor.config.get("context_files", True))
    env["HARNESS_PI_SYSTEM_PROMPT_MODE"] = spec.executor.config.get("system_prompt_mode", "append")
    if spec.name:
        env["HARNESS_PI_AGENT_NAME"] = spec.name
    if cwd is not None:
        env["HARNESS_PI_CWD"] = str(cwd)
    if workdir is not None:
        env["HARNESS_PI_BUNDLE_DIR"] = str(workdir)
    os_env_payload = _serialize_os_env(spec.os_env)
    if os_env_payload is not None:
        env["HARNESS_PI_OS_ENV"] = os_env_payload
    _apply_harness_path_override(env, "pi")
    return env


def _build_qwen_spawn_env(
    spec: AgentSpec,
    *,
    cwd: Path | None = None,
    workdir: Path | None = None,
) -> dict[str, str]:
    """
    Build the env-var dict the qwen harness wrap reads.

    Maps spec.executor fields → the ``HARNESS_QWEN_*`` env vars
    defined in ``triune/inner/qwen_harness.py``. Mirrors
    :func:`_build_claude_sdk_spawn_env` /
    :func:`_build_codex_spawn_env`.

    :param spec: The agent spec.
    :param workdir: The bundle's on-disk path (extracted by the agent
        cache). Accepted for signature parity with the other
        ``_build_*_spawn_env`` builders; the qwen wrap does not yet
        consume a bundle dir (no skills bridge — see docs/QWEN_FOLLOWUPS.md).
    :returns: A dict of env-var overrides for
        :meth:`HarnessProcessManager.get_client(env=...)`.
    """
    env: dict[str, str] = {}
    model = _resolve_bound_launch_model(spec, "qwen")
    if model is not None:
        env["HARNESS_QWEN_MODEL"] = model
    # Session workspace (selected working folder). ``None`` lets the qwen
    # harness fall back to TRIUNE_RUNNER_WORKSPACE — see HARNESS_QWEN_CWD.
    if cwd is not None:
        env["HARNESS_QWEN_CWD"] = str(cwd)

    provider = _resolve_provider_for_build(spec, harness_type="qwen", for_launch=True)
    if provider is not None:
        from triune.inference_config import binding_for_harness, load_runtime_inference_config

        family = provider.family(OPENAI_FAMILY)
        if (
            binding_for_harness(load_runtime_inference_config(), "qwen") is not None
            and family is not None
            and family.wire_api == RESPONSES_WIRE_API
        ):
            raise ValueError("Qwen's configured gateway must support the chat wire API.")
        configure_agent_harness_with_provider(env, provider, harness_type="qwen")
    # NB: no skills bridge for qwen yet. Unlike the claude-sdk / codex
    # variants, the qwen wrap (triune/inner/qwen_harness.py) and
    # QwenExecutor have no skills concept, so emitting
    # HARNESS_QWEN_SKILLS_FILTER / _AGENT_NAME / _BUNDLE_DIR would set env
    # nothing reads. Wire those through when skills land — see
    # docs/QWEN_FOLLOWUPS.md.
    os_env_payload = _serialize_os_env(spec.os_env)
    if os_env_payload is not None:
        env["HARNESS_QWEN_OS_ENV"] = os_env_payload
    _apply_harness_path_override(env, "qwen")
    return env


def _build_goose_spawn_env(
    spec: AgentSpec,
    *,
    cwd: Path | None = None,
    workdir: Path | None = None,
) -> dict[str, str]:
    """
    Build the env-var dict the headless goose harness wrap reads.

    Maps spec.executor fields → the ``HARNESS_GOOSE_*`` env vars defined in
    ``triune/inner/goose_harness.py``. Unlike the SDK harnesses, Goose owns its
    own auth via ``goose configure`` (keyring / ``~/.config/goose/config.yaml``),
    so this builder wires **no** provider/gateway credential — it forwards only an
    optional model override and the os_env/sandbox spec.

    :param spec: The agent spec.
    :param workdir: The bundle's on-disk path. Accepted for signature parity with
        the other ``_build_*_spawn_env`` builders; the goose wrap consumes no
        bundle dir yet (no skills bridge).
    :returns: A dict of env-var overrides for the harness process spawn.
    """
    env: dict[str, str] = {}
    model = _resolve_spec_model(spec)
    if model is not None:
        env["HARNESS_GOOSE_MODEL"] = model
    # Session workspace (selected working folder). ``None`` lets the goose
    # harness fall back to TRIUNE_RUNNER_WORKSPACE — see HARNESS_GOOSE_CWD.
    if cwd is not None:
        env["HARNESS_GOOSE_CWD"] = str(cwd)
    os_env_payload = _serialize_os_env(spec.os_env)
    if os_env_payload is not None:
        env["HARNESS_GOOSE_OS_ENV"] = os_env_payload
    _apply_harness_path_override(env, "goose")
    return env


def _build_acp_cli_spawn_env(
    spec: AgentSpec,
    *,
    harness: str,
    cwd: Path | None = None,
    workdir: Path | None = None,
    session_id: str | None = None,
) -> dict[str, str]:
    """Build the generic-ACP env for one builtin ACP CLI harness (catalog row).

    Rows in :data:`triune.acp_cli_harnesses.ACP_CLI_HARNESSES` all run the
    shared ``triune/inner/acp_harness.py`` wrap; this maps a row + spec to
    the ``HARNESS_ACP_*`` vars it reads. Like goose/acp, a vendor ACP CLI owns
    its own auth and model, so no provider/gateway credential and no model var
    is wired. The binary resolves via the ``TRIUNE_<NAME>_PATH`` env
    override, then the config ``harness.<name>.command`` path, then PATH plus
    the common global install dirs.

    :param spec: The agent spec.
    :param harness: The catalog row key, e.g. ``"grok"``.
    :param workdir: Accepted for signature parity with the other builders; the
        ACP wrap consumes no bundle dir.
    :returns: A dict of ``HARNESS_ACP_*`` env-var overrides for the spawn.
    """
    from triune._platform import resolve_cli_binary
    from triune.acp_cli_harnesses import ACP_CLI_HARNESSES
    from triune.harness_startup_config import (
        config_harness_path_override,
        resolve_harness_path,
    )

    row = ACP_CLI_HARNESSES[harness]
    executable = (
        resolve_harness_path(harness)
        or config_harness_path_override(harness, load_config())
        or resolve_cli_binary(row.binary)
        or row.binary
    )
    env = {
        "HARNESS_ACP_COMMAND": shlex.join([executable, *row.args]),
        "HARNESS_ACP_NAME": row.label,
        # Rows whose CLI doesn't yet support session-scoped MCP and ignores
        # session/new mcpServers (e.g. jcode) opt out of advertising the
        # Triune MCP server.
        "HARNESS_ACP_TRIUNE_MCP": "1" if row.triune_mcp else "0",
    }
    if row.credential_env:
        from triune.onboarding.harness_auth import acp_api_key

        key = acp_api_key(harness)
        if key:
            env[row.credential_env] = key
            env["HARNESS_ACP_ENV_PASSTHROUGH"] = row.credential_env
    # Session workspace (selected working folder). ``None`` lets the wrap fall
    # back to TRIUNE_RUNNER_WORKSPACE — see HARNESS_ACP_CWD.
    if cwd is not None:
        env["HARNESS_ACP_CWD"] = str(cwd)
    os_env_payload = _serialize_os_env(spec.os_env)
    if os_env_payload is not None:
        env["HARNESS_ACP_OS_ENV"] = os_env_payload
    # Permission stance for approval cards. Absent leaves the harness wrap on its
    # ``auto`` default (prompt); ``bypassPermissions`` skips the card for a call no
    # policy had an opinion on, so a headless ACP worker doesn't park on a prompt.
    permission_mode = spec.executor.config.get("permission_mode")
    if permission_mode is not None:
        env["HARNESS_ACP_PERMISSION_MODE"] = str(permission_mode)

    # Only an explicit binding replaces Jcode's own login and configuration.
    if harness == "jcode":
        from triune.inference_config import (
            binding_for_harness,
            load_runtime_inference_config,
            resolve_bound_model,
            resolve_bound_provider,
        )

        config = load_runtime_inference_config(load_config())
        bound = resolve_bound_provider(config, harness, spec.executor.auth)
        if bound is not None:
            from triune.host.jcode_gateway import configured_jcode_gateway_env
            from triune.models.model_catalog import ResolvedModelProvider, _resolve_bearer_token

            family = bound.family(OPENAI_FAMILY)
            model = resolve_bound_model(config, harness, _resolve_spec_model(spec))
            binding = binding_for_harness(config, harness)
            if family is None or not model:
                raise ValueError("Jcode requires an OpenAI-compatible provider and default model.")
            validate_model_route(model)
            if family.wire_api == RESPONSES_WIRE_API:
                raise ValueError("Jcode's configured gateway must support the chat wire API.")
            token = _resolve_bearer_token(
                ResolvedModelProvider(
                    kind=bound.kind,
                    api_key=family.api_key,
                    auth_command=family.auth_command,
                )
            )
            models = binding.model_allowlist if binding is not None else None
            gateway_env = configured_jcode_gateway_env(
                base_url=family.base_url,
                api_key=token,
                model=model,
                models=models or (),
                session_id=session_id,
            )
            env["HARNESS_ACP_MODEL"] = model
            env["HARNESS_ACP_SEND_MODEL"] = "1"
            if models is not None:
                env["HARNESS_ACP_MODEL_LIST"] = ",".join(models)
            env.update(gateway_env)
            # ACP forwards only explicitly named variables to Jcode.
            existing = env.get("HARNESS_ACP_ENV_PASSTHROUGH", "").split(",")
            names = {n.strip() for n in existing if n.strip()} | set(gateway_env)
            env["HARNESS_ACP_ENV_PASSTHROUGH"] = ",".join(sorted(names))

    return env


def _build_acp_spawn_env(
    spec: AgentSpec,
    *,
    cwd: Path | None = None,
    workdir: Path | None = None,
) -> dict[str, str]:
    """Build the env-var dict the generic ACP harness wrap reads.

    Prefers a one-shot agent embedded in ``spec.executor.config``; otherwise
    resolves the picked ``acp:<slug>`` to a user-configured agent in the global
    ``acp:`` block. The selected command + protocol knobs become the
    ``HARNESS_ACP_*`` env vars defined in ``triune/inner/acp_harness.py``.

    Like Goose, a generic ACP agent owns its own auth, so this wires **no**
    provider credential. A bare ``acp`` id uses the first configured agent.
    An explicit unknown name fails instead of launching a different agent.

    :param spec: The agent spec.
    :param workdir: Accepted for signature parity with the other builders; the
        ACP wrap consumes no bundle dir.
    :returns: A dict of ``HARNESS_ACP_*`` env-var overrides for the spawn.
    """
    env: dict[str, str] = {}
    raw_harness = ""
    cfg = getattr(spec.executor, "config", None)
    if isinstance(cfg, dict):
        raw_harness = str(cfg.get("harness") or "")
    slug = raw_harness.split(":", 1)[1] if raw_harness.startswith("acp:") else ""

    # Lazily import the config reader — the hot spawn-env path shouldn't pull in
    # the onboarding/config stack eagerly (mirrors the cursor builder).
    # Also lazy: model_catalog pulls the onboarding provider config eagerly.
    from triune.models.model_catalog import (
        _acp_launch_model,
        acp_curated_models,
        validate_acp_model,
    )
    from triune.onboarding.acp_auth import (
        AcpAgentEntry,
        acp_agents,
        parse_env_passthrough,
        resolve_acp_agent,
    )

    has_embedded = isinstance(cfg, dict) and "acp_agent" in cfg
    embedded = cfg.get("acp_agent") if isinstance(cfg, dict) else None
    agent: AcpAgentEntry | None = None
    if has_embedded:
        if not isinstance(embedded, dict):
            raise ValueError("executor acp_agent must be a mapping with name and command")
        name = embedded.get("name")
        command = embedded.get("command")
        if not (
            isinstance(name, str) and name.strip() and isinstance(command, str) and command.strip()
        ):
            raise ValueError("executor acp_agent requires non-empty string name and command")
        triune_mcp = embedded.get("triune_mcp", True)
        if not isinstance(triune_mcp, bool):
            raise ValueError("executor acp_agent triune_mcp must be a boolean")
        inject_system_prompt = embedded.get("inject_system_prompt", True)
        if not isinstance(inject_system_prompt, bool):
            raise ValueError("executor acp_agent inject_system_prompt must be a boolean")
        session_id_mode = embedded.get("session_id_mode", "server")
        if session_id_mode not in ("server", "client"):
            raise ValueError(
                f"executor acp_agent session_id_mode must be 'server' or 'client', "
                f"got {session_id_mode!r}"
            )
        send_model = embedded.get("send_model", False)
        if not isinstance(send_model, bool):
            raise ValueError("executor acp_agent send_model must be a boolean")
        model = embedded.get("model")
        if model is not None and not isinstance(model, str):
            raise ValueError("executor acp_agent model must be a string or null")
        agent = AcpAgentEntry(
            slug=slug or "agent",
            name=name.strip(),
            command=command.strip(),
            model=model,
            session_id_mode=session_id_mode,
            send_model=send_model,
            triune_mcp=triune_mcp,
            inject_system_prompt=inject_system_prompt,
            env_passthrough=parse_env_passthrough(embedded.get("env_passthrough")),
        )
    else:
        agent = resolve_acp_agent(slug) if slug else None
        if raw_harness.startswith("acp:") and agent is None:
            raise TriuneError(
                f"ACP agent {slug!r} is not configured on this runner. "
                "Check the selected host's ACP configuration.",
                code=ErrorCode.INVALID_INPUT,
            )
        if agent is None:
            agents = acp_agents()
            agent = agents[0] if agents else None

    if agent is not None:
        env["HARNESS_ACP_COMMAND"] = agent.command
        env["HARNESS_ACP_NAME"] = agent.name
        env["HARNESS_ACP_SESSION_ID_MODE"] = agent.session_id_mode
        if agent.send_model:
            env["HARNESS_ACP_SEND_MODEL"] = "1"
        env["HARNESS_ACP_TRIUNE_MCP"] = "1" if agent.triune_mcp else "0"
        if not agent.inject_system_prompt:
            env["HARNESS_ACP_INJECT_SYSTEM_PROMPT"] = "0"
        if agent.env_passthrough:
            # Names only; the harness reads each value from its own environment.
            env["HARNESS_ACP_ENV_PASSTHROUGH"] = ",".join(agent.env_passthrough)

        model = _acp_launch_model(spec)
        if model is not None:
            validate_model_route(model)
        validate_acp_model(spec, model)
        if model is not None:
            env["HARNESS_ACP_MODEL"] = model
    # else: no agent configured — leave HARNESS_ACP_COMMAND unset so the wrap
    # raises a clear request-time error pointing the user at `triune setup`.

    # The approved catalog is independent of the selected model.
    curated = acp_curated_models(spec)
    if curated:
        env["HARNESS_ACP_MODEL_LIST"] = ",".join(curated)

    # Credential vars the operator declared off-limits for generic ACP agents.
    # The vendor CLI activates built-in providers on the mere presence of
    # their credential (any value), flooding its own picker with entries that
    # bypass the deployment's curated set. Names are forwarded (never values);
    # the harness reads each from its own environment before spawning the CLI.
    # Unset means no scrubbing, matching pi-native's TRIUNE_PI_ENV_UNSET.
    denylist = os.environ.get("TRIUNE_ACP_ENV_UNSET", "").strip()
    if denylist:
        env["HARNESS_ACP_ENV_UNSET"] = denylist

    # Session workspace (selected working folder). ``None`` lets the acp
    # harness fall back to TRIUNE_RUNNER_WORKSPACE — see HARNESS_ACP_CWD.
    if cwd is not None:
        env["HARNESS_ACP_CWD"] = str(cwd)
    os_env_payload = _serialize_os_env(spec.os_env)
    if os_env_payload is not None:
        env["HARNESS_ACP_OS_ENV"] = os_env_payload
    # Permission stance for approval cards. Absent leaves the harness wrap on its
    # ``auto`` default (prompt); ``bypassPermissions`` skips the card for a call no
    # policy had an opinion on, so a headless ACP worker doesn't park on a prompt.
    permission_mode = spec.executor.config.get("permission_mode")
    if permission_mode is not None:
        env["HARNESS_ACP_PERMISSION_MODE"] = str(permission_mode)
    return env


def _load_global_auth() -> ApiKeyAuth | None:
    """Read the global API key, rejecting malformed or unsupported credentials."""
    config_home = os.environ.get("TRIUNE_CONFIG_HOME")
    path = (Path(config_home) if config_home else Path.home() / ".triune") / "config.yaml"
    try:
        with path.open() as stream:
            raw = yaml.safe_load(stream)
    except FileNotFoundError:
        return None
    except (OSError, yaml.YAMLError, UnicodeError):
        # YAML parse errors may quote a line containing a secret.
        raise TriuneError(
            "Cannot read global configuration", code=ErrorCode.INVALID_INPUT
        ) from None
    if raw is None:
        return None
    if not isinstance(raw, dict):
        raise TriuneError("Global config must be a mapping", code=ErrorCode.INVALID_INPUT)
    if "profile" in raw:
        raise TriuneError("Unsupported global profile", code=ErrorCode.INVALID_INPUT)
    auth = raw.get("auth")
    if auth is None:
        return None
    if not isinstance(auth, dict) or auth.get("type") != "api_key" or "profile" in auth:
        raise TriuneError(
            "Unsupported global auth. Configure an API key or a named provider.",
            code=ErrorCode.INVALID_INPUT,
        )

    def resolve(field: str) -> str:
        value = auth.get(field)
        if isinstance(value, str):
            expanded = expand_envvars_with_triune_prefix(value)
            check_unresolved_env_vars(f"auth.{field}", expanded)
            if expanded.strip():
                return expanded
        raise TriuneError(f"auth.{field} must be a nonempty string", code=ErrorCode.INVALID_INPUT)

    base_url = resolve("base_url") if auth.get("base_url") is not None else None
    return ApiKeyAuth(api_key=resolve("api_key"), base_url=base_url)


def _config_flag_is_true(value: object) -> bool:
    """Interpret a free-form executor config value as a boolean flag."""
    if isinstance(value, bool):
        return value
    return str(value).strip().lower() in {"1", "true", "yes"}


def _set_openai_agents_reasoning_item_id_policy_env(
    env: dict[str, str],
    value: object | None,
) -> None:
    """Validate and encode the OpenAI Agents SDK reasoning replay policy."""
    if value is None:
        return
    if not isinstance(value, str) or value not in {"preserve", "omit"}:
        raise ValueError("reasoning_item_id_policy must be 'preserve', 'omit', or unset")
    env["HARNESS_OPENAI_AGENTS_REASONING_ITEM_ID_POLICY"] = value


def _build_openai_agents_sdk_spawn_env(spec: AgentSpec) -> dict[str, str]:
    """
    Build the env-var dict the openai-agents harness wrap reads.

    Maps spec.executor fields → the ``HARNESS_OPENAI_AGENTS_*``
    env vars defined in
    ``triune/inner/openai_agents_sdk_harness.py``. Threads
    model + auth + Responses replay settings.

    The SDK reads its ambient OpenAI credentials when no provider or key is selected.
    """
    env: dict[str, str] = {}
    model = _resolve_bound_launch_model(spec, "openai-agents-sdk")
    if model is not None:
        env["HARNESS_OPENAI_AGENTS_MODEL"] = model
    _set_openai_agents_reasoning_item_id_policy_env(
        env,
        spec.executor.config.get("reasoning_item_id_policy"),
    )

    provider = _resolve_provider_for_build(spec, harness_type="openai-agents-sdk", for_launch=True)
    if provider is not None:
        configure_agent_harness_with_provider(env, provider, harness_type="openai-agents-sdk")
    else:
        auth = spec.executor.auth or _load_global_auth()
        if isinstance(auth, ApiKeyAuth):
            env["HARNESS_OPENAI_AGENTS_API_KEY"] = auth.api_key
            if auth.base_url:
                env["HARNESS_OPENAI_AGENTS_GATEWAY_BASE_URL"] = auth.base_url

    # An explicit spec choice takes precedence over the provider's wire API.
    use_responses = spec.executor.config.get("use_responses")
    if use_responses is not None:
        env["HARNESS_OPENAI_AGENTS_USE_RESPONSES"] = (
            "true" if _config_flag_is_true(use_responses) else "false"
        )
    return env


def _validate_fixed_endpoint_auth(spec: AgentSpec, harness: str) -> None:
    """Reject unsupported routing before reading any stored or ambient credentials."""
    auth = spec.executor.auth
    if auth is None:
        return
    if not isinstance(auth, ApiKeyAuth) or auth.base_url is not None:
        hint = (
            " Configure GitHub Enterprise with copilot.github_host."
            if harness == "copilot"
            else ""
        )
        raise TriuneError(
            f"The {harness} SDK does not support a generic provider or executor.auth.base_url. "
            f"Use a direct key issued for this SDK or omit executor.auth.{hint}",
            code=ErrorCode.INVALID_INPUT,
        )
    if not auth.api_key.strip():
        raise TriuneError(
            f"The {harness} SDK requires a nonempty API key when executor.auth is set.",
            code=ErrorCode.INVALID_INPUT,
        )


def _build_cursor_spawn_env(
    spec: AgentSpec,
    *,
    cwd: Path | None = None,
    workdir: Path | None = None,
) -> dict[str, str]:
    """
    Build the ``HARNESS_CURSOR_*`` env-var dict the cursor harness wrap reads.

    The Cursor SDK uses its own backend and has no custom endpoint override.

    Auth: an explicit ``executor.auth: {type: api_key, api_key: ...}`` is
    forwarded as ``HARNESS_CURSOR_API_KEY`` (the cursor harness passes it to the
    Cursor SDK as its ``api_key``). When the spec declares no auth at all, a
    ``CURSOR_API_KEY`` registered once via ``triune setup`` (the dedicated
    ``cursor:`` config block — see :mod:`triune.onboarding.cursor_auth`) is
    used instead, so a user need not export it in every shell. With neither, the
    harness falls back to an inherited ``CURSOR_API_KEY``.

    Model precedence is executor.model, cursor.model, then the global model.

    :param spec: The agent spec.
    :param workdir: The bundle's on-disk path, threaded as
        ``HARNESS_CURSOR_BUNDLE_DIR``.
    :returns: A dict of env-var overrides for
        :meth:`HarnessProcessManager.get_client(env=...)`.
    """
    _validate_fixed_endpoint_auth(spec, "cursor")
    env: dict[str, str] = {}
    model = _resolve_spec_model(spec)
    if model is None:
        # The model picker can leave executor.model unset.
        # without a fallback the Cursor SDK defaults to auto-smart, which many
        # API keys reject. Prefer cursor.model, then global model.
        cfg = load_config()
        cursor_block = cfg.get("cursor")
        if isinstance(cursor_block, dict):
            cursor_model = cursor_block.get("model")
            if isinstance(cursor_model, str) and cursor_model.strip():
                model = cursor_model.strip()
        if model is None:
            global_model = cfg.get("model")
            if isinstance(global_model, str) and global_model.strip():
                model = global_model.strip()
    if model is not None:
        env["HARNESS_CURSOR_MODEL"] = model
    # Session workspace (the selected working folder), not the bundle workdir.
    # Without this the cursor subprocess inherits the runner's launch cwd — see
    # ``HARNESS_CURSOR_CWD`` in ``triune/inner/cursor_harness.py``.
    if cwd is not None:
        env["HARNESS_CURSOR_CWD"] = str(cwd)
    # Auth precedence: an explicit api-key auth on the spec wins; with NO spec
    # auth at all, fall back to a CURSOR_API_KEY registered once via
    # ``triune setup`` (the dedicated ``cursor:`` config block), else an
    # ambient CURSOR_API_KEY.
    if isinstance(spec.executor.auth, ApiKeyAuth):
        env["HARNESS_CURSOR_API_KEY"] = spec.executor.auth.api_key
    elif spec.executor.auth is None:
        # Imported lazily — the onboarding layer pulls in the secret store /
        # keyring, which the hot spawn-env path shouldn't import eagerly.
        from triune.onboarding.cursor_auth import resolve_cursor_api_key

        stored_key = resolve_cursor_api_key()
        if stored_key:
            env["HARNESS_CURSOR_API_KEY"] = stored_key
        else:
            ambient_key = os.environ.get("CURSOR_API_KEY")
            if ambient_key and ambient_key.strip():
                env["HARNESS_CURSOR_API_KEY"] = ambient_key.strip()
    # Always set so the wrap doesn't fall back to ``"all"`` and override an
    # explicit ``skills: none`` from the spec (parity with the peer builders).
    env["HARNESS_CURSOR_SKILLS_FILTER"] = json.dumps(spec.skills_filter)
    if spec.name:
        env["HARNESS_CURSOR_AGENT_NAME"] = spec.name
    if workdir is not None:
        env["HARNESS_CURSOR_BUNDLE_DIR"] = str(workdir)
    os_env_payload = _serialize_os_env(spec.os_env)
    if os_env_payload is not None:
        env["HARNESS_CURSOR_OS_ENV"] = os_env_payload
    # Permission stance for native-tool elicitation. Default ``auto`` (set by
    # the harness wrap when unset) skips ApprovalCards for headless workers.
    permission_mode = spec.executor.config.get("permission_mode")
    if permission_mode is not None:
        env["HARNESS_CURSOR_PERMISSION_MODE"] = str(permission_mode)
    return env


def _build_kimi_spawn_env(
    spec: AgentSpec,
    *,
    cwd: Path | None = None,
) -> dict[str, str]:
    """Build the env-var dict the kimi harness wrap reads.

    Maps ``spec.executor`` fields → the ``HARNESS_KIMI_*`` env vars
    defined in :mod:`triune.inner.kimi_harness`.

    The upstream Kimi Code CLI has no per-spawn provider override flag
    (no ``--config-file`` / ``--mcp-config-file``), so this builder
    only threads the model, working directory, and ``os_env`` sandbox
    spec. Provider routing for kimi lives in ``~/.kimi-code/config.toml``
    and is managed out-of-band via ``kimi provider add``. Unlike the
    sibling builders, ``_build_kimi_spawn_env`` never calls
    :func:`configure_agent_harness_with_provider` (there is no env-var
    surface to translate a provider into), so the rejection of declared
    auth has to live here: a spec that declares an explicit
    provider or api_key auth raises directly so the user
    understands why their auth didn't take effect rather than silently
    routing through whatever default kimi already had.

    :param spec: The agent spec.
    :param cwd: Runtime working directory for the kimi subprocess — the
        session workspace (the folder the user launched in), NOT the agent
        bundle dir. Threaded as ``HARNESS_KIMI_CWD`` so kimi's tools operate on
        the user's project rather than the /tmp bundle (upstream kimi has no
        ``--work-dir`` flag, so the subprocess ``cwd=`` is the only lever).
        When unset, the harness wrap falls back to ``TRIUNE_RUNNER_WORKSPACE``.
        Mirrors :func:`_build_pi_spawn_env`'s ``cwd`` handling.
    :returns: A dict of env-var overrides.
    :raises TriuneError: If the spec declares ``executor.auth`` —
        upstream kimi has no per-spawn provider override, so the
        declared auth cannot be honored and we fail loud rather than
        launch against an unrelated ambient provider.
    """
    if spec.executor.auth is not None:
        raise TriuneError(
            "The 'kimi' harness does not support per-invocation provider / "
            "auth injection: upstream kimi has no per-spawn config override "
            "(no ``--config-file`` / ``--mcp-config-file``). Remove "
            "``executor.auth`` from the spec and configure the provider once "
            "via `kimi provider add` in $KIMI_CODE_HOME/config.toml (default "
            "~/.kimi-code/config.toml), then pin the "
            "resulting model id in the agent spec. Triune-side provider "
            "injection is a deferred follow-up.",
            code=ErrorCode.INVALID_INPUT,
        )
    env: dict[str, str] = {}
    model = _resolve_spec_model(spec)
    if model is not None:
        env["HARNESS_KIMI_MODEL"] = model
    if cwd is not None:
        env["HARNESS_KIMI_CWD"] = str(cwd)
    os_env_payload = _serialize_os_env(spec.os_env)
    if os_env_payload is not None:
        env["HARNESS_KIMI_OS_ENV"] = os_env_payload
    _apply_harness_path_override(env, "kimi")
    return env


def _build_hermes_spawn_env(
    spec: AgentSpec,
    *,
    cwd: Path | None = None,
    workdir: Path | None = None,
) -> dict[str, str]:
    """Build the env-var dict the hermes harness wrap reads.

    Maps ``spec.executor`` fields → the ``HARNESS_HERMES_*`` env vars defined
    in :mod:`triune.inner.hermes_harness`. Hermes owns its own file-based
    auth (``hermes setup`` / ``hermes model``, credentials under its
    ``HERMES_HOME``), so — like :func:`_build_kimi_spawn_env` — this threads
    only the model, working directory, skills filter, and ``os_env`` sandbox
    spec; there is no gateway/provider env surface to configure.

    A hermes session with no spawn env is not inert: the wrap falls back to
    ``sandbox=none`` and the runner-wide launch directory, so the sandbox and
    workspace a session selected have to be threaded here to take effect.

    :param spec: The agent spec.
    :param cwd: Runtime working directory for the hermes subprocess — the
        session workspace, NOT the agent bundle dir. Threaded as
        ``HARNESS_HERMES_CWD``; when unset the wrap falls back to
        ``TRIUNE_RUNNER_WORKSPACE``.
    :param workdir: The bundle's on-disk path. Accepted for signature parity
        with the sibling builders but not threaded: ``HARNESS_HERMES_BUNDLE_DIR``
        is reserved (there is no ``hermes chat`` flag for it yet), so the wrap
        would read a value it cannot pass on.
    :returns: A dict of env-var overrides.
    """
    env: dict[str, str] = {}
    model = _resolve_spec_model(spec)
    if model is not None:
        env["HARNESS_HERMES_MODEL"] = model
    if cwd is not None:
        env["HARNESS_HERMES_CWD"] = str(cwd)
    # Always set so the wrap doesn't fall back to "all" and override an
    # explicit ``skills: none`` from the spec. Hermes turns this into its
    # ``-s`` / ``--ignore-rules`` argv (see hermes_executor._build_args).
    env["HARNESS_HERMES_SKILLS_FILTER"] = json.dumps(spec.skills_filter)
    os_env_payload = _serialize_os_env(spec.os_env)
    if os_env_payload is not None:
        env["HARNESS_HERMES_OS_ENV"] = os_env_payload
    _apply_harness_path_override(env, "hermes")
    return env


def _build_antigravity_spawn_env(spec: AgentSpec) -> dict[str, str]:
    """
    Map ``spec.executor`` fields → the ``HARNESS_ANTIGRAVITY_*`` env vars the
    antigravity harness wrap reads.

    Antigravity supports a direct Gemini API key or Vertex AI.
    API-key resolution (first wins): (1) spec ``executor.auth`` api_key; (2) the
    dedicated ``antigravity:`` config block from ``triune setup``; (3) an
    ambient ``GEMINI_API_KEY`` / ``ANTIGRAVITY_API_KEY``. The legacy global
    ``auth:`` block is deliberately NOT consulted: it carries the OpenAI/gateway
    key the other SDK harnesses inherit (an ``sk-…`` key), which the Gemini-native
    SDK can't use — adopting it would guarantee an auth failure / mis-billing and
    shadow the user's ambient ``GEMINI_API_KEY``. The SDK cannot honor a
    ``base_url`` override. Vertex AI is opt-in via ``executor.config``
    vertex/project/location, independent of the key path.

    Model: ``executor.model`` wins. When unset, ``antigravity.model`` from
    config is threaded so brain-picker sessions do not inherit an unintended
    SDK default.

    :param spec: The agent spec.
    :returns: Env-var overrides; may be empty (the wrap then uses the SDK's
        ambient creds and default model).
    """
    _validate_fixed_endpoint_auth(spec, "antigravity")
    env: dict[str, str] = {}
    model = _resolve_spec_model(spec)
    if model is None:
        # Brain-picker sessions often omit executor.model; honor antigravity.model
        # from config so the SDK does not pick an unintended provider default.
        agy_block = load_config().get("antigravity")
        if isinstance(agy_block, dict):
            agy_model = agy_block.get("model")
            if isinstance(agy_model, str) and agy_model.strip():
                model = agy_model.strip()
    if model is not None:
        env["HARNESS_ANTIGRAVITY_MODEL"] = model

    spec_auth = spec.executor.auth
    # Spec api-key wins; with no spec auth, fall back to the dedicated
    # ``antigravity:`` block, then an ambient Gemini key (see docstring). The
    # global ``auth:`` block is intentionally NOT consulted — it holds the
    # OpenAI/gateway key the SDK can't use. A non-api-key auth never adopts a key.
    if isinstance(spec_auth, ApiKeyAuth):
        env["HARNESS_ANTIGRAVITY_API_KEY"] = spec_auth.api_key
    elif spec_auth is None:
        # Lazy import — the onboarding layer pulls in the secret store / keyring.
        from triune.onboarding.antigravity_auth import (
            ANTIGRAVITY_ENV_VARS,
            resolve_antigravity_api_key,
        )

        stored_key = resolve_antigravity_api_key()
        if stored_key is not None:
            env["HARNESS_ANTIGRAVITY_API_KEY"] = stored_key
        else:
            for _env_var in ANTIGRAVITY_ENV_VARS:
                if os.environ.get(_env_var):
                    env["HARNESS_ANTIGRAVITY_API_KEY"] = os.environ[_env_var]
                    break

    # Vertex AI: opt-in via executor.config (authenticated by GCP ADC).
    config = spec.executor.config
    if config.get("vertex"):
        env["HARNESS_ANTIGRAVITY_VERTEX"] = "1"
        project = config.get("project")
        if project:
            env["HARNESS_ANTIGRAVITY_PROJECT"] = str(project)
        location = config.get("location")
        if location:
            env["HARNESS_ANTIGRAVITY_LOCATION"] = str(location)

    return env


def _build_copilot_spawn_env(
    spec: AgentSpec,
    *,
    cwd: Path | None = None,
    workdir: Path | None = None,
) -> dict[str, str]:
    """
    Build the ``HARNESS_COPILOT_*`` env-var dict the copilot harness wrap reads.

    Maps spec.executor fields → the ``HARNESS_COPILOT_*`` env vars defined in
    ``triune/inner/copilot_harness.py``. GitHub Copilot uses its own backend.

    Auth: an explicit ``executor.auth: {type: api_key, api_key: ...}`` carries
    the GitHub token, forwarded as ``HARNESS_COPILOT_GITHUB_TOKEN`` (the copilot
    harness passes it to the SDK as its ``github_token``). When the spec declares
    no auth at all, a GitHub token registered once via ``triune setup`` (the
    dedicated ``copilot:`` config block — see
    :mod:`triune.onboarding.copilot_auth`) is used instead, so a user need not
    export it in every shell. With neither, the harness falls back to an
    inherited ``COPILOT_GITHUB_TOKEN`` / ``GH_TOKEN`` / ``GITHUB_TOKEN``.

    :param spec: The agent spec.
    :param workdir: The bundle's on-disk path, threaded as
        ``HARNESS_COPILOT_BUNDLE_DIR``.
    :returns: A dict of env-var overrides for
        :meth:`HarnessProcessManager.get_client(env=...)`.
    """
    _validate_fixed_endpoint_auth(spec, "copilot")
    env: dict[str, str] = {}
    model = _resolve_spec_model(spec)
    if model is not None:
        env["HARNESS_COPILOT_MODEL"] = model
    # Session workspace (the selected working folder), not the bundle workdir.
    # Without this the copilot subprocess inherits the runner's launch cwd — see
    # ``HARNESS_COPILOT_CWD`` in ``triune/inner/copilot_harness.py``.
    if cwd is not None:
        env["HARNESS_COPILOT_CWD"] = str(cwd)
    # Auth precedence: an explicit api-key auth on the spec wins (its ``api_key``
    # is the GitHub token); with NO spec auth at all, fall back to a token
    # registered once via ``triune setup`` (the dedicated ``copilot:`` config
    # block), else an ambient ``COPILOT_GITHUB_TOKEN`` / ``GH_TOKEN`` /
    # ``GITHUB_TOKEN``.
    if isinstance(spec.executor.auth, ApiKeyAuth):
        env["HARNESS_COPILOT_GITHUB_TOKEN"] = spec.executor.auth.api_key
    elif spec.executor.auth is None:
        # Imported lazily — the onboarding layer pulls in the secret store /
        # keyring, which the hot spawn-env path shouldn't import eagerly.
        from triune.onboarding.copilot_auth import (
            COPILOT_TOKEN_ENV_VARS,
            resolve_copilot_github_token,
        )

        stored_token = resolve_copilot_github_token()
        if stored_token is not None:
            env["HARNESS_COPILOT_GITHUB_TOKEN"] = stored_token
        else:
            for _env_var in COPILOT_TOKEN_ENV_VARS:
                if os.environ.get(_env_var):
                    env["HARNESS_COPILOT_GITHUB_TOKEN"] = os.environ[_env_var]
                    break
            # No token anywhere: leave it unset so the harness falls back to the
            # ``gh`` CLI login itself (it may run on a different host than the
            # runner, where a different ``gh`` session applies).
    # GitHub Enterprise hostname, when configured — auth and API calls must
    # target the user's own host rather than github.com.
    from triune.onboarding.copilot_auth import copilot_github_host

    copilot_host = copilot_github_host()
    if copilot_host is not None:
        env["HARNESS_COPILOT_GITHUB_HOST"] = copilot_host
    # Always set so the wrap doesn't fall back to ``"all"`` and override an
    # explicit ``skills: none`` from the spec (parity with the peer builders).
    env["HARNESS_COPILOT_SKILLS_FILTER"] = json.dumps(spec.skills_filter)
    if spec.name:
        env["HARNESS_COPILOT_AGENT_NAME"] = spec.name
    if workdir is not None:
        env["HARNESS_COPILOT_BUNDLE_DIR"] = str(workdir)
    os_env_payload = _serialize_os_env(spec.os_env)
    if os_env_payload is not None:
        env["HARNESS_COPILOT_OS_ENV"] = os_env_payload
    return env


def _serialize_os_env(value: OSEnvSpec | None) -> str | None:
    """Encode an OS environment for harness subprocesses."""

    if value is None:
        return None
    from triune.inner.os_env_serialization import encode_os_env_spec

    return json.dumps(encode_os_env_spec(value))


def _serialize_retry_policy(value: RetryPolicy | None) -> str | None:
    """
    Encode a :class:`RetryPolicy` for the wrap's env-var input.

    Phase 1f of ``designs/RETRY_ACROSS_HARNESSES.md``: the spec's
    ``LLMConfig.retry`` must take effect inside the CLI-harness
    subprocess. Serializing the whole policy as one JSON env var
    keeps the wire format compact (~150 bytes) and lets the
    harness round-trip via :func:`json.loads` →
    ``RetryPolicy(**dict)``. JSON over a flat fan-out of
    ``HARNESS_*_RETRY_MAX_RETRIES`` / ``..._BACKOFF_BASE_S`` /
    etc. because (a) ``RetryPolicy`` has 6 fields including a
    tuple, and a flat fan-out would multiply boilerplate at
    every wrap; (b) future field additions stay
    backwards-compatible — older wraps just ignore unknown
    keys via the ``__init__`` filter below.

    Returns ``None`` when the policy matches
    ``RetryPolicy()`` defaults so the env var is omitted —
    saves the harness wrap an unnecessary parse step on the
    common path.

    :param value: ``llm_config.retry`` — a :class:`RetryPolicy`
        or ``None``. ``None`` and ``RetryPolicy()`` (defaults)
        both produce ``None`` so the wrap falls back to the
        same baked-in default.
    :returns: JSON string encoding the policy's fields, or
        ``None`` when *value* is ``None`` or matches the
        defaults.
    """
    import dataclasses
    import json

    if value is None or value == RetryPolicy():
        return None
    payload = dataclasses.asdict(value)
    # ``retryable_status_codes`` is a tuple in the dataclass;
    # ``asdict`` converts it to a list. JSON has no tuple type —
    # the harness side reconstructs the tuple in
    # ``_deserialize_retry_policy``.
    return json.dumps(payload)


def _resolve_retry_policy(spec: AgentSpec) -> RetryPolicy | None:
    """
    Read the retry policy off a spec.

    Used by the per-harness ``_build_*_spawn_env`` builders to
    decide whether to thread a ``HARNESS_*_RETRY_POLICY`` env
    var through to the subprocess. Returns ``None`` when the
    spec has no ``llm`` block (e.g. a CLI-harness spec where
    the retry policy is implicit) so the harness wrap falls
    back to its baked-in :class:`RetryPolicy()` default.

    :param spec: The agent spec.
    :returns: ``spec.llm.retry`` if set; ``None`` otherwise.
    """
    if spec.llm is None:
        return None
    return spec.llm.retry


# ── Responses API helpers ─────────────────────────────────


def _apply_request_model_override(
    llm_config: LLMConfig,
    model_override: str | None,
) -> LLMConfig:
    """
    Substitute the per-request LLM model into the agent's LLM config.

    The override is also stashed in ``extra["model_override"]`` so the
    harness path can forward it to the subprocess — the harness body's
    ``model`` field carries the agent name, distinct from the LLM
    model. Returns a new :class:`LLMConfig`; original is not mutated.

    :param llm_config: The agent spec's LLM config (already merged
        with any per-request reasoning override).
    :param model_override: Per-request LLM model identifier, e.g.
        ``"claude-sonnet-4-6"``, or ``None`` to pass
        ``llm_config`` through unchanged.
    :returns: A (possibly new) :class:`LLMConfig`.
    """
    if model_override is None:
        return llm_config
    merged_extra = {**llm_config.extra, "model_override": model_override}
    return LLMConfig(
        model=model_override,
        extra=merged_extra,
        connection=llm_config.connection,
        request_timeout=llm_config.request_timeout,
        retry=llm_config.retry,
    )


# ── Checkpointed steps ───────────────────────────────────


# ── Executor @step wrapper ────────────────────────────────


# Maps executor reasoning event_type to SSE event type string.


# ── Executor turn → response dict bridge ──────────────────


def _prepare_messages(
    spec: AgentSpec,
    llm_config: LLMConfig,
    history: list[ConversationItem],
    instructions: str | None,
    tool_schemas: list[dict[str, Any]],
    compaction_state: _CompactionState,
    content_cache: dict[str, str] | None,
    *,
    conversation_id: str | None = None,
) -> tuple[str, list[dict[str, Any]], int]:
    """
    Build system instructions and Responses API input items.

    Resolves content references and counts system token budget.
    Extracted from ``_call_llm_maybe_compact`` for reuse by the
    executor path.

    :param spec: The parsed AgentSpec.
    :param llm_config: LLM configuration.
    :param history: Conversation history as persisted items.
    :param instructions: Optional per-request instructions.
    :param tool_schemas: OpenAI-format tool schemas.
    :param compaction_state: Per-execution compaction state.
    :param content_cache: Per-task content reference cache.
    :param conversation_id: Optional owning conversation/session id
        used to verify session-scoped file ownership.
    :returns: Tuple of (system_instructions, messages, sys_tokens).
    """
    # Compaction has no captured server URL; omit CLI attachment commands.
    sys_instructions = build_instructions(
        spec, instructions, tool_schemas, session_id=conversation_id
    )
    file_store = get_file_store()
    artifact_store = get_artifact_store()
    resolved = history
    if file_store is not None and artifact_store is not None:
        resolved = resolve_content_references(
            history,
            file_store,
            artifact_store,
            content_cache,
            session_id=conversation_id,
            recover_missing_attachments=True,
        )
    messages = history_to_input_items(resolved, preserve_framework_notices=True)
    sys_tokens = count_tokens(
        [{"role": "system", "content": sys_instructions}],
        compaction_state.model,
    )
    return sys_instructions, messages, sys_tokens


# ── Output helpers ────────────────────────────────────────


# ── Pagination helper ─────────────────────────────────────


@restart_on_stale_cursor
def fetch_all_items(
    conv_store: ConversationStore,
    conversation_id: str,
    after: str | None = None,
) -> list[ConversationItem]:
    """
    Fetch all conversation items starting after the given
    cursor, paginating through every page until ``has_more``
    is ``False``. An item cursor invalidated mid-walk restarts
    the walk (via :func:`restart_on_stale_cursor`) instead of
    silently dropping the remaining items.

    The restart only recovers a cursor this function derived
    itself. A caller-supplied ``after`` that is already gone
    would be re-issued unchanged by every attempt, so it
    raises — the caller decides what a missing anchor means
    for its own read.

    :param conv_store: The ConversationStore to query.
    :param conversation_id: The conversation to fetch items
        from, e.g. ``"conv_abc123"``.
    :param after: Cursor item ID to start after, or ``None``
        to fetch from the beginning.
    :returns: All items in chronological order after the
        cursor.
    :raises StaleCursorError: If ``after`` names an item that
        no longer exists.
    """
    all_items: list[ConversationItem] = []
    cursor = after
    while True:
        page = conv_store.list_items(conversation_id, after=cursor)
        all_items.extend(page.data)
        if not page.has_more:
            break
        # Advance cursor to the last item of this page
        cursor = page.last_id
    return all_items


# ── Extracted helpers ─────────────────────────────────────


def _strip_mcp_tool_prefix(name: str) -> str:
    """Strip ``mcp__<server>__`` prefix from *name*; preserve bare ``__``."""
    if name.startswith("mcp__"):
        parts = name.split("__", 2)
        if len(parts) == 3:
            return parts[2]
    return name


# ─── Async tool dispatch ───────────────────────────────────


@dataclass
class _AsyncToolHandle:
    """
    Handle returned to the LLM when an async tool is dispatched.

    Replaces the inline tool result string from a sync invocation.
    The LLM gets back a structured task handle and waits for
    auto-delivery (D7/G12); explicit polling was dropped per
    design step 11.

    :param task_id: The newly created task's ID, e.g.
        ``"tsk_async_xyz"``. Identical to the
        the dispatching task's id (G56).
    :param tool_name: The dispatched tool's name, included in the
        handle so the LLM can correlate the handle to its own
        tool_calls field.
    :param status: Always ``"in_progress"`` at handle-creation
        time — terminal status arrives via the
        ``async_work_complete`` signal.
    :param message: A self-explanatory instruction for the LLM
        (G12). Names the task_id explicitly so the LLM can
        copy-paste it into ``sys_cancel_task`` if it wants
        to abort.
    """

    task_id: str
    tool_name: str
    status: str
    message: str

    def to_handle_json(self) -> str:
        """
        Serialize the handle as JSON for the tool-call return path.

        The runner contract returns strings, so the handle ships
        as a JSON-encoded dict. The LLM treats the result like
        any other tool output.

        :returns: JSON string with ``task_id``, ``tool_name``,
            ``status``, and ``message`` keys.
        """
        return json.dumps(
            {
                "task_id": self.task_id,
                "tool_name": self.tool_name,
                "status": self.status,
                "message": self.message,
            }
        )


def _async_handle_message(task_id: str, tool_name: str) -> str:
    """
    Build the LLM-facing instruction text on a fresh async handle.

    Every word here is load-bearing — the message is the LLM's
    only signal that the result is NOT in this string. Without
    "asynchronous" + "auto-deliver" + the literal task_id, the
    LLM tends to either treat the handle as the result and
    hallucinate completion, or repeatedly poll for status.

    :param task_id: The async task's ID, included verbatim so
        the LLM can pass it to ``sys_cancel_task`` if it wants
        to abort.
    :param tool_name: The dispatched tool's name.
    :returns: A compact instruction string.
    """
    return (
        f"Tool {tool_name!r} dispatched asynchronously. "
        f"The result will be auto-delivered as a system message "
        f"when ready. To abort, call sys_cancel_task with "
        f"task_id={task_id!r}."
    )


# ── Phase 6: TOOL_CALL / TOOL_RESULT / OUTPUT enforcement ───


# Builtin tools that dispatch a sub-agent by its declared
# ``tools.agents`` name. Listed here so the TOOL_CALL enforcement
# site can narrow ``tool_name`` to the sub-agent's declared name
# for ``match_tools`` matching — YAML authors think of a sub-agent
# as a tool named after its ``tools.agents`` entry, not as a call
# to the generic spawn / send builtin. Names come from the tool
# classes' ``.name()`` classmethods so a rename in one of them
# can't silently desync this constant.


def _find_latest_compaction_item(
    conv_store: ConversationStore,
    conversation_id: str,
) -> ConversationItem | None:
    """
    Return the most recently appended compaction item for a
    conversation, or ``None`` if none exists.

    Uses a descending ``limit=1`` query so only one row is read
    regardless of total conversation length.

    :param conv_store: The ConversationStore to query.
    :param conversation_id: The conversation to search,
        e.g. ``"conv_abc123"``.
    :returns: The latest compaction item, or ``None``.
    """
    page = conv_store.list_items(
        conversation_id,
        type="compaction",
        order="desc",
        limit=1,
    )
    return page.data[0] if page.data else None


@dataclass(frozen=True)
class _LoadedHistory:
    """
    Result of :func:`_load_initial_history`.

    Bundles the conversation items with metadata about the latest
    compaction so callers can make decisions (e.g. seed invalidation)
    without re-querying the store.

    :param items: History items ready for prompt construction.
        May begin with a synthetic summary pair from
        :func:`compaction_to_history_items`.
    :param last_compaction_created_at: ``created_at`` of the latest
        compaction item used as a history cursor, or ``None`` when
        no valid compaction item exists.
    """

    items: list[ConversationItem]
    last_compaction_created_at: int | None = None


def _load_initial_history(
    conv_store: ConversationStore,
    conversation_id: str,
) -> _LoadedHistory:
    """
    Load the conversation history for the start of an execution.

    When a compaction item exists, only the items AFTER the
    summary's coverage boundary are loaded — the synthetic
    summary pair replaces the older items the LLM does not need
    to see verbatim. This bounds the load to O(items since last
    compaction), not O(total conversation length).

    When no compaction item exists, the full conversation is
    loaded (existing behaviour).

    :param conv_store: The ConversationStore to query.
    :param conversation_id: The conversation to load,
        e.g. ``"conv_abc123"``.
    :returns: A :class:`_LoadedHistory` with items ready for
        prompt construction and the latest compaction timestamp.
    """
    compaction_item = _find_latest_compaction_item(conv_store, conversation_id)
    if compaction_item is None:
        return _LoadedHistory(
            items=[
                item
                for item in fetch_all_items(conv_store, conversation_id)
                if item.type not in NON_CONTENT_ITEM_TYPES
            ]
        )
    assert isinstance(compaction_item.data, CompactionData)
    # Validate the compaction item before trusting it as a cursor.
    # A broken item (empty summary, missing/bogus last_item_id) would
    # make the after= query return nothing, leaving history as just
    # the empty synthetic pair — the Triune thinks context is ~0 tokens
    # and never triggers compaction while the executor's real context
    # keeps growing.
    last_id = compaction_item.data.last_item_id
    if not compaction_item.data.summary or not last_id or last_id.startswith("synthetic_"):
        _logger.warning(
            "Ignoring broken compaction item %s for %s: empty summary or bogus last_item_id=%r",
            compaction_item.id,
            conversation_id,
            last_id,
        )
        return _LoadedHistory(
            items=[
                item
                for item in fetch_all_items(conv_store, conversation_id)
                if item.type not in NON_CONTENT_ITEM_TYPES
            ]
        )
    # Load after last_item_id, NOT after the compaction item itself.
    # The compaction item may be appended after additional output
    # items that the summary does not cover — using last_item_id
    # ensures those post-summary items are included.
    try:
        recent_items = fetch_all_items(
            conv_store,
            conversation_id,
            after=compaction_item.data.last_item_id,
        )
    except StaleCursorError:
        # The anchor was deleted, so "everything after it" is unrecoverable.
        # Reload the whole conversation, as a structurally broken compaction
        # item does above: a superset beats a prompt starved of history.
        _logger.warning(
            "Compaction anchor %r for %s no longer exists; loading full history",
            last_id,
            conversation_id,
        )
        return _LoadedHistory(
            items=[
                item
                for item in fetch_all_items(conv_store, conversation_id)
                if item.type not in NON_CONTENT_ITEM_TYPES
            ]
        )
    # Filter metadata items — they are not conversation content the
    # LLM should receive verbatim.
    content_items = [i for i in recent_items if i.type not in NON_CONTENT_ITEM_TYPES]
    return _LoadedHistory(
        items=compaction_to_history_items(compaction_item) + content_items,
        last_compaction_created_at=compaction_item.created_at,
    )


async def compact_conversation_now(
    *,
    task_id: str,
    conversation_id: str,
    spec: AgentSpec,
    llm_config: LLMConfig,
    instructions: str | None = None,
    tool_schemas: list[dict[str, Any]] | None = None,
    model_override: str | None = None,
    preserve_recent_window: int | None = None,
) -> CompactionResult:
    """
    Force a compaction pass for an existing conversation.

    This is the runtime entry point used by the sessions ``/compact``
    control event. It builds the same prompt input that a normal agent
    iteration would use, runs compaction with ``force=True`` so Layer 2
    summarisation is attempted even below the automatic threshold, and
    persists a compaction item when a summary is produced.

    :param task_id: Synthetic response id for this compaction operation.
    :param conversation_id: Conversation/session id to compact.
    :param spec: Agent spec bound to the conversation.
    :param llm_config: Effective LLM config used for summarisation.
    :param instructions: Optional per-request instructions.
    :param tool_schemas: Tool schemas to include in system-token budget.
    :param model_override: Optional model override. Applied to
        ``llm_config`` before counting and summarising.
    :param preserve_recent_window: Override for how many recent LLM
        response groups to keep verbatim. ``/compact`` passes ``1``;
        this is mapped to the compaction helper's inclusive boundary
        semantics below so the explicit command reduces context immediately.
        ``None`` uses the agent's configured compaction policy.
    :returns: The :class:`CompactionResult` returned by
        :func:`triune.runtime.compaction.compact`.
    """
    conv_store = get_conversation_store()
    loaded = _load_initial_history(conv_store, conversation_id)
    history = loaded.items
    if not history:
        return CompactionResult(messages=[], summary_metadata=None)

    effective_llm_config = _apply_request_model_override(llm_config, model_override)
    effective_llm_config = _route_bare_model_for_compaction(effective_llm_config)
    compaction_config = spec.compaction
    if preserve_recent_window is not None:
        # The compaction helper's boundary is inclusive: recent_window=1
        # protects the latest assistant/function-call boundary itself, which
        # often means preserving the entire final turn. For explicit /compact,
        # use 0 to summarize through the latest completed item while still
        # keeping the command opt-in/user-driven.
        from triune.spec.types import CompactionConfig

        trigger_threshold = compaction_config.trigger_threshold if compaction_config else 0.8
        compaction_config = CompactionConfig(
            trigger_threshold=trigger_threshold,
            recent_window=max(preserve_recent_window - 1, 0),
        )
    compaction_state = _CompactionState(
        context_window=None,
        last_summary=None,
        config=compaction_config,
        model=effective_llm_config.model,
        connection=effective_llm_config.connection,
        conversation_id=conversation_id,
    )
    _sys_instructions, messages, sys_tokens = _prepare_messages(
        spec,
        effective_llm_config,
        history,
        instructions,
        tool_schemas or [],
        compaction_state,
        content_cache={},
        conversation_id=conversation_id,
    )
    from triune.llms.context_window import get_model_context_window

    context_window = get_model_context_window(effective_llm_config.model)
    result = await compact(
        messages,
        history,
        config=compaction_state.config,
        context_window=context_window,
        system_token_budget=sys_tokens,
        model=compaction_state.model,
        task_id=task_id,
        llm_client=_get_llm_client(),
        connection=compaction_state.connection,
        runner_client=_get_runner_client_for_compaction(conversation_id),
        force=True,
        fail_on_summary_error=True,
        conversation_id=conversation_id,
    )
    if result.summary_metadata is None:
        raise TriuneError(
            "Compaction did not produce a persisted summary. The conversation was "
            "left unchanged; check server logs for the summarization failure.",
            code=ErrorCode.INTERNAL_ERROR,
        )
    _maybe_persist_compaction_item(
        result.summary_metadata,
        task_id,
        conversation_id,
        conv_store,
    )
    return result


def _route_bare_model_for_compaction(llm_config: LLMConfig) -> LLMConfig:
    """
    Route bare Claude models through Anthropic for the generic compaction client.

    :param llm_config: Effective LLM config for the session.
    :returns: ``llm_config`` unchanged, or a copy with a provider-prefixed model.
    """
    model = llm_config.model
    if "/" in model:
        # Already provider-prefixed (e.g. "anthropic/claude-…") — trust it.
        return llm_config
    if model.startswith("claude-"):
        # Bare Anthropic id (e.g. "claude-haiku-4-5-20251001") — route to
        # Anthropic instead of the prefix-less OpenAI default.
        return replace(llm_config, model=f"anthropic/{model}")
    return llm_config


def _maybe_persist_compaction_item(
    summary: SummaryMetadata,
    task_id: str,
    conversation_id: str,
    conv_store: ConversationStore,
) -> None:
    """
    Persist a compaction item for the current execution, unless one
    already exists (idempotent append for crash-recovery safety).

    The ``response_id`` on the item is the task ID, which is unique
    per execution. On replay the runner re-emits any pending tail —
    the check-before-write prevents a duplicate compaction item from
    being appended.

    :param summary: The :class:`SummaryMetadata` from Layer 2.
    :param task_id: The task identifier used as the item's
        ``response_id``, e.g. ``"task_abc123"``.
    :param conversation_id: The conversation to append to,
        e.g. ``"conv_abc123"``.
    :param conv_store: The ConversationStore to append to.
    """
    # Guard: never persist a broken compaction item. An empty summary
    # or a missing last_item_id would poison the history cursor so
    # _load_initial_history returns an empty history on every
    # subsequent turn — the executor keeps running on its internal
    # session while the Triune thinks context is near-zero and never
    # triggers compaction again.
    if (
        not summary.text
        or not summary.last_item_id
        or summary.last_item_id.startswith("synthetic_")
    ):
        _logger.warning(
            "Skipping compaction persist for task %s: empty summary "
            "or bogus last_item_id (text=%r, last_item_id=%r)",
            task_id,
            summary.text[:80] if summary.text else None,
            summary.last_item_id,
        )
        return
    existing = conv_store.list_items(
        conversation_id,
        type="compaction",
        order="desc",
        limit=1,
    )
    if existing.data and existing.data[0].response_id == task_id:
        # Already persisted — idempotent on crash recovery replay.
        return
    conv_store.append(
        conversation_id,
        [
            NewConversationItem(
                type="compaction",
                response_id=task_id,
                data=CompactionData(
                    summary=summary.text,
                    last_item_id=summary.last_item_id,
                    model=summary.model,
                    token_count=summary.token_count,
                ),
            )
        ],
    )


# ── await_tool_output implementation ───────────────────────


# ── The agent loop ────────────────────────────────────────


def _find_spec_by_name(
    spec: AgentSpec,
    name: str,
) -> AgentSpec | None:
    """
    Resolve a sub-agent spec by name within the parent spec tree.

    Recursively searches ``spec.sub_agents`` (names are validated unique
    across the tree, so at most one matches).

    The one exception is the built-in ``__web_researcher`` sub-agent that
    backs the ``web_fetch`` tool: ``WebFetchTool`` synthesizes its spec in
    memory and appends it to the parent's live ``sub_agents`` list, but
    that spec is never serialized into the parent's persisted bundle. A
    child ``__web_researcher`` session boots by re-parsing the bundle
    fresh (``runner/_entry.py`` spec resolver), so the researcher is
    absent from the re-parsed tree and a plain search returns ``None``.
    The root is never matched against itself, even when ``spec.name == name``.

    :param spec: The root agent spec to search under.
    :param name: The sub-agent name to find,
        e.g. ``"researcher"``.
    :returns: The matching sub-agent spec, the reconstructed
        ``__web_researcher`` spec when the parent declares ``web_fetch``
        and the name matches, or ``None`` otherwise.
    """
    found = _search_sub_agent_tree(spec, name)
    if found is not None:
        return found
    # Built-in web_fetch researcher: derived from its owner, never persisted
    # in the bundle, so reconstruct it on a resolve-miss rather than letting
    # callers fall back to the parent spec. Gated on some node in the tree
    # declaring the ``web_fetch`` builtin, the only reason the researcher
    # exists (``WebFetchTool.__init__`` appends it). The owner may be nested,
    # so reconstruct from the owner (root-first pre-order) — never the root —
    # to inherit the owner's LLM and sandbox/egress boundary. Imported lazily
    # to keep the tools layer off this module's import path.
    from triune.tools.builtins.web_fetch import (
        RESEARCHER_NAME,
        reconstruct_researcher_spec,
    )

    if name == RESEARCHER_NAME:
        return reconstruct_researcher_spec(spec)
    return None


def _search_sub_agent_tree(
    spec: AgentSpec,
    name: str,
) -> AgentSpec | None:
    """
    Recursively search ``spec.sub_agents`` for a sub-agent named ``name``.

    The pure tree search backing :func:`_find_spec_by_name`; kept separate
    so the ``__web_researcher`` reconstruction in that function fires once
    at the root rather than on every recursive frame.

    :param spec: The agent spec whose sub-tree to search.
    :param name: The sub-agent name to find.
    :returns: The matching sub-agent spec, or ``None`` if not found.
    """
    for sa in spec.sub_agents:
        if sa.name == name:
            return sa
        found = _search_sub_agent_tree(sa, name)
        if found is not None:
            return found
    return None
