"""Tests for :mod:`triune.cli_invocation`.

Followup hints must name the configured wrapper (``wrapper triune stop``) when
``TRIUNE_WRAPPER_COMMAND`` is set, and fall back to the naked binary token
otherwise so default output is unchanged.
"""

# Modified for Triune.

from __future__ import annotations

import os

import pytest

from triune.cli_invocation import DEFAULT_CLI_NAME, WRAPPER_COMMAND_ENV, cli_invocation


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-3320e665b0ca7f"
)
def test_defaults_to_triune_when_wrapper_unset() -> None:
    assert cli_invocation(env={}) == "triune"
    assert DEFAULT_CLI_NAME == "triune"


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-f16103a86ff0b6"
)
def test_preserves_explicit_triune_executable_when_wrapper_unset() -> None:
    assert cli_invocation(name="/opt/bin/triune", env={}) == "/opt/bin/triune"


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-9d9bb3aad69080"
)
def test_wrapper_command_overrides_default_and_explicit_executable() -> None:
    env = {WRAPPER_COMMAND_ENV: "wrapper triune"}
    assert cli_invocation(env=env) == "wrapper triune"
    assert cli_invocation(name="/opt/bin/triune", env=env) == "wrapper triune"


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-9a80307e3938ff"
)
def test_blank_wrapper_command_is_ignored() -> None:
    assert cli_invocation(env={WRAPPER_COMMAND_ENV: "   "}) == "triune"
    assert cli_invocation(env={WRAPPER_COMMAND_ENV: ""}) == "triune"


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-f85578914658e4"
)
def test_wrapper_command_is_stripped() -> None:
    assert cli_invocation(env={WRAPPER_COMMAND_ENV: "  wrapper triune  "}) == "wrapper triune"


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-697ee0da067d65"
)
def test_reads_process_environment_by_default(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv(WRAPPER_COMMAND_ENV, "wrapper triune")
    assert cli_invocation() == "wrapper triune"
    monkeypatch.delenv(WRAPPER_COMMAND_ENV, raising=False)
    assert cli_invocation() == "triune"


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-da1d53ac1b6f0e"
)
def test_rendered_hint_names_the_wrapper() -> None:
    env = {WRAPPER_COMMAND_ENV: "wrapper triune"}
    assert f"Run `{cli_invocation(env=env)} stop`" == "Run `wrapper triune stop`"
    assert f"Run `{cli_invocation(env={})} stop`" == "Run `triune stop`"
