# Modified for Triune.
"""Explicit Jcode gateway configuration and private session storage."""

from __future__ import annotations

import os
import stat
import tomllib
from pathlib import Path

import pytest

from triune.host import jcode_gateway as jd


@pytest.fixture(autouse=True)
def _isolate(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    monkeypatch.setenv("TRIUNE_HARNESS_TMP_PARENT", str(tmp_path))


def test_configured_gateway_persists_only_the_credential_environment_reference() -> None:
    for token in ("test-initial-gateway-bearer", "test-refreshed-gateway-bearer"):
        result = jd.configured_jcode_gateway_env(
            base_url="https://gateway.example/v1",
            api_key=token,
            model="private-model",
            session_id="configured-gateway",
        )
        home = Path(result["JCODE_HOME"])
        config = tomllib.loads((home / "config.toml").read_text())
        credential_env_var = config["providers"]["triune"]["api_key_env"]
        assert credential_env_var == "TRIUNE_JCODE_GATEWAY_KEY"
        assert result[credential_env_var] == token
        for path in home.rglob("*"):
            if path.is_file():
                assert "test-initial-gateway-bearer" not in path.read_text()
                assert "test-refreshed-gateway-bearer" not in path.read_text()


def test_session_config_and_runtime_are_private(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    def configure(session_id: str) -> Path:
        result = jd.configured_jcode_gateway_env(
            base_url="https://gateway.example/v1",
            api_key="synthetic-key",
            model="private-model",
            models=("private-model", "other"),
            session_id=session_id,
        )
        home = Path(result["JCODE_HOME"])
        assert home.resolve().is_relative_to(tmp_path / "triune-jcode-run")
        assert Path(result["JCODE_RUNTIME_DIR"]) == home / "run"
        assert stat.S_IMODE(os.stat(home / "run").st_mode) == 0o700
        assert stat.S_IMODE(os.stat(home).st_mode) == 0o700
        assert stat.S_IMODE(os.stat(home / "config.toml").st_mode) == 0o600
        config = tomllib.loads((home / "config.toml").read_text())
        provider = config["providers"][config["provider"]["default_provider"]]
        assert provider["base_url"] == "https://gateway.example/v1"
        assert provider["models"] == [{"id": "private-model"}, {"id": "other"}]
        return home

    monkeypatch.setenv("RUNNER_SERVER_URL", "https://server.example/a")
    home = configure("../../escape")
    assert configure("../../escape") == home
    assert configure("other") != home
    monkeypatch.setenv("RUNNER_SERVER_URL", "https://server.example/b")
    assert configure("../../escape") != home
