# Modified for Triune.
"""Compatibility checks for the OpenAI Agents SDK dependency pair."""

import os

import pytest
from agents.usage import Usage


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-567de2a7870cd7"
)
def test_default_usage_is_compatible_with_openai_models() -> None:
    usage = Usage()

    assert usage.input_tokens_details.cached_tokens == 0
