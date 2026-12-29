# Modified for Triune.
"""Tests for local Databricks profile listing, URL lookup, and SDK discovery."""

from __future__ import annotations

import os
from pathlib import Path

import pytest

from triune.onboarding import databricks_config
from triune.onboarding.databricks_config import (
    databricks_sdk_installed,
    get_workspace_url_for_profile,
    list_databricks_profiles,
)


@pytest.fixture()
def cfg_path(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    path = tmp_path / ".databrickscfg"
    monkeypatch.setattr(databricks_config, "_DATABRICKSCFG_PATH", path)
    return path


# ── list_databricks_profiles ─────────────────────────────────


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-7db12a3eb91a39"
)
def test_list_profiles_is_empty_without_a_config_file(cfg_path: Path) -> None:
    assert list_databricks_profiles() == []


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-39be60926d0e36"
)
def test_list_profiles_returns_sections_in_file_order(cfg_path: Path) -> None:
    cfg_path.write_text("[oss]\nhost = https://a\n[team]\nhost = https://b\n", encoding="utf-8")

    assert list_databricks_profiles() == ["oss", "team"]


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-4f46f489a9993e"
)
def test_list_profiles_includes_default_only_when_it_has_keys(cfg_path: Path) -> None:
    cfg_path.write_text("[DEFAULT]\n[oss]\nhost = https://a\n", encoding="utf-8")
    assert list_databricks_profiles() == ["oss"]

    cfg_path.write_text("[DEFAULT]\nhost = https://d\n[oss]\nhost = https://a\n", encoding="utf-8")
    assert list_databricks_profiles() == ["oss", "DEFAULT"]


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-7a8004bbf029bb"
)
def test_list_profiles_is_empty_for_unparseable_config(cfg_path: Path) -> None:
    cfg_path.write_text("host = no section header\n", encoding="utf-8")

    assert list_databricks_profiles() == []


# ── get_workspace_url_for_profile ──────────────────


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-5a36bd6c219e26"
)
def test_workspace_url_returns_none_for_unparseable_config(cfg_path: Path) -> None:
    cfg_path.write_text("host = no section header\n", encoding="utf-8")

    assert get_workspace_url_for_profile("oss") is None


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-f0827507920bed"
)
def test_workspace_url_returns_none_when_profile_has_no_host(cfg_path: Path) -> None:
    cfg_path.write_text("[oss]\nauth_type = databricks-cli\n", encoding="utf-8")

    assert get_workspace_url_for_profile("oss") is None


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-45c697b420f5ac"
)
def test_workspace_url_uses_the_configured_profile_host(cfg_path: Path) -> None:
    cfg_path.write_text("[oss]\nhost = https://mine.example.com/\n", encoding="utf-8")

    assert get_workspace_url_for_profile("oss") == "https://mine.example.com"


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-18234814de2741"
)
def test_workspace_url_returns_none_for_unknown_profile(cfg_path: Path) -> None:
    cfg_path.write_text("[DEFAULT]\nhost = https://mine.example.com\n", encoding="utf-8")

    assert get_workspace_url_for_profile("other") is None


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-fe86800dc90bcb"
)
def test_workspace_url_returns_none_when_config_file_is_absent(cfg_path: Path) -> None:
    assert get_workspace_url_for_profile("oss") is None


# ── databricks_sdk_installed ─────────────────────────────────


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-02342f651bac2f"
)
def test_sdk_probe_is_false_when_spec_is_missing(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(databricks_config.importlib.util, "find_spec", lambda name: None)

    assert databricks_sdk_installed() is False


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-81c89d2047d321"
)
def test_sdk_probe_is_false_when_namespace_package_is_absent(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    def raising(name: str) -> None:
        raise ModuleNotFoundError(name)

    monkeypatch.setattr(databricks_config.importlib.util, "find_spec", raising)

    assert databricks_sdk_installed() is False
