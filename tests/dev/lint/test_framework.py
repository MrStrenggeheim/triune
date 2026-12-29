# Modified for Triune.
"""Tests for the shared custom-lint suppression helper (``dev/lint/_framework.py``)."""

from __future__ import annotations

import os

import pytest

from dev.lint._framework import disabled_rules_by_line


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-266d71a709436c"
)
def test_disable_targets_its_own_line() -> None:
    src = "x = 1  # custom-lint: disable=workspace-scoped-cache\n"
    assert disabled_rules_by_line(src) == {1: {"workspace-scoped-cache"}}


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-bd8a00b32e2c7f"
)
def test_disable_next_targets_the_following_line() -> None:
    src = "# custom-lint: disable-next=workspace-scoped-cache\nx = 1\n"
    assert disabled_rules_by_line(src) == {2: {"workspace-scoped-cache"}}


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-5e91128526d6a9"
)
def test_multiple_comma_separated_rules() -> None:
    src = "x = 1  # custom-lint: disable=rule-a, rule-b\n"
    assert disabled_rules_by_line(src) == {1: {"rule-a", "rule-b"}}


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-21a5e4c5f0e256"
)
def test_trailing_reason_is_ignored() -> None:
    src = "x = 1  # custom-lint: disable=workspace-scoped-cache -- because reasons\n"
    assert disabled_rules_by_line(src) == {1: {"workspace-scoped-cache"}}


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-b2e185da6ac243"
)
def test_marker_inside_string_literal_is_not_honored() -> None:
    # Tokenizer-based: the marker only counts inside a real comment.
    src = 'x = "# custom-lint: disable=workspace-scoped-cache"\n'
    assert disabled_rules_by_line(src) == {}


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-e1b470c5e73457"
)
def test_no_markers_returns_empty() -> None:
    assert disabled_rules_by_line("x = 1\ny = {}\n") == {}


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-6f8d7f4d0ff814"
)
def test_uneven_indentation_keeps_earlier_markers_instead_of_raising() -> None:
    src = (
        "x = 1  # custom-lint: disable=rule-a\n    y = 2\n  z = 3  # custom-lint: disable=rule-b\n"
    )
    assert disabled_rules_by_line(src) == {1: {"rule-a"}}
