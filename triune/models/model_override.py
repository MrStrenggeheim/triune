# Modified for Triune.
"""Model-override validation helpers shared across runner/server paths.

A per-session model override crosses a spawn boundary: the persisted
value reaches the native CLIs as a ``--model`` argv element at terminal
launch and the SDK harnesses as a ``HARNESS_<H>_MODEL`` env var. The
helpers here reject shell- or flag-shaped values before persistence.
"""

from __future__ import annotations

import re

from triune.harness_aliases import canonicalize_harness, is_native_harness
from triune.harness_availability import CODEX_CANONICAL_HARNESSES
from triune.harness_plugins import model_env_keys
from triune.llms.routing import is_retired_model_route
from triune.util.reasoning_effort import MAX_SELECTION_ID_LENGTH, validate_selection_id

MODEL_OVERRIDE_MAX_LEN = MAX_SELECTION_ID_LENGTH

# SDK harnesses whose model override lands in the spawn env — must stay
# in sync with ``_HARNESS_MODEL_ENV_KEY`` in ``triune/runner/app.py``.
_SDK_MODEL_OVERRIDE_HARNESSES: frozenset[str] = frozenset(
    {
        "claude-sdk",
        "codex",
        "pi",
        "openai-agents",
        "cursor",
        "antigravity",
        "kimi",
        "qwen",
        "goose",
        "copilot",
    }
)
_SDK_MODEL_OVERRIDE_HARNESSES = frozenset(model_env_keys())


def validate_model_override(value: object) -> str:
    """Validate an explicit model ID, preserving its exact provider spelling."""
    model = validate_selection_id(value, "model")
    if is_retired_model_route(model):
        raise ValueError("Unsupported model route. Choose a configured provider and its model ID.")
    return model


# Single-vendor harnesses only run their own vendor's models; multi-model
# harnesses (pi, openai-agents) accept any validated id.
# Reversed native spellings are valid harness ids (NATIVE_HARNESSES)
# that canonicalize_harness passes through, so list them explicitly —
# likewise the executor-type spelling ("claude_sdk") that spec_harness()
# yields when a claude spec declares no config harness.
_CLAUDE_FAMILY_HARNESSES: frozenset[str] = frozenset(
    {"claude-native", "native-claude", "claude-sdk", "claude_sdk"}
)
# Antigravity accepts arbitrary Gemini aliases but cannot serve Claude or GPT.
_ANTIGRAVITY_FAMILY_HARNESSES: frozenset[str] = frozenset(
    {
        "antigravity",
        "agy",
        "google-antigravity",
        # The native agy TUI bridge is equally Gemini-native (it drives the
        # same Gemini-backed ``agy`` runtime), so it shares the reject-list.
        "antigravity-native",
        "native-antigravity",
    }
)

# Vendor tokens matched anywhere in the id — the long-standing rule for the
# OpenAI family, kept verbatim so every shape it already accepted still
# dispatches: ``chatgpt-4o-latest`` (the token is glued to a prefix) and
# ``gpt4o`` (glued to its generation) are real OpenAI ids that a per-segment
# match rejects outright.
_CODEX_SUBSTRING_TOKENS: tuple[str, ...] = ("gpt", "codex")

# Tokens matched per segment (``-``/``_``/``.``/``/`` separated) with an
# optional trailing generation number, so ``glm-5-2`` and
# ``kimi-k2-instruct`` match while an unrelated endpoint name that merely
# contains the letters (``glmqlfit-eval``) does not. Only the families added
# for codex-compatible routing: three letters inside an arbitrary endpoint name
# is far likelier to be a coincidence than "gpt" is.
_CODEX_COMPATIBLE_SEGMENT_TOKENS: tuple[str, ...] = ("glm", "kimi")

_ID_SEGMENT_SPLIT = re.compile(r"[^a-z0-9]+")


def is_codex_compatible_model(model: str) -> bool:
    """Report whether *model* can run on a codex harness.

    GPT/codex ids are matched as substrings and GLM/Kimi ids per segment —
    see the token tables above for why the two families are read differently.

    :param model: Model id in any vocabulary, e.g. ``"glm-5-2"``.
    :returns: ``True`` for the GPT/codex, GLM, and Kimi families.
    """
    lower = model.lower()
    if any(token in lower for token in _CODEX_SUBSTRING_TOKENS):
        return True
    segments = _ID_SEGMENT_SPLIT.split(lower)
    return any(
        re.fullmatch(rf"{token}\d*", segment)
        for segment in segments
        for token in _CODEX_COMPATIBLE_SEGMENT_TOKENS
    )


def model_family_mismatch(harness: str, model: str) -> str | None:
    """
    Return a rejection reason when *model*'s family cannot run on *harness*.

    Family is detected by vendor token: Claude ids contain ``"claude"``
    (``claude-opus-4-8``); codex-compatible ids name gpt,
    codex, glm, or kimi (``gpt-5-4``, ``glm-5-2``).
    Single-vendor harnesses reject the other family and ids whose family
    cannot be determined — failing loud at dispatch beats an opaque
    harness/gateway error after spawn.
    The Gemini-native ``antigravity`` harness rejects the Claude/GPT
    families,
    but accepts Gemini shapes and bare/ambiguous ids the SDK may honor.
    Multi-model harnesses (pi, openai-agents) accept any validated id.

    :param harness: Harness id from the sub-agent spec, alias or
        canonical, e.g. ``"claude-native"``.
    :param model: Model id that already passed
        :func:`validate_model_override`.
    :returns: Human-readable reason, or ``None`` when compatible.
    """
    canon = canonicalize_harness(harness)
    lower = model.lower()
    is_claude = "claude" in lower
    # Antigravity's reject-list stays the narrow GPT/codex rule: GLM and Kimi
    # ids carry no Gemini-native verdict, so they are not newly excluded here.
    is_gpt = "gpt" in lower or "codex" in lower
    if canon in _CLAUDE_FAMILY_HARNESSES and not is_claude:
        return (
            f"harness {canon!r} only runs Claude models (id containing "
            f"'claude'); got {model!r}. Use the codex worker for GPT / GLM / "
            "Kimi models or the pi / openai-agents worker for any other "
            "gateway model."
        )
    if canon in CODEX_CANONICAL_HARNESSES and not is_codex_compatible_model(model):
        return (
            f"harness {canon!r} only runs codex-compatible models (id naming "
            f"'gpt', 'codex', 'glm', or 'kimi'); got {model!r}. Use the "
            "claude_code worker for Claude models or the pi / openai-agents "
            "worker for any other gateway model."
        )
    if canon in _ANTIGRAVITY_FAMILY_HARNESSES and (is_claude or is_gpt):
        return (
            f"harness {canon!r} is Gemini-native and cannot run Claude/GPT "
            f"models; got {model!r}. Use a Gemini id "
            "or the claude_code / codex / pi worker for those families."
        )
    return None


def harness_supports_model_override(harness: str | None) -> bool:
    """
    Return whether *harness* has per-session model-override plumbing.

    Native CLIs receive the override as
    ``--model`` at terminal launch; the SDK harnesses receive it via
    ``HARNESS_<H>_MODEL`` in the spawn env. Anything else (e.g.
    unknown harnesses) silently ignores the
    persisted value, so callers must reject the override up front.

    :param harness: Harness id from a spec, e.g. ``"codex-native"`` or
        ``"claude"``; ``None`` when the harness could not be resolved.
    :returns: ``True`` when the override reaches the harness process.
    """
    if harness is None:
        return False
    return (
        is_native_harness(harness)
        or canonicalize_harness(harness) in _SDK_MODEL_OVERRIDE_HARNESSES
    )
