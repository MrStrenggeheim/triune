# Modified for Triune.
"""Tests for the allowlisted ``args.harness`` sub-agent override helpers."""

from __future__ import annotations

import os
from types import SimpleNamespace

import pytest

from triune.runner.tool_dispatch import (
    _subagent_allowed_harnesses,
    _subagent_harness_override_from_args,
)


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-e4206b091b9805"
)
def test_harness_override_absent_returns_none() -> None:
    assert _subagent_harness_override_from_args({"args": {"input": "hi"}}) is None
    assert _subagent_harness_override_from_args({"args": "plain string"}) is None


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-978f0aadd8fd43"
)
def test_harness_override_extracted() -> None:
    args = {"args": {"input": "hi", "harness": "opencode-native"}}
    assert _subagent_harness_override_from_args(args) == "opencode-native"


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-3994f882fc1775"
)
def test_harness_override_non_string_raises() -> None:
    with pytest.raises(ValueError, match="harness"):
        _subagent_harness_override_from_args({"args": {"input": "hi", "harness": 5}})


def _spec_with(allowed: object) -> SimpleNamespace:
    config = {"harness": "codex-native"}
    if allowed is not None:
        config["allowed_harnesses"] = allowed
    sub = SimpleNamespace(name="codex", executor=SimpleNamespace(config=config))
    return SimpleNamespace(sub_agents=[sub])


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-b02f3de46da33a"
)
def test_allowed_harnesses_reads_and_canonicalizes() -> None:
    spec = _spec_with(["codex-native", "native-opencode"])
    allowed = _subagent_allowed_harnesses("codex", spec)
    # native-opencode canonicalizes to opencode-native.
    assert allowed == frozenset({"codex-native", "opencode-native"})


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-099d501e3c1ac4"
)
def test_allowed_harnesses_empty_when_undeclared() -> None:
    assert _subagent_allowed_harnesses("codex", _spec_with(None)) == frozenset()


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-77be75874cc191"
)
def test_allowed_harnesses_empty_for_unknown_subagent() -> None:
    assert _subagent_allowed_harnesses("nope", _spec_with(["codex-native"])) == frozenset()


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-abf23be06427ad"
)
def test_allowed_harnesses_no_spec() -> None:
    assert _subagent_allowed_harnesses("codex", None) == frozenset()
