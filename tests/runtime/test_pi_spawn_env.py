# Modified for Triune.
"""
Tests for ``_build_pi_spawn_env`` in ``triune/runtime/workflow.py``.

The spawn-env builder maps ``spec.executor`` fields to ``HARNESS_PI_*``
env vars that the pi harness wrap reads at executor-construction time.

This is a unit test — no subprocess spawn, no real pi CLI.
"""

from __future__ import annotations

import os
from pathlib import Path

import pytest

from triune.runtime.workflow import _build_pi_spawn_env
from triune.spec.types import AgentSpec, ExecutorSpec, LLMConfig


@pytest.fixture(autouse=True)
def _isolate_global_config(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    """Isolate user configuration and CLI login detection."""
    monkeypatch.setenv("TRIUNE_CONFIG_HOME", str(tmp_path))
    monkeypatch.setenv("HOME", str(tmp_path))
    monkeypatch.setenv("USERPROFILE", str(tmp_path))


def _make_spec(*, model: str | None = None) -> AgentSpec:
    """
    Build a minimal pi :class:`AgentSpec` for spawn-env tests.

    :param model: Model identifier threaded into executor config and
        ``spec.llm``, e.g. ``"claude-sonnet-4-6"``.
    :returns: A populated :class:`AgentSpec`.
    """
    config: dict[str, object] = {"harness": "pi"}
    if model is not None:
        config["model"] = model
    return AgentSpec(
        spec_version=1,
        name="test-pi",
        instructions="You are a test agent.",
        executor=ExecutorSpec(type="triune", config=config, model=model),
        llm=LLMConfig(model=model) if model is not None else None,
    )


def test_pi_spawn_env_threads_cwd_separately_from_bundle_dir(tmp_path: Path) -> None:
    """
    Pi gets the session workspace as ``HARNESS_PI_CWD``.

    ``workdir`` is the extracted agent bundle, not the user's project
    workspace. If these are conflated, Pi launches in the wrong repository.
    """
    workspace = tmp_path / "repo"
    workspace.mkdir()
    bundle_dir = tmp_path / "runner-specs" / "ag_pi-v1"
    bundle_dir.mkdir(parents=True)

    env = _build_pi_spawn_env(_make_spec(), cwd=workspace, workdir=bundle_dir)

    assert env["HARNESS_PI_CWD"] == str(workspace)
    assert env["HARNESS_PI_BUNDLE_DIR"] == str(bundle_dir)


@pytest.mark.parametrize("enabled", [None, True, False])
def test_pi_spawn_env_sets_context_files(
    monkeypatch: pytest.MonkeyPatch, enabled: bool | None
) -> None:
    """The spec controls discovery even when the parent environment disagrees."""
    spec = _make_spec()
    if enabled is not None:
        spec.executor.config["context_files"] = enabled
    monkeypatch.setenv("HARNESS_PI_CONTEXT_FILES", "true" if enabled is False else "false")

    env = _build_pi_spawn_env(spec)

    assert env["HARNESS_PI_CONTEXT_FILES"] == ("false" if enabled is False else "true")


@pytest.mark.parametrize("mode", [None, "append", "replace"])
@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-4dad8dc17f271b"
)
def test_pi_spawn_env_sets_system_prompt_mode(
    monkeypatch: pytest.MonkeyPatch, mode: str | None
) -> None:
    spec = _make_spec()
    if mode is not None:
        spec.executor.config["system_prompt_mode"] = mode
    monkeypatch.setenv(
        "HARNESS_PI_SYSTEM_PROMPT_MODE", "append" if mode == "replace" else "replace"
    )

    env = _build_pi_spawn_env(spec)

    assert env["HARNESS_PI_SYSTEM_PROMPT_MODE"] == (mode or "append")
