# Modified for Triune.
"""Tests for the custom-lint aggregate runner (``dev/lint/custom_lint.py``).

One pre-commit hook runs every registered rule; the runner exits non-zero if
any rule reports a violation.
"""

from __future__ import annotations

import os

import pytest

import dev.lint.custom_lint as custom_lint
from dev.lint import lint_session_list_visibility


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-d6b311660fd259"
)
def test_workspace_scoped_cache_is_the_first_registered_rule() -> None:
    """lint_workspace_scoped_cache is registered as the first custom rule."""
    assert custom_lint.RULES, "expected at least one registered rule"
    assert custom_lint.RULES[0].name == "workspace-scoped-cache"


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-25e112672402dc"
)
def test_clean_tree_passes(monkeypatch: pytest.MonkeyPatch) -> None:
    """Check Python sources without requiring frontend dependencies in Python CI."""
    monkeypatch.setattr(lint_session_list_visibility, "_check_typescript", lambda paths: [])
    assert custom_lint.main() == 0


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-bdaa2f3fa6b95f"
)
def test_session_visibility_is_registered() -> None:
    assert any(rule.name == "session-list-visibility" for rule in custom_lint.RULES)


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-b95d392bcc9cb7"
)
def test_any_rule_violation_fails(monkeypatch: pytest.MonkeyPatch) -> None:
    """A single rule reporting a violation makes the runner return 1."""
    monkeypatch.setattr(
        custom_lint,
        "RULES",
        [custom_lint.Rule(name="fake", check=lambda: ["path.py:1: boom"], hint="fix it")],
    )
    assert custom_lint.main() == 1


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-544906e8f1d65d"
)
def test_all_rules_clean_returns_zero(monkeypatch: pytest.MonkeyPatch) -> None:
    """When every registered rule reports no violations, the runner returns 0."""
    monkeypatch.setattr(
        custom_lint,
        "RULES",
        [custom_lint.Rule(name="a", check=list), custom_lint.Rule(name="b", check=list)],
    )
    assert custom_lint.main() == 0
