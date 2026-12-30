# Modified for Triune.
"""Pi-specific model compatibility fallbacks absent from catalog metadata."""

from __future__ import annotations

import re
from contextlib import suppress
from typing import TYPE_CHECKING, NotRequired, TypedDict

from triune.models.claude_model_vocabulary import canonical_claude_id, normalized_model_id
from triune.models.model_fallbacks import (
    PI_ANTHROPIC_ADAPTIVE_THINKING,
    PI_ANTHROPIC_BUDGET_THINKING,
)
from triune.models.model_metadata import ModelCapability, ModelMetadata

if TYPE_CHECKING:
    from triune.models.model_catalog import ModelEntry


# Pi reads DeepSeek's reasoning_content channel only with reasoning enabled.
PI_REASONING_MODEL_FRAGMENTS: tuple[str, ...] = ("deepseek",)

# Claude models support extended thinking; reasoning:true enables Pi's controls.
# Adaptive versus budget-based thinking is configured per model.
PI_CLAUDE_THINKING_MODEL_FRAGMENTS: tuple[str, ...] = ("claude",)


class PiModelEntry(TypedDict):
    """One model as Pi's ``models.json`` declares it."""

    id: str
    input: NotRequired[list[str]]
    reasoning: NotRequired[bool]
    thinkingLevelMap: NotRequired[dict[str, str | None]]
    compat: NotRequired[dict[str, bool]]
    # Omitted when the catalog reports no limit; Pi then applies its own
    # defaults (128000 / 16384).
    contextWindow: NotRequired[int]
    maxTokens: NotRequired[int]


def pi_model_with_thinking_defaults(entry: PiModelEntry) -> PiModelEntry:
    """Fill Anthropic defaults, respecting explicit level maps and compatibility flags.

    Normalize known ID variants for matching only; preserve the provider's actual ID.
    """
    model = normalized_model_id(canonical_claude_id(entry["id"]) or entry["id"])
    model = re.sub(r"(?:-\d{8})?(?:-v\d+:\d+)?$", "", model)
    compat = entry.get("compat", {})
    for fallback, adaptive in (
        (PI_ANTHROPIC_ADAPTIVE_THINKING, True),
        (PI_ANTHROPIC_BUDGET_THINKING, False),
    ):
        if model in fallback.model_ids and "forceAdaptiveThinking" not in compat:
            entry = {
                **entry,
                "reasoning": True,
                "compat": {**compat, "forceAdaptiveThinking": adaptive},
            }
    return entry


def pi_model_is_reasoning(model_id: str) -> bool:
    """Return whether *model_id* needs Pi's ``reasoning: true`` model flag.

    :param model_id: A model id, e.g. ``"deepseek-v3"``.
    :returns: ``True`` when Pi must read the reasoning channel.
    """
    lower = model_id.lower()
    return any(fragment in lower for fragment in PI_REASONING_MODEL_FRAGMENTS)


def pi_model_entry_is_reasoning(model: ModelEntry) -> bool:
    """Whether a catalog entry needs Pi's ``reasoning`` flag: catalog capability or id floor."""
    return (
        model.metadata.supports(ModelCapability.REASONING) is True
        or pi_model_is_reasoning(model.id)
        or any(fragment in model.id.lower() for fragment in PI_CLAUDE_THINKING_MODEL_FRAGMENTS)
    )


def pi_model_json_entry(model: ModelEntry) -> PiModelEntry:
    """Translate normalized catalog metadata into Pi's ``models.json`` schema.

    Shared by every surface that renders a Pi ``models.json`` — the spawned
    harness in :mod:`triune.inner.pi_executor` and the interactive
    ``triune pi`` launch in :mod:`triune.harnesses.pi_native.credentials` — so both
    advertise the same limits and reasoning flag for the same model. Pi
    defaults an entry with no ``contextWindow``/``maxTokens`` to 128000/16384,
    which silently truncates the 1M-context gateway models, so limits are
    carried whenever the catalog reports them.

    :param model: A normalized catalog entry.
    :returns: A Pi model entry, e.g.
        ``{"id": ..., "input": ["text", "image"], "contextWindow": 1000000}``.
    """
    entry: PiModelEntry = {"id": model.id, "input": ["text", "image"]}
    if model.metadata.context_window is not None:
        entry["contextWindow"] = model.metadata.context_window
    if model.metadata.max_output_tokens is not None:
        entry["maxTokens"] = model.metadata.max_output_tokens
    if pi_model_entry_is_reasoning(model):
        entry["reasoning"] = True
    return entry


def pi_generic_model_json_entry(
    model_id: str,
    *,
    configured_context_window: int | None = None,
    configured_max_output_tokens: int | None = None,
) -> PiModelEntry:
    """Render a configured model with catalog capabilities and token limits.

    Native and SDK providers share the same metadata even when the user supplies
    both limits. Configured limits override catalog values; an unavailable
    catalog retains the model and Pi's defaults.
    """
    from triune.models.model_catalog import ModelEntry

    metadata = _pi_catalog_metadata(model_id)
    entry = pi_model_json_entry(ModelEntry(id=model_id, family="other", metadata=metadata))
    if configured_context_window is not None:
        entry["contextWindow"] = configured_context_window
    if configured_max_output_tokens is not None:
        entry["maxTokens"] = configured_max_output_tokens
    return entry


def _pi_catalog_metadata(model_id: str) -> ModelMetadata:
    """Resolve Pi metadata through shared alias lookup, accepting unambiguous fields."""
    from triune.onboarding.providers import find_catalog_models

    matches = []
    with suppress(OSError):
        matches = find_catalog_models(model_id)
    reasoning = {model.supports_reasoning for model in matches}
    contexts = {model.max_input_tokens for model in matches if model.max_input_tokens is not None}
    outputs = {model.max_output_tokens for model in matches if model.max_output_tokens is not None}
    return ModelMetadata(
        supported_capabilities=(
            frozenset({ModelCapability.REASONING}) if reasoning == {True} else frozenset()
        ),
        unsupported_capabilities=(
            frozenset({ModelCapability.REASONING}) if reasoning == {False} else frozenset()
        ),
        context_window=next(iter(contexts)) if len(contexts) == 1 else None,
        max_output_tokens=next(iter(outputs)) if len(outputs) == 1 else None,
    )
