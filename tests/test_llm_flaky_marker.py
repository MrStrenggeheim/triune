# Modified for Triune. Inherited notices remain applicable.
"""End-to-end test of the ``llm_flaky`` multi-model retry mechanism.

Exercises the real conftest wiring (marker translation, per-attempt
context stamping, model rotation) by deliberately failing twice and
asserting consecutive attempts resolve different models. No LLM is called.
"""

from __future__ import annotations

from pathlib import Path

import pytest

pytest_plugins = ["pytester"]


def test_llm_flaky_rotates_model_per_attempt(
    pytester: pytest.Pytester, monkeypatch: pytest.MonkeyPatch
) -> None:
    # Only the probe should fail twice, even when the suite forces zero retries.
    monkeypatch.setenv("PYTHONPATH", str(Path(__file__).resolve().parents[1]))
    monkeypatch.delenv("OMNIGENT_TEST_MODEL_POOL_CLAUDE", raising=False)
    pytester.makeini("[pytest]\nmarkers = llm_flaky: rotate models on retries\n")
    pytester.makepyfile("""
import pytest

from tests import _model_pools

# Module-global so state survives across rerunfailures attempts.
_SEEN_MODELS: list[str] = []


@pytest.mark.llm_flaky(reruns=2)
def test_rotation() -> None:
    _SEEN_MODELS.append(_model_pools.resolve_model("databricks-claude-sonnet-4-6", spread=False))
    if len(_SEEN_MODELS) < 3:
        # Force a rerun; fails loudly if llm_flaky -> flaky is broken.
        raise AssertionError(f"forcing rerun, attempt {len(_SEEN_MODELS)} of 3")
    # 2-member anthropic chain: 3 attempts rotate sonnet -> opus ->
    # sonnet. A constant list means rotation never happened.
    assert _SEEN_MODELS == [
        "databricks-claude-sonnet-4-6",
        "databricks-claude-opus-4-6",
        "databricks-claude-sonnet-4-6",
    ]
""")
    result = pytester.runpytest_subprocess("-q", "-p", "tests.conftest", "--reruns", "0")
    result.assert_outcomes(passed=1)
    assert result.parseoutcomes()["rerun"] == 2
