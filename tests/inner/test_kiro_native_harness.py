# Modified for Triune.
"""Tests for the kiro-native harness app scaffold."""

from __future__ import annotations

import os

import pytest
from fastapi import FastAPI

from triune.runtime.harnesses import _HARNESS_MODULES


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-9ace9960b7eba1"
)
def test_kiro_native_harness_module_is_registered() -> None:
    """Runtime registry points at the importable Kiro native harness module."""
    assert _HARNESS_MODULES["kiro-native"] == "triune.inner.kiro_native_harness"


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-322da78fb1158c"
)
def test_kiro_native_harness_create_app_imports() -> None:
    """The harness module exports the required FastAPI app factory."""
    from triune.inner.kiro_native_harness import create_app

    assert isinstance(create_app(), FastAPI)
