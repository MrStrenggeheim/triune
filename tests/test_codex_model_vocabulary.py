# Modified for Triune.
"""Codex command spellings and the model rows actually offered by a session."""

from __future__ import annotations

import pytest

from triune.models.codex_model_vocabulary import (
    codex_reachable_model_slug,
    codex_spawn_model,
    comparable_model_id,
)

_CATALOG = [
    {"id": "gpt-5.6-sol", "model": "gpt-5.6-sol", "isDefault": True},
    {"id": "gpt-5.6-luna", "model": "gpt-5.6-luna"},
    {"id": "team/glm-5-2", "model": "team/glm-5-2"},
    {"id": "gpt-5.5", "model": "gpt-5.5"},
]


@pytest.mark.parametrize(
    ("model", "expected"),
    [
        ("gpt-5-6-luna", "gpt-5.6-luna"),
        ("gpt-5.6-luna", "gpt-5.6-luna"),
        ("gpt-5-6-sol", "gpt-5.6-sol"),
        ("GPT-5-5[1M]", "gpt-5.5"),
        ("codex-6-1", "codex-6.1"),
        ("gpt-6-nova", "gpt-6-nova"),
        ("team/gpt-6-nova", None),
        ("team/glm-5-2", None),
        ("glm-5-2", None),
        ("claude-sonnet-5", None),
        ("kimi-k2-6", None),
        ("", None),
    ],
)
def test_codex_spawn_model_speaks_the_spawn_tools_vocabulary(
    model: str, expected: str | None
) -> None:
    assert codex_spawn_model(model) == expected


def test_catalog_comparison_keeps_the_provider_namespace() -> None:
    assert comparable_model_id("GPT-5.6-Luna[1M]") == "gpt-5-6-luna"
    assert comparable_model_id("team.a/GLM-5.2") == "team.a/glm-5-2"
    assert codex_reachable_model_slug("team/glm-5-2", _CATALOG) == "team/glm-5-2"
    assert codex_reachable_model_slug("glm-5-2", _CATALOG) is None
    assert codex_reachable_model_slug("other/glm-5-2", _CATALOG) is None


def test_catalog_id_translates_to_the_codex_slug() -> None:
    assert codex_reachable_model_slug("gpt-5-6-luna", _CATALOG) == "gpt-5.6-luna"
    assert codex_reachable_model_slug("gpt-5-6-sol", _CATALOG) == "gpt-5.6-sol"
    assert codex_reachable_model_slug("gpt-5-5", _CATALOG) == "gpt-5.5"


def test_a_codex_slug_translates_to_itself() -> None:
    assert codex_reachable_model_slug("gpt-5.6-luna", _CATALOG) == "gpt-5.6-luna"


def test_an_id_no_row_names_is_not_reachable() -> None:
    """A pick outside the live catalog is a decline, not a switch to attempt."""
    assert codex_reachable_model_slug("claude-opus-5", _CATALOG) is None
    # An empty catalog names nothing, so nothing is reachable through it.
    assert codex_reachable_model_slug("gpt-5-6-luna", []) is None
    assert codex_reachable_model_slug("", _CATALOG) is None


def test_a_row_naming_a_separate_servable_id_matches_on_either_side() -> None:
    options = [{"id": "gpt-5.5", "model": "provider/gpt-5-5"}]

    assert codex_reachable_model_slug("provider/gpt-5-5", options) == "gpt-5.5"
    assert codex_reachable_model_slug("gpt-5.5", options) == "gpt-5.5"


def test_malformed_rows_are_skipped() -> None:
    options: list[object] = ["nonsense", {"model": "gpt-5.6-luna"}, {"id": "  "}]

    assert codex_reachable_model_slug("gpt-5-6-luna", options) is None  # type: ignore[arg-type]
