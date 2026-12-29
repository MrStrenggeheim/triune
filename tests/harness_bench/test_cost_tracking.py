# Modified for Triune.
"""Unit tests for the cost_tracking probe + the shared snapshot-cost reader.

Network-free: drives the probe with fake drivers returning canned TurnResults,
so the verdict logic (priced -> SUPPORTED, unpriced -> PARTIAL, no usage / infra
/ timeout -> SKIPPED) is asserted without a live gateway.
"""

from __future__ import annotations

import os

import pytest

from tests.harness_bench.driver import TurnResult, fill_snapshot_cost
from tests.harness_bench.probes.cost_tracking import CostTrackingProbe
from tests.harness_bench.profile import BenchProfile
from tests.harness_bench.verdict import Priority, Verdict

_PROFILE = BenchProfile(harness="fake", model="m", env_prefix="HARNESS_FAKE_", marker="MARK")


class _Driver:
    """Fake driver whose run_basic_turn returns a preset TurnResult."""

    transport = "full-server"

    def __init__(self, result: TurnResult) -> None:
        self._result = result

    async def run_basic_turn(self, marker: str) -> TurnResult:
        return self._result


async def _run(result: TurnResult):
    return await CostTrackingProbe().run(_Driver(result), _PROFILE)


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-864deb4ab2941f"
)
def test_priority_is_p1() -> None:
    assert CostTrackingProbe().priority is Priority.P1


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-13bbdc9e84a96e"
)
async def test_priced_cost_is_supported() -> None:
    r = await _run(TurnResult(completed=True, text="ok", total_cost_usd=0.0123, total_tokens=1500))
    assert r.verdict is Verdict.SUPPORTED
    assert "0.012" in r.note


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-3e685630375780"
)
async def test_tokens_only_is_partial() -> None:
    r = await _run(TurnResult(completed=True, text="ok", total_cost_usd=None, total_tokens=900))
    assert r.verdict is Verdict.PARTIAL
    assert "900 tokens" in r.note


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-135c0f0247b740"
)
async def test_no_usage_is_skipped() -> None:
    r = await _run(TurnResult(completed=True, text="ok"))
    assert r.verdict is Verdict.SKIPPED
    assert "no usage" in r.note


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-b78b005a1f8516"
)
async def test_zero_cost_and_tokens_is_skipped() -> None:
    r = await _run(TurnResult(completed=True, text="ok", total_cost_usd=0.0, total_tokens=0))
    assert r.verdict is Verdict.SKIPPED


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-c24908f9e41841"
)
async def test_zero_cost_but_positive_tokens_is_partial() -> None:
    r = await _run(TurnResult(completed=True, text="ok", total_cost_usd=0.0, total_tokens=900))
    assert r.verdict is Verdict.PARTIAL


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-61f161c2c688ac"
)
async def test_infra_failure_is_skipped() -> None:
    r = await _run(TurnResult(failed=True, error={"message": "403 Forbidden"}))
    assert r.verdict is Verdict.SKIPPED


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-d5893397bd758a"
)
async def test_timeout_is_skipped() -> None:
    r = await _run(TurnResult(timed_out=True))
    assert r.verdict is Verdict.SKIPPED


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-fd5ec8cb30d38d"
)
def test_fill_snapshot_cost_reads_session_fields() -> None:
    r = TurnResult(completed=True)
    fill_snapshot_cost(r, {"total_cost_usd": 0.5, "last_total_tokens": 4200})
    assert r.total_cost_usd == 0.5
    assert r.total_tokens == 4200


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-4f034386319808"
)
def test_fill_snapshot_cost_tolerates_missing_and_null() -> None:
    r = TurnResult(completed=True)
    fill_snapshot_cost(r, {"total_cost_usd": None})  # unpriced snapshot
    assert r.total_cost_usd is None
    assert r.total_tokens is None
