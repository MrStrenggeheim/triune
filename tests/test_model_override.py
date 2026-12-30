# Modified for Triune.
"""Unit tests for ``triune/model_override.py``.

The validator guards a spawn boundary: a model override is persisted on
the session row and later becomes a ``--model`` argv element (native
CLIs) or a ``HARNESS_<H>_MODEL`` env var (SDK harnesses). These tests
pin the accepted charset, the loud rejections, and the harness-support
map that ``sys_session_send`` consults before forwarding an override.
"""

from __future__ import annotations

import pytest

from triune.models.model_override import (
    MODEL_OVERRIDE_MAX_LEN,
    harness_supports_model_override,
    model_family_mismatch,
    validate_model_override,
)


@pytest.mark.parametrize(
    "value",
    [
        "gateway/claude-sonnet-4-6",
        "claude-opus-4-8[1m]",
        "gpt-5.4-mini",
        "openai/gpt-4o",
        "us.anthropic.claude-sonnet-4-6",
        "company/gateway/gpt-5-4",
        "vendor:tag",
        "@FutureVendor/模型+Pro:2027.2[1m]",
        "Nebula/" + "a" * 300,
        "o3",
    ],
)
def test_validate_model_override_accepts_real_id_shapes(value: str) -> None:
    """
    Every real-world model-id shape passes unchanged.

    A failure means the charset regressed and a legitimate dispatch
    (e.g. a bracketed context-window suffix) would be rejected.
    """
    assert validate_model_override(value) == value


@pytest.mark.parametrize(
    "value",
    [
        "",
        "   ",
        "  claude-opus-4-8  ",
        "Model\n",
        "Model\x00",
        # Shell metacharacters must never reach a command line.
        "claude; rm -rf /",
        "claude && evil",
        "model`id`",
        'model"quoted"',
        "model with spaces",
        "model\nnewline",
        # Flag-shaped values could be parsed as a CLI option.
        "--dangerously-skip-permissions",
        "-flag",
        # Length cap.
        "a" * (MODEL_OVERRIDE_MAX_LEN + 1),
    ],
)
def test_validate_model_override_rejects_unsafe_values(value: str) -> None:
    """
    Empty, shell-shaped, flag-shaped, and oversized values fail loud.

    A pass-through here would let a model string smuggle argv/shell
    content across the harness spawn boundary.
    """
    with pytest.raises(ValueError):
        validate_model_override(value)


@pytest.mark.parametrize(
    "harness",
    [
        "claude-native",
        "codex-native",
        "claude-sdk",
        # The user-facing alias for claude-sdk must resolve too.
        "claude",
        "codex",
        "pi",
        "openai-agents",
        "cursor",
        "antigravity",
        "kiro-native",
        "native-kiro",
    ],
)
def test_harness_supports_model_override_for_plumbed_harnesses(harness: str) -> None:
    """
    Harnesses with --model / spawn-env plumbing report support.

    A False here would make ``sys_session_send`` reject a model for a
    harness that actually honors it.
    """
    assert harness_supports_model_override(harness) is True


@pytest.mark.parametrize(
    "harness",
    [
        # No model-override plumbing on the runner path: the persisted
        # value would be silently ignored.
        "unknown-harness",
        "totally-unknown",
        None,
    ],
)
def test_harness_supports_model_override_false_for_unplumbed(harness: str | None) -> None:
    """
    Unplumbed / unknown harnesses report no support.

    A True here would silently drop the orchestrator's model choice —
    exactly the failure mode the dispatch-time gate exists to prevent.
    """
    assert harness_supports_model_override(harness) is False


