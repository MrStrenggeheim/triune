"""Model compatibility and launch settings for explicitly selected harnesses."""

# Modified for Triune.

from __future__ import annotations

from dataclasses import dataclass


@dataclass(frozen=True)
class StaticModelFallback:
    """A release-curated model list with auditable ownership and provenance."""

    model_ids: tuple[str, ...]
    owner: str
    provenance: str
    discovery_gap: str


# Custom providers do not inherit Pi's built-in per-model compatibility flags.
# On Pi upgrades, refresh adaptive/budget entries from pi-ai/dist/providers/data/anthropic.json.
PI_ANTHROPIC_ADAPTIVE_THINKING = StaticModelFallback(
    model_ids=(
        "claude-opus-5-5",
        "claude-sonnet-5-5",
        "claude-fable-5-1",
        "claude-fable-5",
        "claude-opus-4-6",
        "claude-opus-4-7",
        "claude-opus-4-8",
        "claude-opus-5",
        "claude-sonnet-4-6",
        "claude-sonnet-5",
    ),
    owner="Pi model compatibility (triune.models.pi_model_compatibility)",
    provenance="Pi 1.0.4 Anthropic catalog forceAdaptiveThinking entries",
    discovery_gap="gateway model listings do not advertise adaptive versus budget thinking",
)


PI_ANTHROPIC_BUDGET_THINKING = StaticModelFallback(
    model_ids=("claude-haiku-4-5", "claude-opus-4-5", "claude-sonnet-4-5"),
    owner="Pi model compatibility (triune.models.pi_model_compatibility)",
    provenance="Pi 1.0.4 Anthropic catalog reasoning entries without forceAdaptiveThinking",
    discovery_gap="gateway model listings do not advertise adaptive versus budget thinking",
)


# Codex needs a concrete variant when its catalog lists a bare family first.
_CODEX_LAUNCH_DEFAULT = StaticModelFallback(
    model_ids=("gpt-5.6-sol",),
    owner="Codex native launch",
    provenance="codex's catalog slug for Triune's preferred launch arm",
    discovery_gap=(
        "the launch default is resolved before any app-server probe can "
        "answer, and codex rejects the bundled catalog's newest row (a bare "
        "family alias)"
    ),
)

CODEX_DEFAULT_MODEL = _CODEX_LAUNCH_DEFAULT.model_ids[0]


#: Cheapest current arm per CLI family for background session titles. Title
#: calls are tiny (<=64 output tokens, no tools, low effort), so they always
#: run on the family's cheapest arm regardless of the session's model.
_BACKGROUND_TITLE_FALLBACKS: dict[str, StaticModelFallback] = {
    "claude": StaticModelFallback(
        model_ids=("haiku",),
        owner="Background session titles (triune.runner.background_titles.service)",
        provenance="Claude Code resolves the haiku alias to its economy model.",
        discovery_gap=(
            "a background title never consults the session's live model catalog, "
            "and no discovery API ranks arms by cost"
        ),
    ),
    "codex": StaticModelFallback(
        model_ids=("gpt-5.6-luna",),
        owner="Background session titles (triune.runner.background_titles.service)",
        provenance="Codex catalog slug for its economy model.",
        discovery_gap=(
            "a background title never consults the session's live model catalog, "
            "and no discovery API ranks arms by cost"
        ),
    ),
}

#: The claude-family arm background session titles pin.
BACKGROUND_TITLE_CLAUDE_ECONOMY_MODEL = _BACKGROUND_TITLE_FALLBACKS["claude"].model_ids[0]

#: The codex-family arm background session titles pin.
BACKGROUND_TITLE_CODEX_ECONOMY_MODEL = _BACKGROUND_TITLE_FALLBACKS["codex"].model_ids[0]
