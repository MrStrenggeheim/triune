# Modified for Triune.
"""Explicit endpoints for the two model protocols served by the E2E mock."""

from pathlib import Path

import yaml


def write_mock_provider(config_home: Path, endpoint: str, *, default: bool = True) -> None:
    """Bind all wrapped model calls to the test server, including Pi's shared provider."""
    config_home.mkdir(parents=True, exist_ok=True)
    provider = {
        "kind": "gateway",
        "default": default,
        "anthropic": {
            "api_key": "mock-key",
            "base_url": endpoint,
            "models": {"default": "claude-sonnet-4-6"},
        },
        "openai": {
            "api_key": "mock-key",
            "base_url": f"{endpoint}/v1",
            "wire_api": "responses",
            "models": {"default": "mock-model"},
        },
    }
    (config_home / "config.yaml").write_text(
        yaml.safe_dump({"providers": {"e2e-mock": provider}}), encoding="utf-8"
    )