class TestModelFamilyMismatch:
    """model_family_mismatch enforces vendor families per harness."""

    @pytest.mark.parametrize(
        ("harness", "model"),
        [
            ("claude-native", "gateway/claude-sonnet-4-6"),
            ("claude-sdk", "claude-opus-4-8"),
            ("codex-native", "gateway/gpt-5-4"),
            ("codex", "gpt-5.1-codex"),
            # The OpenAI family is matched as a substring, which is the only
            # rule that admits these real ids: a per-segment match rejects both
            # (the token is glued to a prefix in one and to its generation in
            # the other), which silently un-dispatched them.
            ("codex", "chatgpt-4o-latest"),
            ("codex-native", "gpt4o"),
            ("codex", "gateway/chatgpt-4o-latest"),
            # GLM and Kimi serve on the same OpenResponses wire codex speaks,
            # so those ids are codex-runnable. One row per distinct thing the
            # segment matcher has to get right: bare id, dot-separated gateway
            # namespace, a provider namespace, and a non-generational tail.
            ("codex", "glm-5-2"),
            ("native-codex", "company.models.glm-5-2"),
            ("codex-native", "gateway/kimi-k2-6"),
            ("codex", "kimi-for-coding"),
            ("openai-agents", "gpt-5.4-mini"),
            # openai-agents is multi-model like pi (a live SDK probe completed a
            # Claude tool-calling turn over the chat wire), so it accepts the
            # Claude / Kimi / Llama families the gateway also serves it.
            ("openai-agents", "gateway/claude-sonnet-4-6"),
            ("openai-agents", "gateway/kimi-k2-6"),
            ("openai-agents", "gateway/meta-llama-3.3-70b-instruct"),
            # The "-sdk" / executor-type spellings canonicalize_harness
            # passes through must be multi-model too — an earlier change had
            # added them to the GPT-only set; a later change removes every
            # openai-agents spelling so none of them family-reject a non-GPT id.
            ("openai-agents-sdk", "gateway/claude-sonnet-4-6"),
            ("openai-agents-sdk", "gpt-5.4-mini"),
            ("agents_sdk", "gateway/meta-llama-3.3-70b-instruct"),
            ("agents_sdk", "gateway/claude-opus-4-8"),
            ("pi", "gateway/claude-opus-4-8"),
            ("pi", "gateway/gpt-5-4-mini"),
            ("pi", "gateway/meta-llama-3.3-70b-instruct"),
            # antigravity is Gemini-native: expected Gemini shapes pass, and
            # so do bare/ambiguous ids the SDK legitimately accepts (only the
            # Claude/GPT/gateway families are rejected below).
            ("antigravity", "gemini-3.5-flash"),
            ("antigravity", "gemini-2.5-flash"),
            ("agy", "gemini-3.5-flash"),
            ("google-antigravity", "gemini-2.5-flash"),
            ("antigravity", "gemini-2.5-pro"),
            ("kiro-native", "claude-sonnet-4.5"),
            ("native-kiro", "gpt-5.4-mini"),
        ],
    )
    def test_compatible_pairs_pass(self, harness: str, model: str) -> None:
        """A matching family (or a multi-model harness: pi, openai-agents) returns None."""
        assert model_family_mismatch(harness, model) is None

    @pytest.mark.parametrize(
        ("harness", "model", "expected_rule"),
        [
            ("claude-native", "gateway/gpt-5-4", "only runs Claude models"),
            ("native-claude", "gpt-5.4", "only runs Claude models"),
            ("claude-sdk", "gateway/meta-llama-3.3-70b-instruct", "only runs Claude models"),
            # GLM / Kimi are codex-runnable but not Claude-runnable.
            ("claude-native", "gateway/glm-5-2", "only runs Claude models"),
            ("claude-sdk", "company.models.glm-5-2", "only runs Claude models"),
            ("claude-sdk", "gateway/kimi-k2-6", "only runs Claude models"),
            (
                "codex-native",
                "gateway/claude-sonnet-4-6",
                "only runs codex-compatible models",
            ),
            ("native-codex", "claude-opus-4-8", "only runs codex-compatible models"),
            (
                "codex",
                "gateway/meta-llama-3.3-70b-instruct",
                "only runs codex-compatible models",
            ),
            # A segment merely containing the letters is not the GLM family.
            ("codex", "glmqlfit-eval", "only runs codex-compatible models"),
            # antigravity is Gemini-native: syntactically valid non-Gemini ids
            # must fail loud at the dispatch gate rather than be persisted as
            # model_override and land in HARNESS_ANTIGRAVITY_MODEL only to fail
            # later in the Gemini-native SDK path. The gateway/claude case
            # also covers the no-gateway-path prefix rejection.
            ("antigravity", "gpt-5.4-mini", "Gemini-native"),
            ("antigravity", "gateway/claude-sonnet-4-6", "Gemini-native"),
            ("antigravity", "claude-opus-4-8", "Gemini-native"),
            ("agy", "gpt-5.4-mini", "Gemini-native"),
            ("google-antigravity", "gateway/gpt-5-4", "Gemini-native"),
        ],
    )
    def test_wrong_or_unknown_family_is_rejected(
        self, harness: str, model: str, expected_rule: str
    ) -> None:
        """Cross-family and undeterminable ids are rejected with the rule named.

        The alias case (``native-claude``) proves canonicalization is
        applied before the family lookup; the llama cases prove an
        undeterminable family fails loud on single-vendor harnesses
        rather than passing through to a gateway error after spawn. The
        ``agy`` / ``google-antigravity`` cases prove the antigravity rule
        applies after harness canonicalization too.
        """
        msg = model_family_mismatch(harness, model)
        assert msg is not None
        assert expected_rule in msg
        assert model in msg

    def test_rejection_names_both_multi_model_fallbacks(self) -> None:
        """Both single-vendor rejections name pi and openai-agents as multi-model fallbacks."""
        claude_msg = model_family_mismatch("claude-native", "gateway/gpt-5-4")
        codex_msg = model_family_mismatch("codex-native", "gateway/claude-sonnet-4-6")
        for msg in (claude_msg, codex_msg):
            assert msg is not None
            assert "pi" in msg
            assert "openai-agents" in msg


@pytest.mark.parametrize("retired", ["databricks/model", "DATABRICKS-model", "system.ai.model"])
def test_obsolete_routes_are_rejected_before_provider_selection(retired: str) -> None:
    with pytest.raises(ValueError, match="Unsupported model route"):
        validate_model_override(retired)


@pytest.mark.parametrize(
    "model",
    ["team-a/claude-opus-4-8", "team.b/gpt-5.6-mini", "custom-llama", "claude-sonnet-5[1m]"],
)
def test_model_override_preserves_configured_spelling(model: str) -> None:
    assert validate_model_override(model) == model
