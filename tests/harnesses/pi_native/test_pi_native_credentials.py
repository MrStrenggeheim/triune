# Modified for Triune.
"""Tests for triune.harnesses.pi_native.credentials (native Pi provider wiring)."""

from __future__ import annotations

import json
import logging
import os
import shlex
import shutil
import stat
import subprocess
import sys
import time
from pathlib import Path
from unittest.mock import Mock

import httpx
import pytest

from tests._helpers.pi_native import seed_pi_own_login_catalog
from triune.errors import TriuneError
from triune.harnesses.pi_native import auth_command
from triune.harnesses.pi_native import credentials as creds
from triune.inner._proc import process_alive


@pytest.fixture(autouse=True)
def _isolate_host_defaults(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    monkeypatch.setattr("triune.onboarding.providers.find_catalog_models", lambda _: [])
    monkeypatch.setenv(creds.PI_CODING_AGENT_DIR_ENV_VAR, str(tmp_path / "global-pi"))
    monkeypatch.delenv("TRIUNE_INFERENCE_CONFIG", raising=False)


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-ff1260fd8d063e"
)
def test_key_provider_resolves_to_inline_family() -> None:
    """A key-kind provider with an anthropic family → inline Pi provider."""
    config = {
        "providers": {
            "anthropic": {
                "kind": "key",
                "default": True,
                "anthropic": {
                    "base_url": "https://api.anthropic.com",
                    "api_key": "sk-test-literal",
                },
            }
        }
    }
    provider = creds.resolve_pi_native_provider(
        model="claude-sonnet-4-6", config_loader=lambda: config
    )
    assert provider is not None
    assert provider.api == "anthropic-messages"
    assert provider.base_url == "https://api.anthropic.com"
    assert provider.api_key == "sk-test-literal"
    assert provider.auth_header is False
    assert provider.model == "claude-sonnet-4-6"


def _openai_gateway_config(**family_extra: object) -> dict[str, object]:
    return {
        "providers": {
            "openai-gateway": {
                "kind": "gateway",
                "default": "pi",
                "openai": {
                    "base_url": "https://endpoint.example.test/v1",
                    "api_key": "gw-token",
                    "wire_api": "responses",
                    "models": {"default": "gpt-5", **family_extra},
                },
            }
        }
    }


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-836c15d7d33e8d"
)
def test_inline_gateway_keeps_configured_model_when_listing_fails() -> None:
    options = creds.pi_native_model_options(
        config_loader=_openai_gateway_config,
        transport=httpx.MockTransport(lambda _: httpx.Response(403)),
    )
    assert [row["model"] for row in options] == ["triune/gpt-5"]


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-8535fe0abe63bc"
)
def test_inline_gateway_respects_curated_tiers() -> None:
    def unexpected(request: httpx.Request) -> httpx.Response:
        pytest.fail("A curated tier map must not trigger enumeration")

    options = creds.pi_native_model_options(
        config_loader=lambda: _openai_gateway_config(mini="gpt-5-mini"),
        transport=httpx.MockTransport(unexpected),
    )
    assert [row["model"] for row in options] == ["triune/gpt-5", "triune/gpt-5-mini"]


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-67f7d6b19fc521"
)
def test_inline_gateway_enumerates_only_the_selected_family() -> None:
    config = _dual_family_config()
    proxy = config["providers"]["proxy"]
    proxy["anthropic"]["models"] = {"default": "claude-default"}
    proxy["openai"]["models"] = {"default": "gpt-5"}
    requests = []

    def listing(request: httpx.Request) -> httpx.Response:
        requests.append(request)
        return httpx.Response(200, json={"data": [{"id": "opaque"}]})

    options = creds.pi_native_model_options(
        config_loader=lambda: config, transport=httpx.MockTransport(listing)
    )
    assert len(requests) == 1
    assert requests[0].url.path == "/anthropic/v1/models"
    assert requests[0].headers["Authorization"] == "Bearer sk-a"
    assert "triune/opaque" in [row["id"] for row in options]
    provider = creds.resolve_pi_native_provider(
        model="triune/opaque", config_loader=lambda: config
    )
    assert provider is not None
    assert provider.api_key == "sk-a"
    assert provider.base_url == proxy["anthropic"]["base_url"]
    assert provider.model == "opaque"


def test_inline_gateway_leaves_unused_family_secret_unresolved(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """A later family's unset secret is not expanded when an earlier family wins."""
    monkeypatch.delenv("TRIUNE_TEST_UNSET_GATEWAY_KEY", raising=False)
    config = {
        "providers": {
            "mixed": {
                "kind": "gateway",
                "default": "pi",
                "anthropic": {
                    "base_url": "https://api.anthropic.com",
                    "api_key": "sk-ant",
                    "models": {"default": "claude-opus-4-8"},
                },
                "openai": {
                    "base_url": "https://endpoint.example.test/v1",
                    "api_key": "$TRIUNE_TEST_UNSET_GATEWAY_KEY",
                    "models": {"default": "gpt-5"},
                },
            }
        }
    }

    provider = creds.resolve_pi_native_provider(config_loader=lambda: config)

    assert provider is not None
    assert provider.base_url == "https://api.anthropic.com"
    assert provider.api_key == "sk-ant"


@pytest.mark.parametrize("default_listed", [True, False], ids=["listed", "omitted"])
@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-1e8090ed355e83"
)
def test_inline_gateway_keeps_configured_limits_on_default(default_listed: bool) -> None:
    config = _openai_gateway_config()
    config["providers"]["openai-gateway"]["openai"].update(
        {"context_window": 1_000_000, "max_output_tokens": 8192}
    )
    provider = creds.resolve_pi_native_provider(config_loader=lambda: config)
    assert provider is not None
    data = [{"id": "gpt-5", "context_length": 128000}] if default_listed else []
    entries = creds._live_family_model_entries(
        provider, transport=httpx.MockTransport(lambda _: httpx.Response(200, json={"data": data}))
    )
    assert len(entries) == 1
    assert entries[0]["contextWindow"] == 1_000_000
    assert entries[0]["maxTokens"] == 8192


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-52d630d163129c"
)
def test_run_auth_command_uses_the_shell() -> None:
    """An inline ``auth_command`` may use shell syntax; the listing token honors it."""
    assert creds._run_auth_command("printf 'tok' | tr a-z A-Z") == "TOK"
    assert creds._run_auth_command("exit 3") is None


def test_run_auth_command_undecodable_output_is_a_failed_mint() -> None:
    """Non-UTF-8 output is a failed token mint, not an exception for the caller."""
    assert creds._run_auth_command("printf '\\xff\\xfe'") is None


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-d812cf10af9ce6"
)
def test_inline_gateway_failed_token_mint_keeps_the_provider() -> None:
    """A failing ``auth_command`` skips discovery but keeps the configured provider.

    Pi must not lose its provider (and fall to its own login) because the
    one-shot listing token could not be minted; the single-family config with
    the ``!command`` apiKey still launches, and Pi retries the command itself.
    """
    config = {
        "providers": {
            "openai-gateway": {
                "kind": "gateway",
                "default": "pi",
                "openai": {
                    "base_url": "https://endpoint.example.test/v1",
                    "auth_command": "printf '\\xff\\xfe'",
                    "wire_api": "responses",
                    "models": {"default": "gpt-5"},
                },
            }
        }
    }

    provider = creds.resolve_pi_native_provider(config_loader=lambda: config)

    assert provider is not None
    assert provider.api == "openai-responses"
    assert provider.model == "gpt-5"
    assert provider.api_key == "!printf '\\xff\\xfe'"
    options = creds.pi_native_model_options(
        config_loader=lambda: config,
        transport=httpx.MockTransport(lambda _: pytest.fail("No token, no request")),
    )
    assert [option["id"] for option in options] == ["triune/gpt-5"]


def test_run_auth_command_timeout_kills_the_helper(tmp_path: Path) -> None:
    """A helper that stalls past the timeout does not outlive the call."""
    import shlex
    import sys
    import time

    from triune.inner._proc import process_alive

    pid_file = tmp_path / "helper.pid"
    helper = "import os, sys, time; open(sys.argv[1], 'w').write(str(os.getpid())); time.sleep(60)"
    command = shlex.join([sys.executable, "-c", helper, str(pid_file)])

    assert creds._run_auth_command(command, timeout=1.0) is None

    pid = int(pid_file.read_text())
    deadline = time.monotonic() + 5
    while process_alive(pid) and time.monotonic() < deadline:
        time.sleep(0.1)
    assert not process_alive(pid)


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-91f8201f895b26"
)
def test_inline_openrouter_gateway_stays_single_family() -> None:
    """OpenRouter keeps its declared endpoint and model namespace."""
    config = {
        "providers": {
            "openrouter": {
                "kind": "gateway",
                "default": "pi",
                "openai": {
                    "base_url": "https://openrouter.ai/api/v1",
                    "api_key": "sk-test",
                    "wire_api": "responses",
                    "models": {"default": "openai/gpt-4o"},
                },
            }
        }
    }

    provider = creds.resolve_pi_native_provider(config_loader=lambda: config)

    assert provider is not None
    assert provider.api == "openai-responses"
    assert provider.base_url == "https://openrouter.ai/api/v1"
    assert provider.model == "openai/gpt-4o"
    assert list(provider.to_models_config()["providers"]) == ["triune"]


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-0de881651826ec"
)
def test_managed_picker_prefix_is_not_part_of_provider_model() -> None:
    """A managed picker value resolves its provider-local model id."""
    config = {
        "providers": {
            "anthropic": {
                "kind": "key",
                "default": True,
                "anthropic": {
                    "base_url": "https://api.anthropic.com",
                    "api_key": "sk-test-literal",
                },
            }
        }
    }

    provider = creds.resolve_pi_native_provider(
        model="triune/claude-opus-4-7", config_loader=lambda: config
    )

    assert provider is not None
    assert provider.model == "claude-opus-4-7"


def _openrouter_default_pi_config() -> dict[str, object]:
    return {
        "providers": {
            "openrouter": {
                "kind": "gateway",
                "default": "pi",
                "openai": {
                    "base_url": "https://openrouter.ai/api/v1",
                    "api_key": "sk-or-testkey",
                    "wire_api": "chat",
                },
            }
        }
    }


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-74cddb2e09df97"
)
def test_pi_own_login_reference_classification(tmp_path: Path) -> None:
    seed_pi_own_login_catalog(tmp_path, "openai-codex", ["gpt-5.6-sol"])

    assert creds.pi_own_login_serves_reference("openai-codex/gpt-5.6-sol", tmp_path)
    assert not creds.pi_own_login_serves_reference("anthropic/claude-opus-5", tmp_path)
    assert not creds.pi_own_login_serves_reference("openai-codex/gpt-4o", tmp_path)
    assert not creds.pi_own_login_serves_reference("gpt-5.6-sol", tmp_path)
    assert not creds.pi_own_login_serves_reference("/gpt-5.6-sol", tmp_path)
    assert not creds.pi_own_login_serves_reference("openai-codex/", tmp_path)
    assert not creds.pi_own_login_serves_reference(None, tmp_path)
    assert not creds.pi_own_login_serves_reference("", tmp_path)


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-4ebd2181131e90"
)
def test_pi_own_login_reference_matches_slash_bearing_model_id(tmp_path: Path) -> None:
    seed_pi_own_login_catalog(tmp_path, "openrouter", ["qwen/qwen3-coder"])

    assert creds.pi_own_login_serves_reference("openrouter/qwen/qwen3-coder", tmp_path)
    assert not creds.pi_own_login_serves_reference("openrouter/qwen", tmp_path)


@pytest.mark.parametrize("curated", [False, True])
@pytest.mark.parametrize(
    ("provider_id", "model_id"),
    [("openai-codex", "gpt-5.6-sol"), ("openai", "gpt-4o"), ("local-gateway", "custom-model")],
)
@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-cb8583bbbb2757"
)
def test_resolve_prefers_pi_own_login_for_served_reference(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, curated: bool, provider_id: str, model_id: str
) -> None:
    selected = f"{provider_id}/{model_id}"
    alternative = f"{provider_id}/picker-model"
    if provider_id == "local-gateway":
        (tmp_path / "models.json").write_text(
            json.dumps(
                {
                    "providers": {
                        provider_id: {
                            "apiKey": "synthetic",
                            "models": [{"id": model_id}, {"id": "picker-model"}],
                        }
                    }
                }
            )
        )
    else:
        seed_pi_own_login_catalog(tmp_path, provider_id, [model_id, "picker-model"])
    if curated:
        (tmp_path / "settings.json").write_text(json.dumps({"enabledModels": [alternative]}))
        # Resolver grammar has real-Pi coverage; this checks inventory versus picker use.
        monkeypatch.setattr(
            creds,
            "scope_models",
            lambda patterns, entries: [creds.ScopableModel(provider_id, "picker-model")],
        )
        assert [o["id"] for o in creds.pi_own_login_model_options(tmp_path)] == [alternative]
    monkeypatch.setenv("PI_CODING_AGENT_DIR", str(tmp_path))

    provider = creds.resolve_pi_native_provider(
        model=selected, config_loader=_openrouter_default_pi_config
    )

    assert provider is None


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-6614a3c469dc32"
)
def test_resolve_keeps_gateway_routing_for_unserved_slash_model(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("PI_CODING_AGENT_DIR", str(tmp_path))

    provider = creds.resolve_pi_native_provider(
        model="openai/gpt-4o-mini", config_loader=_openrouter_default_pi_config
    )

    assert provider is not None
    assert provider.model == "openai/gpt-4o-mini"


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-cabf016e269030"
)
def test_resolve_pi_own_login_collision_with_gateway_default_warns(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    """A slash id served by both Pi's login and the gateway default goes to Pi's login.

    ``openai/gpt-4o-mini`` is also an OpenRouter id, so the host login decides
    the routing; the resolver must say so at WARNING level.
    """
    seed_pi_own_login_catalog(tmp_path, "openai", ["gpt-4o-mini"])
    monkeypatch.setenv("PI_CODING_AGENT_DIR", str(tmp_path))

    with caplog.at_level(logging.WARNING, logger="triune.harnesses.pi_native.credentials"):
        provider = creds.resolve_pi_native_provider(
            model="openai/gpt-4o-mini", config_loader=_openrouter_default_pi_config
        )

    assert provider is None
    assert any(
        rec.levelno == logging.WARNING and "openai/gpt-4o-mini" in rec.getMessage()
        for rec in caplog.records
    )


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-6506150fe6b05d"
)
def test_resolve_configured_provider_prefix_wins_over_pi_own_login(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    seed_pi_own_login_catalog(tmp_path, "openrouter", ["gpt-4o-mini"])
    monkeypatch.setenv("PI_CODING_AGENT_DIR", str(tmp_path))

    provider = creds.resolve_pi_native_provider(
        model="openrouter/gpt-4o-mini", config_loader=_openrouter_default_pi_config
    )

    assert provider is not None
    assert provider.model == "gpt-4o-mini"


@pytest.mark.parametrize(
    ("provider_id", "model_id"), [("openai-codex", "gpt-5.6-sol"), ("openai", "gpt-4o")]
)
@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-df26909ab591a5"
)
def test_resolve_managed_selection_stays_managed_despite_pi_own_login_collision(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, provider_id: str, model_id: str
) -> None:
    """An explicit managed pick keeps managed routing even if Pi's login serves the same id."""
    seed_pi_own_login_catalog(tmp_path, provider_id, [model_id])
    monkeypatch.setenv("PI_CODING_AGENT_DIR", str(tmp_path))

    provider = creds.resolve_pi_native_provider(
        model=f"triune/{provider_id}/{model_id}", config_loader=_openrouter_default_pi_config
    )

    assert provider is not None
    assert provider.model == f"{provider_id}/{model_id}"


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-1e10ba47e67cf5"
)
def test_subscription_default_returns_none() -> None:
    """A subscription (CLI-login) default isn't reusable by Pi → None."""
    config = {"providers": {"claude": {"kind": "subscription", "default": True, "cli": "claude"}}}
    assert creds.resolve_pi_native_provider(config_loader=lambda: config) is None


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-543197a968bd29"
)
def test_pi_native_subscription_returns_none() -> None:
    """A pi subscription as the pi-surface default returns None.

    ``kind="subscription", cli="pi"`` signals "use Pi's own native auth".
    When it is configured as the pi-surface default,
    ``resolve_pi_native_provider`` returns ``None`` so Pi reads from its
    own ``~/.pi/agent`` without a Triune-managed ``models.json``.
    """
    config = {
        "providers": {"pi-subscription": {"kind": "subscription", "cli": "pi", "default": "pi"}}
    }
    assert creds.resolve_pi_native_provider(config_loader=lambda: config) is None


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-74aca2a5694243"
)
def test_no_providers_returns_none() -> None:
    """No configured providers → None (Pi uses its own login)."""
    assert creds.resolve_pi_native_provider(config_loader=dict) is None


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-82a9d7d992ceba"
)
def test_malformed_config_error_is_visible() -> None:
    def _boom() -> dict[str, object]:
        raise RuntimeError("bad config")

    with pytest.raises(RuntimeError, match="bad config"):
        creds.resolve_pi_native_provider(config_loader=_boom)


def test_unresolvable_secret_blocks_launch(monkeypatch: pytest.MonkeyPatch) -> None:
    """A missing credential must not change who pays for inference."""
    monkeypatch.delenv("PI_NATIVE_AUDIT_UNSET_KEY", raising=False)
    config = {
        "providers": {
            "anthropic": {
                "kind": "key",
                "default": True,
                "anthropic": {
                    "base_url": "https://api.anthropic.com",
                    "api_key": "$PI_NATIVE_AUDIT_UNSET_KEY",
                },
            }
        }
    }
    with pytest.raises(TriuneError, match="PI_NATIVE_AUDIT_UNSET_KEY"):
        creds.resolve_pi_native_provider(model="claude-test", config_loader=lambda: config)


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-ec58c63763d3f6"
)
def test_to_models_config_shape() -> None:
    """The rendered models.json carries baseUrl/api/apiKey/models (+authHeader)."""
    provider = creds.PiProviderConfig(
        provider_id="triune",
        base_url="https://example.test/anthropic",
        api="anthropic-messages",
        model="claude-sonnet-4-6",
        api_key="!get-token",
        auth_header=True,
    )
    cfg = provider.to_models_config()
    entry = cfg["providers"]["triune"]
    assert entry["baseUrl"] == "https://example.test/anthropic"
    assert entry["api"] == "anthropic-messages"
    assert entry["apiKey"] == "!get-token"
    assert entry["authHeader"] is True
    assert entry["models"] == [
        {
            "id": "claude-sonnet-4-6",
            "input": ["text", "image"],
            "reasoning": True,
            "compat": {"forceAdaptiveThinking": True},
        }
    ]


def test_write_models_config_is_owner_only(tmp_path: Path) -> None:
    """models.json is written 0600 in a 0700 dir (it may hold a literal key)."""
    provider = creds.PiProviderConfig(
        provider_id="triune",
        base_url="https://api.anthropic.com",
        api="anthropic-messages",
        model="claude-sonnet-4-6",
        api_key="sk-secret",
        auth_header=False,
    )
    agent_dir = tmp_path / "pi-agent"
    path = creds.write_pi_models_config(agent_dir, provider)

    assert path == agent_dir / "models.json"
    assert stat.S_IMODE(path.stat().st_mode) == 0o600
    assert stat.S_IMODE(agent_dir.stat().st_mode) == 0o700
    written = json.loads(path.read_text(encoding="utf-8"))
    assert written["providers"]["triune"]["apiKey"] == "sk-secret"


@pytest.mark.parametrize(
    ("command", "kind", "token"),
    [
        ("printf 'private-token' | tr a-z A-Z", "ok", "PRIVATE-TOKEN"),
        ("printf private-token; echo private-error >&2; exit 7", "failed_exit", ""),
        ("printf '  '", "empty", ""),
        ("printf '\\377'", "invalid_output", ""),
        ("sleep 20", "timeout", ""),
        ("", "invalid_command", ""),
    ],
)
def test_generated_token_command_reports_only_safe_results(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, command: str, kind: str, token: str
) -> None:
    if os.name != "posix" or shutil.which("node") is None:
        pytest.skip("the native Pi token wrapper requires POSIX and Node")
    if kind == "timeout":
        monkeypatch.setattr(auth_command, "AUTH_TIMEOUT_MS", 500)
    provider = creds.PiProviderConfig(
        provider_id="triune",
        base_url="http://localhost/v1",
        api="openai-completions",
        model="mock-auth",
        api_key="!" + command,
        auth_header=True,
    )
    rendered = provider.to_models_config()
    agent = tmp_path / "agent with spaces"
    written = json.loads(creds.write_pi_models_config(agent, provider, rendered).read_text())
    assert rendered["providers"]["triune"]["apiKey"] == "!" + command
    wrapped = written["providers"]["triune"]["apiKey"]
    assert "private-token" not in wrapped
    result = subprocess.run(
        wrapped[1:],
        shell=True,
        capture_output=True,
        text=True,
        timeout=12,
        env={**os.environ, "TRIUNE_PI_NATIVE_PID": "123"},
    )
    assert result.returncode == (0 if kind == "ok" else 1)
    assert result.stdout == token
    assert result.stderr == ""
    auth_dir = agent / auth_command.AUTH_DIR_NAME
    status = next(auth_dir.glob("*.result.json"))
    payload = json.loads(status.read_text())
    assert payload["kind"] == kind
    assert payload["piPid"] == 123
    assert "private-" not in status.read_text()
    for file in auth_dir.iterdir():
        assert stat.S_IMODE(file.stat().st_mode) == 0o600


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-100bb10fac0b02"
)
def test_provider_launch_returns_env_and_args(tmp_path: Path) -> None:
    """pi_native_provider_launch writes config and returns the env + CLI args."""
    provider = creds.PiProviderConfig(
        provider_id="triune",
        base_url="https://api.anthropic.com",
        api="anthropic-messages",
        model="claude-sonnet-4-6",
        api_key="sk-secret",
        auth_header=False,
    )
    agent_dir = tmp_path / "pi-agent"
    env, args, _warning = creds.pi_native_provider_launch(agent_dir, provider)

    assert env == {creds.PI_CODING_AGENT_DIR_ENV_VAR: str(agent_dir)}
    assert args == ["--provider", "triune", "--model", "claude-sonnet-4-6"]
    assert (agent_dir / "models.json").exists()


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-b6bf2ba4049fea"
)
def test_provider_launch_passes_reasoning_effort_as_thinking(tmp_path: Path) -> None:
    """A session effort becomes ``--thinking <level>`` on the primary provider."""
    provider = creds.PiProviderConfig(
        provider_id="triune",
        base_url="https://api.anthropic.com",
        api="anthropic-messages",
        model="claude-sonnet-4-6",
        api_key="sk-secret",
        auth_header=False,
    )

    _env, args, warning = creds.pi_native_provider_launch(tmp_path / "pi-agent", provider, "high")

    assert args[-2:] == ["--thinking", "high"]
    assert warning is None


@pytest.mark.parametrize(
    ("effort", "expected"),
    [
        ("none", ["--thinking", "off"]),
        ("off", ["--thinking", "off"]),
        ("ultra", ["--thinking", "max"]),
        ("Mode+β@2", ["--thinking", "Mode+β@2"]),
        ("default", []),
        (None, []),
    ],
)
@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-8123135ae82fd3"
)
def test_provider_launch_effort_edge_values(
    tmp_path: Path, effort: str | None, expected: list[str]
) -> None:
    """``none`` becomes pi's ``off``; a clear value omits the flag entirely."""
    provider = creds.PiProviderConfig(
        provider_id="triune",
        base_url="https://api.anthropic.com",
        api="anthropic-messages",
        model="claude-sonnet-4-6",
        api_key="sk-secret",
        auth_header=False,
    )

    _env, args, warning = creds.pi_native_provider_launch(tmp_path / "pi-agent", provider, effort)

    assert args[4:] == expected
    assert warning is None


@pytest.mark.parametrize(
    ("effort", "expected"),
    [
        ("high", ["--thinking", "high"]),
        ("none", ["--thinking", "off"]),
        ("default", []),
        (None, []),
    ],
)
@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-92f0db381be3df"
)
def test_provider_launch_gateway_routed_model_preserves_effort(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, effort: str | None, expected: list[str]
) -> None:
    """A configured gateway preserves the requested reasoning level."""
    provider = creds.resolve_pi_native_provider(config_loader=_openai_gateway_config)
    assert provider is not None
    monkeypatch.setattr(
        "triune.inner.pi_settings.prepare_managed_pi_agent_dir",
        lambda *_args, **_kwargs: None,
    )

    _env, args, warning = creds.pi_native_provider_launch(tmp_path / "pi-agent", provider, effort)

    assert args[4:] == expected
    assert warning is None


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-8d6e5bc257aa35"
)
def test_pi_native_provider_launch_namespaced_model_uses_qualified_arg(
    tmp_path: Path,
) -> None:
    """A model id containing '/' is passed as 'provider/model' to avoid mis-routing.

    Pi's arg parser treats 'provider/model' in --model as a provider override.
    When the model id itself contains a slash (e.g. an OpenRouter-namespaced
    id like 'moonshotai/kimi-k2.5'), passing it bare as --model causes Pi to
    route to the builtin 'moonshotai' provider (which has no API key) rather
    than our custom 'triune' provider. The fix qualifies the arg as
    'triune/moonshotai/kimi-k2.5' so Pi's findExactModelReferenceMatch
    finds the canonical form under our provider.
    """
    provider = creds.PiProviderConfig(
        provider_id="triune",
        base_url="https://openrouter.ai/api/v1",
        api="openai-completions",
        model="moonshotai/kimi-k2.5",
        api_key="sk-or-secret",
        auth_header=False,
    )
    agent_dir = tmp_path / "pi-agent"
    _env, args, _warning = creds.pi_native_provider_launch(agent_dir, provider)

    assert args == ["--provider", "triune", "--model", "triune/moonshotai/kimi-k2.5"]


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-d1e17c9200e8a0"
)
def test_provider_launch_accepts_provider_qualified_selection(tmp_path: Path) -> None:
    """Select another model registered on the same endpoint."""
    provider = creds.resolve_pi_native_provider(
        config_loader=lambda: _openai_gateway_config(fast="gpt-5-mini")
    )
    assert provider is not None
    _, args, _ = creds.pi_native_provider_launch(
        tmp_path / "pi-agent", provider, selection="triune/gpt-5-mini"
    )
    assert args == ["--provider", "triune", "--model", "gpt-5-mini"]


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-52c4dba0d554f0"
)
def test_inline_gateway_default_preserves_requested_thinking(tmp_path: Path) -> None:
    provider = creds.resolve_pi_native_provider(config_loader=_openai_gateway_config)
    assert provider is not None
    _, args, warning = creds.pi_native_provider_launch(
        tmp_path / "pi-agent", provider, reasoning_effort="high"
    )
    assert args == ["--provider", "triune", "--model", "gpt-5", "--thinking", "high"]
    assert warning is None


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-e0bb1b4d6df238"
)
def test_provider_launch_rejects_unavailable_qualified_selection(tmp_path: Path) -> None:
    """A stale picker value must not silently launch the provider default."""
    provider = creds.PiProviderConfig(
        provider_id="triune",
        base_url="https://api.anthropic.com",
        api="anthropic-messages",
        model="claude-sonnet-4-6",
        api_key="sk-secret",
        auth_header=False,
    )
    agent_dir = tmp_path / "pi-agent"

    with pytest.raises(ValueError, match="not available"):
        creds.pi_native_provider_launch(
            agent_dir,
            provider,
            selection="triune-openai/gpt-missing",
        )

    assert not agent_dir.exists()


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-4aa8c918aa3366"
)
def test_key_provider_model_options_list_the_live_anthropic_listing(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """A key/gateway provider's picker rows come from its live model listing.

    The pre-launch picker renders the resolved provider's ``models.json``;
    for key/gateway providers that config carried only the configured
    default (one row), so the picker offered exactly one model while the
    endpoint serves several. The listing must be fetched live via the
    model-catalog fetchers — using its own endpoint — with
    the configured default still present (it launches offline).
    """
    config = {
        "providers": {
            "zai": {
                "kind": "gateway",
                "default": True,
                "anthropic": {
                    "base_url": "https://gw.example.com/anthropic",
                    "api_key": "sk-test-literal",
                    "models": {"default": "glm-5.3"},
                },
            }
        }
    }

    def _handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(
            200,
            json={"data": [{"id": "glm-5.3"}, {"id": "glm-5.3-flash"}, {"id": "glm-5.2"}]},
        )

    options = creds.pi_native_model_options(
        config_loader=lambda: config, transport=httpx.MockTransport(_handler)
    )

    assert {o["model"] for o in options} == {
        "triune/glm-5.3",
        "triune/glm-5.3-flash",
        "triune/glm-5.2",
    }


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-bca50a5f8b9bf1"
)
def test_key_provider_model_options_list_the_live_openai_listing(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """An openai-family key/gateway provider lists its /v1/models rows too."""
    config = {
        "providers": {
            "deepseek": {
                "kind": "key",
                "default": True,
                "openai": {
                    "base_url": "https://gw.example.com/v1",
                    "api_key": "sk-test-literal",
                    "wire_api": "chat",
                    "models": {"default": "deepseek-flash"},
                },
            }
        }
    }

    def _handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(
            200,
            json={"data": [{"id": "deepseek-flash"}, {"id": "deepseek-v4-pro"}]},
        )

    options = creds.pi_native_model_options(
        config_loader=lambda: config, transport=httpx.MockTransport(_handler)
    )

    assert {o["model"] for o in options} == {
        "triune/deepseek-flash",
        "triune/deepseek-v4-pro",
    }


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-38ac949a8100dd"
)
def test_key_provider_model_options_degrade_to_default_when_listing_fails(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """An unreachable listing endpoint degrades to the configured default.

    The launch picker must not hard-fail when the vendor's /models endpoint
    is offline or rejects the key: the configured default model still
    launches, exactly as it did before live listing existed.
    """

    def _handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(401, json={"error": "bad key"})

    config = {
        "providers": {
            "zai": {
                "kind": "gateway",
                "default": True,
                "anthropic": {
                    "base_url": "https://gw.example.com/anthropic",
                    "api_key": "sk-test-literal",
                    "models": {"default": "glm-5.3"},
                },
            }
        }
    }

    options = creds.pi_native_model_options(
        config_loader=lambda: config, transport=httpx.MockTransport(_handler)
    )

    assert {o["model"] for o in options} == {"triune/glm-5.3"}


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-43fe030781e9f9"
)
def test_pi_native_model_options_lists_only_managed_models(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Pre-launch choices come only from the provider built by ``triune setup``.

    The configured model is the one Pi opens without a selection, so its row
    alone is the default.
    """
    provider = creds.PiProviderConfig(
        provider_id="triune",
        base_url="https://api.anthropic.com",
        api="anthropic-messages",
        model="claude-sonnet-4-6",
        api_key="sk-secret",
        auth_header=False,
        picker_models=(creds.ScopableModel("triune-openai", "gpt-5.6-sol", "GPT 5.6 Sol"),),
    )
    monkeypatch.setattr(creds, "resolve_pi_native_provider", lambda: provider)

    assert creds.pi_native_model_options() == [
        {
            "id": "triune-openai/gpt-5.6-sol",
            "model": "triune-openai/gpt-5.6-sol",
            "displayName": "GPT 5.6 Sol",
            "isDefault": False,
        },
        {
            "id": "triune/claude-sonnet-4-6",
            "model": "triune/claude-sonnet-4-6",
            "displayName": "claude-sonnet-4-6",
            "isDefault": True,
        },
    ]


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-a102b09373b35c"
)
def test_pi_native_model_options_default_row_is_the_no_selection_launch(tmp_path: Path) -> None:
    config = _openai_gateway_config(fast="gpt-5-mini")
    options = creds.pi_native_model_options(config_loader=lambda: config)
    provider = creds.resolve_pi_native_provider(config_loader=lambda: config)
    assert provider is not None
    _, args, _ = creds.pi_native_provider_launch(tmp_path / "pi-agent", provider)
    assert [o["id"] for o in options if o["isDefault"]] == [f"{args[1]}/{args[3]}"]


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-80714f8b1f5d85"
)
def test_openai_chat_wire_api_resolves_to_completions(monkeypatch: pytest.MonkeyPatch) -> None:
    """An OpenAI family with wire_api: chat → openai-completions API.

    This tests the fix for the DeepInfra bug where pi-native was ignoring
    the wire_api setting and always using openai-responses. Providers like
    DeepInfra implement Chat Completions (/v1/openai/chat/completions) but
    not the Responses API (/v1/openai/responses returns 404).
    """
    # Set a fake API key in the environment for testing
    monkeypatch.setenv("OPENAI_API_KEY", "sk-test-deepinfra-key")

    config = {
        "providers": {
            "deepinfra": {
                "kind": "gateway",
                "default": True,
                "openai": {
                    "base_url": "https://api.deepinfra.com/v1/openai",
                    "api_key": "$OPENAI_API_KEY",
                    "wire_api": "chat",
                    "models": {"default": "zai-org/GLM-4.7"},
                },
            }
        }
    }
    provider = creds.resolve_pi_native_provider(config_loader=lambda: config)
    assert provider is not None
    # wire_api: chat should resolve to openai-completions, not openai-responses
    assert provider.api == "openai-completions", (
        f"Expected openai-completions but got {provider.api} "
        f"(wire_api:chat should use chat completions API, not responses)"
    )
    assert provider.base_url == "https://api.deepinfra.com/v1/openai"
    assert provider.model == "zai-org/GLM-4.7"
    assert provider.api_key == "sk-test-deepinfra-key"  # Resolved from environment
    assert provider.auth_header is False


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-4e9ea289ff8b63"
)
def test_openai_responses_wire_api_default() -> None:
    """An OpenAI family without wire_api (or wire_api: responses) → openai-responses API.

    When wire_api is not set or set to "responses", the default behavior
    should be to use the OpenAI Responses API.
    """
    config = {
        "providers": {
            "openai-gateway": {
                "kind": "gateway",
                "default": True,
                "openai": {
                    "base_url": "https://api.openai.com/v1",
                    "api_key": "sk-test",
                    "models": {"default": "gpt-4o"},
                },
            }
        }
    }
    provider = creds.resolve_pi_native_provider(config_loader=lambda: config)
    assert provider is not None
    # Default (no wire_api) should use openai-responses
    assert provider.api == "openai-responses"
    assert provider.base_url == "https://api.openai.com/v1"
    assert provider.model == "gpt-4o"


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-459f612679f2e5"
)
def test_openai_responses_wire_api_explicit() -> None:
    """An OpenAI family with wire_api: responses → openai-responses API.

    When wire_api is explicitly set to "responses", it should use the
    OpenAI Responses API.
    """
    config = {
        "providers": {
            "openai-gateway": {
                "kind": "gateway",
                "default": True,
                "openai": {
                    "base_url": "https://api.openai.com/v1",
                    "api_key": "sk-test",
                    "wire_api": "responses",
                    "models": {"default": "gpt-4o"},
                },
            }
        }
    }
    provider = creds.resolve_pi_native_provider(config_loader=lambda: config)
    assert provider is not None
    # Explicit wire_api: responses should use openai-responses
    assert provider.api == "openai-responses"
    assert provider.base_url == "https://api.openai.com/v1"
    assert provider.model == "gpt-4o"


def _codex_only_config() -> dict[str, object]:
    """A custom provider configured exclusively in Codex."""
    return {
        "providers": {
            "custom-codex": {
                "kind": "cli-config",
                "default": True,
                "cli": "codex",
                "model_provider": "custom",
                "display_name": "My Endpoint",
            },
        }
    }


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-398f1856d5e648"
)
def test_cli_config_is_not_used_for_native_pi() -> None:
    assert creds.resolve_pi_native_provider(config_loader=_codex_only_config) is None


def test_cli_config_does_not_shadow_an_explicit_pi_endpoint() -> None:
    config = _codex_only_config()
    config["providers"].update(_openai_gateway_config()["providers"])
    provider = creds.resolve_pi_native_provider(config_loader=lambda: config)
    assert provider is not None
    assert provider.base_url == "https://endpoint.example.test/v1"


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-8a92ecc1fd5cf1"
)
def test_anthropic_family_ignores_wire_api() -> None:
    """The Anthropic family always uses anthropic-messages, ignoring wire_api.

    The wire_api setting is only meaningful for the OpenAI family.
    """
    config = {
        "providers": {
            "anthropic": {
                "kind": "key",
                "default": True,
                "anthropic": {
                    "base_url": "https://api.anthropic.com",
                    "api_key": "sk-test",
                    "wire_api": "chat",  # Should be ignored for Anthropic
                    "models": {"default": "claude-4"},
                },
            }
        }
    }
    provider = creds.resolve_pi_native_provider(config_loader=lambda: config)
    assert provider is not None
    # Anthropic should always use anthropic-messages, not affected by wire_api
    assert provider.api == "anthropic-messages"
    assert provider.base_url == "https://api.anthropic.com"
    assert provider.model == "claude-4"
    assert provider.api_key == "sk-test"


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-eeade611fca656"
)
def test_model_override_beats_inline_family_default() -> None:
    """A session model override wins over an inline family's default model."""
    config = {
        "providers": {
            "anthropic": {
                "kind": "key",
                "default": True,
                "anthropic": {
                    "base_url": "https://api.anthropic.com",
                    "api_key": "sk-test",
                    "models": {"default": "claude-sonnet-4-6"},
                },
            }
        }
    }
    provider = creds.resolve_pi_native_provider(
        model="claude-opus-4-7", config_loader=lambda: config
    )
    assert provider is not None
    assert provider.model == "claude-opus-4-7"
    cfg = provider.to_models_config()
    entry = cfg["providers"]["triune"]["models"][0]
    assert entry["id"] == "claude-opus-4-7"
    # The entry now carries full metadata (input, reasoning) rather than a bare id.
    assert entry.get("reasoning") is True


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-8b592370e7c77d"
)
def test_inline_family_passes_non_mechanical_override_through() -> None:
    """Keep the endpoint namespace in the selected model ID."""
    config = {
        "providers": {
            "deepinfra": {
                "kind": "gateway",
                "default": True,
                "openai": {
                    "base_url": "https://api.deepinfra.com/v1/openai",
                    "api_key": "sk-test",
                    "wire_api": "chat",
                    "models": {"default": "zai-org/GLM-4.7"},
                },
            }
        }
    }
    provider = creds.resolve_pi_native_provider(
        model="zai-org/GLM-4.7", config_loader=lambda: config
    )
    assert provider is not None
    assert provider.model == "zai-org/GLM-4.7"
    cfg = provider.to_models_config()
    entry = cfg["providers"]["triune"]["models"][0]
    assert entry["id"] == "zai-org/GLM-4.7"
    # The entry now carries input metadata rather than a bare id-only dict.


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-33e00b73029542"
)
def test_inline_family_configured_gateway_default_survives_verbatim() -> None:
    """Use the exact configured deployment name on a translating proxy."""
    config = {
        "providers": {
            "translating-proxy": {
                "kind": "gateway",
                "default": ["pi"],
                "anthropic": {
                    "base_url": "http://127.0.0.1:8399/proxy/anthropic",
                    "api_key": "local",
                    "models": {"default": "team/claude-production"},
                },
            }
        }
    }
    provider = creds.resolve_pi_native_provider(config_loader=lambda: config)
    assert provider is not None
    assert provider.api == "anthropic-messages"
    assert provider.model == "team/claude-production"
    cfg = provider.to_models_config()
    assert cfg["providers"]["triune"]["models"][0]["id"] == "team/claude-production"


# ── Cross-family routing: a known-family model served over the other family's
#    wire must carry a routing warning; own-family and "other"-token routing
#    stays silent. ──────────────────────────────────────────────────────────


def _openai_only_gateway(default_model: str = "claude-fable-5-1") -> dict[str, object]:
    """A ``kind: gateway`` provider exposing only an openai (chat) family."""
    return {
        "providers": {
            "test-gateway": {
                "kind": "gateway",
                "default": ["pi"],
                "openai": {
                    "base_url": "https://gw.invalid/openai",
                    "api_key": "test-gateway-key",
                    "wire_api": "chat",
                    "models": {"default": default_model},
                },
            }
        }
    }


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-15cfc60847223d"
)
def test_claude_override_on_openai_only_gateway_carries_routing_warning() -> None:
    """A Claude override falling through to an openai family warns.

    The fallthrough still resolves (a protocol-translating proxy may serve
    it), but a raw passthrough gateway 404s every turn, so the resolution
    must not be silent.
    """
    provider = creds.resolve_pi_native_provider(
        model="claude-fable-5-1", config_loader=lambda: _openai_only_gateway()
    )
    assert provider is not None
    assert provider.api == "openai-completions"
    assert provider.credential_warning is not None
    assert "claude-fable-5-1" in provider.credential_warning
    assert "anthropic" in provider.credential_warning


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-2cdf3fc6ab19c8"
)
def test_claude_family_default_on_openai_only_gateway_carries_routing_warning() -> None:
    """The configured family default is warned about too, not just overrides.

    The reported journey configures ``openai.models.default`` as a Claude id
    and launches with no override; the misroute must still be flagged.
    """
    provider = creds.resolve_pi_native_provider(config_loader=lambda: _openai_only_gateway())
    assert provider is not None
    assert provider.api == "openai-completions"
    assert provider.credential_warning is not None
    assert "claude-fable-5-1" in provider.credential_warning


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-b4b06973cf7891"
)
def test_gpt_on_anthropic_only_gateway_carries_routing_warning() -> None:
    """The inverse direction warns too: a GPT id over an Anthropic wire."""
    config = {
        "providers": {
            "proxy": {
                "kind": "gateway",
                "default": True,
                "anthropic": {
                    "base_url": "https://litellm.internal.example.com/anthropic",
                    "api_key": "sk-a",
                },
            }
        }
    }
    provider = creds.resolve_pi_native_provider(model="gpt-5-5", config_loader=lambda: config)
    assert provider is not None
    assert provider.api == "anthropic-messages"
    assert provider.credential_warning is not None
    assert "gpt-5-5" in provider.credential_warning


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-fb4d04030fdc77"
)
def test_own_family_routing_has_no_warning() -> None:
    """A Claude model served by an anthropic family resolves silently."""
    config = {
        "providers": {
            "test-gateway": {
                "kind": "gateway",
                "default": ["pi"],
                "anthropic": {
                    "base_url": "https://gw.invalid/anthropic",
                    "api_key": "test-gateway-key",
                    "models": {"default": "claude-fable-5-1"},
                },
            }
        }
    }
    provider = creds.resolve_pi_native_provider(
        model="claude-fable-5-1", config_loader=lambda: config
    )
    assert provider is not None
    assert provider.api == "anthropic-messages"
    assert provider.credential_warning is None


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-d78d67e295d319"
)
def test_other_token_fallthrough_stays_silent() -> None:
    """An id with no known family keeps the silent LiteLLM-passthrough intent."""
    config = {
        "providers": {
            "proxy": {
                "kind": "gateway",
                "default": True,
                "anthropic": {
                    "base_url": "https://litellm.internal.example.com/anthropic",
                    "api_key": "sk-a",
                },
            }
        }
    }
    provider = creds.resolve_pi_native_provider(
        model="gemini-3-5-flash", config_loader=lambda: config
    )
    assert provider is not None
    assert provider.api == "anthropic-messages"
    assert provider.credential_warning is None


# ── Provider-qualified overrides: a ``provider/`` prefix naming a configured
#    triune provider selects that provider's model; any other slash id is
#    the endpoint's own model naming and stays verbatim. ────────────────────


def _messages_proxy() -> dict[str, object]:
    """A ``kind: gateway`` pi default whose anthropic family serves Claude."""
    return {
        "providers": {
            "messages-proxy": {
                "kind": "gateway",
                "default": ["pi"],
                "anthropic": {
                    "base_url": "https://gw.invalid/anthropic",
                    "api_key": "test-gateway-key",
                    "models": {"default": "region-west-claude"},
                },
            }
        }
    }


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-d55b52f81fec1d"
)
def test_provider_qualified_override_split_to_configured_provider() -> None:
    """An override qualified by the configured provider's name is split.

    The web model picker emits ``<provider>/<model>`` values qualified by the
    triune provider name; registering that verbatim renders a slash id no
    endpoint serves. Splitting is silent: the named provider is exactly the
    one serving the session.
    """
    provider = creds.resolve_pi_native_provider(
        model="messages-proxy/region-west-claude",
        config_loader=_messages_proxy,
    )
    assert provider is not None
    # Prefix split; the gateway-kind provider keeps the id verbatim.
    assert provider.model == "region-west-claude"
    assert provider.credential_warning is None
    assert provider.model_notice is None
    cfg = provider.to_models_config()
    ids = [m["id"] for prov in cfg["providers"].values() for m in prov["models"]]
    assert not [mid for mid in ids if "/" in mid]


@pytest.mark.parametrize("pi_login_serves_reference", [False, True])
@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-bfe63e94e02300"
)
def test_override_qualified_by_other_configured_provider_selects_its_endpoint(
    pi_login_serves_reference: bool, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A named provider wins over both the default and a matching native login."""
    if pi_login_serves_reference:
        seed_pi_own_login_catalog(tmp_path, "other-gw", ["region-west-claude"])
        monkeypatch.setenv("PI_CODING_AGENT_DIR", str(tmp_path))
    config = _messages_proxy()
    config["providers"]["other-gw"] = {
        "kind": "gateway",
        "anthropic": {
            "base_url": "https://other.invalid/anthropic",
            "api_key": "other-key",
            "models": {"default": "region-west-claude"},
        },
    }
    provider = creds.resolve_pi_native_provider(
        model="other-gw/region-west-claude", config_loader=lambda: config
    )
    assert provider is not None
    assert provider.model == "region-west-claude"
    assert provider.credential_warning is None
    assert provider.base_url == "https://other.invalid/anthropic"
    assert provider.api_key == "other-key"


@pytest.mark.parametrize(
    "model_id",
    ["zai-org/GLM-4.7", "openai/gpt-4o", "moonshotai/kimi-k2.6"],
)
@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-15d368f667e94a"
)
def test_vendor_namespaced_model_id_is_not_split(model_id: str) -> None:
    """A slash id whose prefix is no configured provider survives untouched.

    OpenRouter/LiteLLM-style endpoints route by vendor-namespaced ids
    (``openai/gpt-4o``, ``moonshotai/kimi-k2.6``, ``zai-org/GLM-4.7``); the
    prefix is the endpoint's model namespace, not a provider reference — no
    strip, no warning.
    """
    config = {
        "providers": {
            "deepinfra": {
                "kind": "gateway",
                "default": True,
                "openai": {
                    "base_url": "https://api.deepinfra.com/v1/openai",
                    "api_key": "sk-test",
                    "wire_api": "chat",
                    "models": {"default": model_id},
                },
            }
        }
    }
    provider = creds.resolve_pi_native_provider(model=model_id, config_loader=lambda: config)
    assert provider is not None
    assert provider.model == model_id
    assert provider.credential_warning is None


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-eed0273481a7d4"
)
def test_vendor_namespaced_claude_id_is_not_split() -> None:
    """``anthropic/claude-…`` on an anthropic family passes through verbatim."""
    config = {
        "providers": {
            "openrouter": {
                "kind": "gateway",
                "default": True,
                "anthropic": {
                    "base_url": "https://openrouter.invalid/anthropic",
                    "api_key": "sk-test",
                    "models": {"default": "anthropic/claude-opus-4-8"},
                },
            }
        }
    }
    provider = creds.resolve_pi_native_provider(
        model="anthropic/claude-opus-4-8", config_loader=lambda: config
    )
    assert provider is not None
    assert provider.model == "anthropic/claude-opus-4-8"
    assert provider.credential_warning is None


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-12bcf26b0380f9"
)
def test_gateway_override_keeps_deployment_id_for_anthropic_family() -> None:
    """An Anthropic gateway may use a custom deployment ID."""
    config = {
        "providers": {
            "test-gateway": {
                "kind": "gateway",
                "default": ["pi"],
                "anthropic": {
                    "base_url": "https://gw.invalid/anthropic",
                    "api_key": "test-gateway-key",
                    "models": {"default": "region-west-claude"},
                },
            }
        }
    }
    provider = creds.resolve_pi_native_provider(
        model="region-west-claude", config_loader=lambda: config
    )
    assert provider is not None
    assert provider.api == "anthropic-messages"
    assert provider.model == "region-west-claude"
    assert provider.credential_warning is None
    cfg = provider.to_models_config()
    assert "region-west-claude" in [m["id"] for m in cfg["providers"]["triune"]["models"]]


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-24aee60d23861a"
)
def test_local_kind_override_passes_through_verbatim() -> None:
    """A local-kind provider serves its own inventory; overrides pass through."""
    config = {
        "providers": {
            "vllm": {
                "kind": "local",
                "default": True,
                "openai": {
                    "base_url": "http://127.0.0.1:8000/v1",
                    "api_key": "local",
                    "wire_api": "chat",
                    "models": {"default": "local/model-q4"},
                },
            }
        }
    }
    provider = creds.resolve_pi_native_provider(
        model="local/model-q4", config_loader=lambda: config
    )
    assert provider is not None
    assert provider.model == "local/model-q4"


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-bf7e03b78b14f8"
)
def test_anthropic_protocol_proxy_serves_non_claude_model() -> None:
    """An Anthropic-protocol proxy may serve non-Claude IDs."""
    config = {
        "providers": {
            "proxy": {
                "kind": "gateway",
                "default": True,
                "anthropic": {
                    "base_url": "https://litellm.internal.example.com/anthropic",
                    "api_key": "sk-proxy",
                },
            }
        }
    }

    provider = creds.resolve_pi_native_provider(
        model="zai-org/GLM-4.7", config_loader=lambda: config
    )
    assert provider is not None
    assert provider.api == "anthropic-messages"

    cfg = provider.to_models_config()
    assert [m["id"] for m in cfg["providers"]["triune"]["models"]] == ["zai-org/GLM-4.7"]
    assert provider.unroutable_model_warning() is None


def _dual_family_config(anthropic: bool = True, openai: bool = True) -> dict[str, object]:
    """A proxy entry exposing an Anthropic surface, an OpenAI surface, or both."""
    proxy: dict[str, object] = {"kind": "gateway", "default": True}
    if anthropic:
        proxy["anthropic"] = {
            "base_url": "https://litellm.internal.example.com/anthropic",
            "api_key": "sk-a",
        }
    if openai:
        proxy["openai"] = {
            "base_url": "https://litellm.internal.example.com/v1",
            "api_key": "sk-o",
        }
    return {"providers": {"proxy": proxy}}


@pytest.mark.parametrize(
    ("wire", "openai_id", "api"),
    [
        ("chat", "triune-completions", "openai-completions"),
        ("responses", "triune-openai", "openai-responses"),
    ],
)
def test_mixed_picker_launch_isolates_endpoint_credentials(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, wire: str, openai_id: str, api: str
) -> None:
    """Resolve both picker choices without requiring the unselected family's secret."""
    config = _dual_family_config()
    proxy = config["providers"]["proxy"]
    proxy["anthropic"].update(
        api_key="$PI_TEST_A", models={"default": "opaque-a", "fast": "opaque-b"}
    )
    proxy["openai"].update(
        api_key="$PI_TEST_O", wire_api=wire, models={"default": "team/opaque-o"}
    )
    config["inference"] = {
        "harnesses": {
            "pi-native": {
                "provider": "proxy",
                "default_model": "opaque-a",
                "model_allowlist": ["opaque-a", "opaque-b", "team/opaque-o"],
            }
        }
    }
    monkeypatch.setenv("PI_TEST_A", "synthetic-a")
    monkeypatch.delenv("PI_TEST_O", raising=False)
    options = creds.pi_native_model_options(config_loader=lambda: config)
    assert {row["id"] for row in options} == {
        "triune/opaque-a",
        "triune/opaque-b",
        f"{openai_id}/team/opaque-o",
    }
    assert [row["id"] for row in options if row["isDefault"]] == ["triune/opaque-a"]
    with pytest.raises(TriuneError, match="PI_TEST_O"):
        creds.resolve_pi_native_provider(model="team/opaque-o", config_loader=lambda: config)
    with pytest.raises(ValueError, match="not available"):
        creds.resolve_pi_native_provider(
            model="triune/team/opaque-o", config_loader=lambda: config
        )

    for pid, model, family, expected_api, key, expected_models in [
        (
            "triune",
            "opaque-b",
            "anthropic",
            "anthropic-messages",
            "synthetic-a",
            ["opaque-b", "opaque-a"],
        ),
        (openai_id, "team/opaque-o", "openai", api, "synthetic-o", ["team/opaque-o"]),
    ]:
        if family == "openai":
            monkeypatch.delenv("PI_TEST_A")
            monkeypatch.setenv("PI_TEST_O", key)
        pick = f"{pid}/{model}"
        provider = creds.resolve_pi_native_provider(model=pick, config_loader=lambda: config)
        assert provider is not None
        directory = tmp_path / pid
        launch = creds.pi_native_provider_launch(directory, provider, "high", selection=pick)
        assert launch.args == [
            "--provider",
            pid,
            "--model",
            pick if "/" in model else model,
            "--thinking",
            "high",
        ]
        assert launch.env["TRIUNE_PI_INFERENCE_BOUND"] == "1"
        rendered = json.loads((directory / "models.json").read_text())["providers"]
        assert list(rendered) == [pid]
        assert rendered[pid]["api"] == expected_api
        assert rendered[pid]["baseUrl"] == proxy[family]["base_url"]
        assert rendered[pid]["apiKey"] == key
        assert [row["id"] for row in rendered[pid]["models"]] == expected_models
        assert json.loads((directory / "settings.json").read_text())["enabledModels"] == [
            f"{pid}/{item}" for item in expected_models
        ]


def test_direct_auth_never_reuses_the_default_provider(tmp_path: Path) -> None:
    from triune.spec.types import ApiKeyAuth, ProviderAuth

    auth = ApiKeyAuth(api_key="fixture-$LITERAL", base_url="https://direct.example.test/team/v1")
    provider = creds.resolve_pi_native_provider(
        auth=auth, model="private/model", config_loader=_openai_gateway_config
    )
    assert provider is not None
    launch = creds.pi_native_provider_launch(tmp_path / "session", provider)
    assert provider.api_key == auth.api_key
    assert provider.base_url == auth.base_url
    assert auth.api_key not in repr(provider)
    assert auth.api_key not in repr(launch)
    with pytest.raises(ValueError, match="Unknown Pi provider"):
        creds.resolve_pi_native_provider(
            auth=ProviderAuth(name="missing"), model="model", config_loader=_openai_gateway_config
        )
    with pytest.raises(ValueError, match="separate directory"):
        creds.pi_native_provider_launch(creds.global_pi_agent_dir(), provider)
    assert not creds.global_pi_agent_dir().exists()


def test_explicit_command_is_used_only_by_its_endpoint(tmp_path: Path) -> None:
    """The picker and Pi each run the command, without handing it to the other family."""
    config = _dual_family_config()
    proxy = config["providers"]["proxy"]
    proxy["anthropic"] = {
        "base_url": "https://messages.example.test/tenant",
        "auth_command": "printf '%s' synthetic | tr a-z A-Z",
        "models": {"default": "claude-test"},
    }
    proxy["openai"]["models"] = {"default": "gpt-test"}
    requests = []

    def listing(request: httpx.Request) -> httpx.Response:
        requests.append(request)
        return httpx.Response(200, json={"data": []})

    creds.pi_native_model_options(
        config_loader=lambda: config, transport=httpx.MockTransport(listing)
    )
    assert len(requests) == 1
    assert str(requests[0].url) == "https://messages.example.test/tenant/v1/models"
    assert requests[0].headers["Authorization"] == "Bearer SYNTHETIC"
    provider = creds.resolve_pi_native_provider(config_loader=lambda: config)
    assert provider is not None
    directory = tmp_path / "session"
    launch = creds.pi_native_provider_launch(directory, provider)
    rendered = json.loads((directory / "models.json").read_text())["providers"]
    assert list(rendered) == ["triune"]
    assert rendered["triune"]["authHeader"] is True
    assert rendered["triune"]["baseUrl"] == proxy["anthropic"]["base_url"]
    assert rendered["triune"]["apiKey"].startswith("!")
    assert "synthetic" not in repr(launch)
    if os.name == "posix" and shutil.which("node"):
        assert creds._run_auth_command(rendered["triune"]["apiKey"][1:]) == "SYNTHETIC"
    other = creds.resolve_pi_native_provider(model="gpt-test", config_loader=lambda: config)
    assert other is not None and other.api_key == "sk-o"
    assert other.base_url == proxy["openai"]["base_url"]
    assert not other.auth_header


@pytest.mark.parametrize("config", [{"profile": "old"}, {"auth": {"type": "unsupported"}}])
def test_unsupported_global_auth_cannot_select_native_login(config: dict[str, object]) -> None:
    with pytest.raises(TriuneError):
        creds.resolve_pi_native_provider(config_loader=lambda: config)


@pytest.mark.parametrize(
    ("model", "expected_api", "expected_base_url"),
    [
        (
            "claude-sonnet-4-6",
            "anthropic-messages",
            "https://litellm.internal.example.com/anthropic",
        ),
        ("gpt-5-5", "openai-responses", "https://litellm.internal.example.com/v1"),
        ("glm-5-2", "openai-responses", "https://litellm.internal.example.com/v1"),
        # Tokens as "other", but no gateway serves it over Anthropic Messages.
        ("gemini-3-5-flash", "openai-responses", "https://litellm.internal.example.com/v1"),
        ("llama-4-maverick", "openai-responses", "https://litellm.internal.example.com/v1"),
    ],
)
@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-9fcbb3d81791b6"
)
def test_dual_family_provider_matches_model_family(
    model: str, expected_api: str, expected_base_url: str
) -> None:
    """A provider offering both surfaces serves each model from its own family.

    The family loop used to return on the first configured family, so a proxy
    with both surfaces sent every model to Anthropic Messages. A non-translating
    proxy rejects that and the turn hangs with no reply.
    """
    config = _dual_family_config()

    provider = creds.resolve_pi_native_provider(model=model, config_loader=lambda: config)

    assert provider is not None
    assert provider.api == expected_api
    assert provider.base_url == expected_base_url


@pytest.mark.parametrize(
    ("model", "anthropic", "openai", "expected_api"),
    [
        ("gpt-5-5", True, False, "anthropic-messages"),
        ("claude-sonnet-4-6", False, True, "openai-responses"),
    ],
)
@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-b8eb9283e9118e"
)
def test_single_family_provider_serves_any_model(
    model: str, anthropic: bool, openai: bool, expected_api: str
) -> None:
    """One configured family serves every model — it may be protocol-translating.

    Preferring the model's family must not become a requirement: a LiteLLM
    ``/anthropic`` passthrough serves GPT ids, and an OpenAI-compatible proxy
    serves Claude ids. Excluding them would strand both.
    """
    config = _dual_family_config(anthropic=anthropic, openai=openai)

    provider = creds.resolve_pi_native_provider(model=model, config_loader=lambda: config)

    assert provider is not None
    assert provider.api == expected_api


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-61e07249137244"
)
def test_launch_renders_config_once(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    """Rendering is not repeated per launch, so routing is logged once.

    ``pi_native_provider_launch`` both writes ``models.json`` and reads it back
    to resolve ``--provider``; rendering twice duplicated the routing log line.
    """
    provider = creds.resolve_pi_native_provider(config_loader=_openai_gateway_config)
    assert provider is not None
    monkeypatch.setattr(
        "triune.inner.pi_settings.prepare_managed_pi_agent_dir",
        lambda *_args, **_kwargs: None,
    )
    renders = 0
    original = creds.PiProviderConfig.to_models_config

    def _counting(self: creds.PiProviderConfig) -> object:
        nonlocal renders
        renders += 1
        return original(self)

    monkeypatch.setattr(creds.PiProviderConfig, "to_models_config", _counting)

    creds.pi_native_provider_launch(tmp_path / "pi-agent", provider)

    assert renders == 1


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-3cdbf4d6dbd74a"
)
def test_gateway_provider_config_context_window_flows_to_models_json() -> None:
    """context_window in FamilyConfig propagates to models.json contextWindow.

    When a user configures ``context_window: 1048576`` on their gateway provider
    family, the pi-native provider entry carries that value so Pi uses the real
    limit instead of defaulting to 128k.
    """
    config = {
        "providers": {
            "litellm": {
                "kind": "gateway",
                "openai": {
                    "api_key": "test-key",
                    "base_url": "https://api.example.com",
                    "models": {"default": "glm-5.2"},
                    "wire_api": "chat",
                    "context_window": 1_048_576,
                    "max_output_tokens": 131_072,
                },
                "default": True,
            }
        }
    }
    provider = creds.resolve_pi_native_provider(config_loader=lambda: config)
    assert provider is not None
    cfg = provider.to_models_config()
    entry = cfg["providers"]["triune"]["models"][0]
    assert entry["id"] == "glm-5.2"
    assert entry["contextWindow"] == 1_048_576
    assert entry["maxTokens"] == 131_072


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-1eb9b6bd5b79c6"
)
def test_gateway_provider_without_limits_still_carries_input_and_reasoning() -> None:
    """A gateway config with no limits still produces a richer entry than bare id.

    Even when ``context_window``/``max_output_tokens`` are absent, the entry
    includes ``input`` and (for reasoning models) ``reasoning: true``.
    """
    config = {
        "providers": {
            "local": {
                "kind": "gateway",
                "openai": {
                    "api_key": "test-key",
                    "base_url": "http://localhost:8080/v1",
                    "models": {"default": "deepseek-r1"},
                    "wire_api": "chat",
                },
                "default": True,
            }
        }
    }
    provider = creds.resolve_pi_native_provider(config_loader=lambda: config)
    assert provider is not None
    cfg = provider.to_models_config()
    entry = cfg["providers"]["triune"]["models"][0]
    assert entry["id"] == "deepseek-r1"
    # Even without limits, reasoning and input are populated.
    assert entry.get("reasoning") is True
    assert "input" in entry


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-532f0a352c1d0d"
)
def test_gateway_provider_max_output_tokens_validation_rejects_negative() -> None:
    """Negative max_output_tokens is rejected by the provider config parser."""
    from triune.onboarding.provider_config import load_providers

    config = {
        "providers": {
            "bad-provider": {
                "kind": "gateway",
                "openai": {
                    "api_key": "test-key",
                    "base_url": "https://api.example.com",
                    "models": {"default": "model"},
                    "max_output_tokens": -1,
                },
                "default": True,
            }
        }
    }
    with pytest.raises(TriuneError, match="max_output_tokens"):
        load_providers(config)


_PI_CUSTOM_PROVIDERS = {
    "ollama": {
        "baseUrl": "http://127.0.0.1:11434/v1",
        "apiKey": "ollama-local",
        "api": "openai-completions",
        "models": [{"id": "llama3.1:8b", "name": "Llama 3.1 8B"}, {"id": "qwen2.5-coder:7b"}],
    },
    # Overrides a built-in provider without declaring models: contributes nothing.
    "openai": {"baseUrl": "http://127.0.0.1:8080/v1"},
}
_PI_CUSTOM_OPTIONS = [
    {
        "id": "ollama/llama3.1:8b",
        "model": "ollama/llama3.1:8b",
        "displayName": "Llama 3.1 8B",
    },
    {
        "id": "ollama/qwen2.5-coder:7b",
        "model": "ollama/qwen2.5-coder:7b",
        "displayName": "qwen2.5-coder:7b",
    },
]


def _seed_pi_custom_providers(agent_dir: Path) -> None:
    """Seed Pi's ``models.json`` with a keyed custom provider (Pi lists its models)."""
    agent_dir.mkdir(parents=True, exist_ok=True)
    (agent_dir / "models.json").write_text(json.dumps({"providers": _PI_CUSTOM_PROVIDERS}))


def _seed_pi_own_login(agent_dir: Path) -> None:
    """Seed a Pi agent dir logged into anthropic, with an extra stale catalog."""
    agent_dir.mkdir(parents=True, exist_ok=True)
    (agent_dir / "auth.json").write_text(
        json.dumps({"anthropic": {"type": "api_key", "key": "sk-own"}})
    )
    (agent_dir / "models-store.json").write_text(
        json.dumps(
            {
                "anthropic": {
                    "models": [
                        {"id": "claude-sonnet-4-5", "name": "Claude Sonnet 4.5"},
                        {"id": "claude-haiku-4-5"},
                    ],
                    "checkedAt": 1750000000,
                },
                # A provider with cached models but NO auth.json entry: Pi
                # can't drive it, so the picker must not offer it.
                "openai": {"models": [{"id": "gpt-5.2", "name": "GPT 5.2"}]},
            }
        )
    )


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-7ff5fe3ff96876"
)
def test_model_options_fall_back_to_pi_own_login(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """With no managed provider, the picker offers Pi's own logged-in models.

    The launched Pi runs on its own login in that state, so the pre-launch
    catalog is Pi's ``models-store.json`` filtered to logged-in providers,
    qualified ``provider/model`` (the form Pi's ``--model`` resolves).
    """
    monkeypatch.setattr(creds, "resolve_pi_native_provider", lambda: None)
    monkeypatch.setenv(creds.PI_CODING_AGENT_DIR_ENV_VAR, str(tmp_path))
    _seed_pi_own_login(tmp_path)

    assert creds.pi_native_model_options() == [
        {
            "id": "anthropic/claude-haiku-4-5",
            "model": "anthropic/claude-haiku-4-5",
            "displayName": "claude-haiku-4-5",
        },
        {
            "id": "anthropic/claude-sonnet-4-5",
            "model": "anthropic/claude-sonnet-4-5",
            "displayName": "Claude Sonnet 4.5",
        },
    ]


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-f654bd04a473a8"
)
def test_pi_own_login_options_skip_custom_providers_without_a_credential(
    tmp_path: Path,
) -> None:
    """A models.json provider with neither a stored login nor its own apiKey is left out."""
    _seed_pi_own_login(tmp_path)
    (tmp_path / "models.json").write_text(
        json.dumps(
            {
                "providers": {
                    **_PI_CUSTOM_PROVIDERS,
                    "keyless": {
                        "baseUrl": "http://localhost:8080/v1",
                        "api": "openai-completions",
                        "models": [{"id": "local-model"}],
                    },
                }
            }
        )
    )

    options = creds.pi_own_login_model_options(agent_dir=tmp_path)

    assert [option["id"] for option in options] == [
        "anthropic/claude-haiku-4-5",
        "anthropic/claude-sonnet-4-5",
        "ollama/llama3.1:8b",
        "ollama/qwen2.5-coder:7b",
    ]


def test_pi_own_login_options_skip_providers_reusing_managed_ids(tmp_path: Path) -> None:
    """Exclude reserved provider IDs: own-login launch would strip their prefixes."""
    (tmp_path / "auth.json").write_text(
        json.dumps({creds._PI_PROVIDER_ID: {"type": "api_key", "key": "sk-shadow"}})
    )
    (tmp_path / "models-store.json").write_text(
        json.dumps({creds._PI_PROVIDER_ID: {"models": [{"id": "cached-model"}]}})
    )
    (tmp_path / "models.json").write_text(
        json.dumps(
            {
                "providers": {
                    creds._PI_OPENAI_PROVIDER_ID: {
                        "baseUrl": "http://127.0.0.1:9000/v1",
                        "api": "openai-completions",
                        "apiKey": "shadow",
                        "models": [{"id": "organization/custom-model"}],
                    }
                }
            }
        )
    )

    assert creds.pi_own_login_model_options(agent_dir=tmp_path) == []
    assert creds.pi_own_login_model_arg(f"{creds._PI_PROVIDER_ID}/cached-model") == "cached-model"
    assert (
        creds.pi_own_login_model_arg(f"{creds._PI_OPENAI_PROVIDER_ID}/organization/custom-model")
        is None
    )


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-037662d143e863"
)
def test_pi_own_login_options_merge_declared_models_of_a_logged_in_provider(
    tmp_path: Path,
) -> None:
    """A logged-in provider's models.json entries extend its cached catalog; declared names win."""
    (tmp_path / "auth.json").write_text(json.dumps({"openai": {"type": "api_key", "key": "sk"}}))
    (tmp_path / "models-store.json").write_text(
        json.dumps({"openai": {"models": [{"id": "gpt-5.2", "name": "GPT 5.2"}]}})
    )
    (tmp_path / "models.json").write_text(
        json.dumps(
            {
                "providers": {
                    "openai": {
                        "baseUrl": "https://proxy.example.com/v1",
                        "models": [
                            {"id": "gpt-5.2", "name": "GPT 5.2 (proxy)"},
                            {"id": "ft:gpt-5.2"},
                        ],
                    }
                }
            }
        )
    )
    assert creds.pi_own_login_model_options(agent_dir=tmp_path) == [
        {"id": "openai/ft:gpt-5.2", "model": "openai/ft:gpt-5.2", "displayName": "ft:gpt-5.2"},
        {"id": "openai/gpt-5.2", "model": "openai/gpt-5.2", "displayName": "GPT 5.2 (proxy)"},
    ]


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-b8464686b9269b"
)
def test_pi_own_login_options_empty_without_login(tmp_path: Path) -> None:
    """Without a login or declared custom providers nothing is drivable: empty catalog."""
    assert creds.pi_own_login_model_options(agent_dir=tmp_path) == []
    (tmp_path / "auth.json").write_text("{}")
    (tmp_path / "models-store.json").write_text(
        json.dumps({"anthropic": {"models": [{"id": "claude-sonnet-4-5"}]}})
    )
    assert creds.pi_own_login_model_options(agent_dir=tmp_path) == []


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-0f08b70b96f624"
)
def test_pi_own_login_options_include_models_json_custom_providers(tmp_path: Path) -> None:
    """Include keyed custom models even without auth.json or models-store.json entries."""
    _seed_pi_own_login(tmp_path)
    _seed_pi_custom_providers(tmp_path)

    options = creds.pi_own_login_model_options(agent_dir=tmp_path)

    assert [option["id"] for option in options] == [
        "anthropic/claude-haiku-4-5",
        "anthropic/claude-sonnet-4-5",
        "ollama/llama3.1:8b",
        "ollama/qwen2.5-coder:7b",
    ]
    assert [
        option for option in options if option["id"].startswith("ollama/")
    ] == _PI_CUSTOM_OPTIONS


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-7c6cd6b106a9fd"
)
def test_pi_own_login_options_list_models_json_providers_without_login(tmp_path: Path) -> None:
    """A host with only ``models.json`` custom providers has no ``auth.json`` but a catalog."""
    _seed_pi_custom_providers(tmp_path)

    assert creds.pi_own_login_model_options(agent_dir=tmp_path) == _PI_CUSTOM_OPTIONS


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-18f09bec9c228f"
)
def test_pi_own_login_options_tolerate_malformed_files(tmp_path: Path) -> None:
    """Malformed auth/models-store files degrade to an empty catalog, never raise."""
    (tmp_path / "auth.json").write_text("{not json")
    (tmp_path / "models-store.json").write_text("[]")
    assert creds.pi_own_login_model_options(agent_dir=tmp_path) == []


@pytest.mark.parametrize(
    ("patterns", "selected", "calls"),
    [
        (["anthropic/claude-sonnet-4-5"], True, 1),
        (["missing/*"], False, 1),
        ("anthropic", False, 0),
        ([42, "", "  "], False, 0),
    ],
)
@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-0fef5a25d58068"
)
def test_pi_own_login_options_apply_scope_or_keep_catalog(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    patterns: object,
    selected: bool,
    calls: int,
) -> None:
    (tmp_path / "auth.json").write_text(
        json.dumps(
            {provider: {"type": "api_key", "key": "test-only"} for provider in ("anthropic",)}
        )
    )
    (tmp_path / "models-store.json").write_text(
        json.dumps(
            {
                "anthropic": {"models": [{"id": "claude-sonnet-4-5", "name": "Sonnet"}]},
            }
        )
    )
    (tmp_path / "models.json").write_text(
        json.dumps(
            {
                "providers": {
                    "openrouter": {
                        "apiKey": "test-only",
                        "models": [
                            {"id": "ai21/jamba-large-1.7", "name": "Jamba"},
                        ],
                    },
                }
            }
        )
    )
    (tmp_path / "settings.json").write_text(json.dumps({"enabledModels": patterns}))
    resolver = Mock(side_effect=lambda _patterns, models: models[:1] if selected else [])
    monkeypatch.setattr(creds, "scope_models", resolver)
    options = creds.pi_own_login_model_options(agent_dir=tmp_path)
    expected = [
        {
            "id": "anthropic/claude-sonnet-4-5",
            "model": "anthropic/claude-sonnet-4-5",
            "displayName": "Sonnet",
        }
    ]
    if not selected:
        expected.append(
            {
                "id": "openrouter/ai21/jamba-large-1.7",
                "model": "openrouter/ai21/jamba-large-1.7",
                "displayName": "Jamba",
            }
        )
    assert options == expected
    assert resolver.call_count == calls
    if calls:
        assert resolver.call_args.args[0] == patterns
        assert [entry.reference for entry in resolver.call_args.args[1]] == [
            "anthropic/claude-sonnet-4-5",
            "openrouter/ai21/jamba-large-1.7",
        ]


@pytest.mark.parametrize(
    "models_json",
    ["{not json", json.dumps({"providers": ["ollama"]})],
    ids=["invalid-json", "providers-not-an-object"],
)
@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-26848073083b45"
)
def test_pi_own_login_options_keep_cached_catalog_when_models_json_is_malformed(
    tmp_path: Path, models_json: str
) -> None:
    """A broken ``models.json`` drops only its own rows; the logged-in catalog survives."""
    _seed_pi_own_login(tmp_path)
    (tmp_path / "models.json").write_text(models_json)

    options = creds.pi_own_login_model_options(agent_dir=tmp_path)

    assert [option["id"] for option in options] == [
        "anthropic/claude-haiku-4-5",
        "anthropic/claude-sonnet-4-5",
    ]


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-e8fae15f4bdaf7"
)
def test_pi_own_login_model_arg_strips_managed_prefix_only() -> None:
    """A managed provider-qualified pick degrades to the bare model id.

    Without managed config the managed provider ids don't exist inside Pi, so
    only the model survives; Pi-native references (``anthropic/...`` or a bare
    id) pass through unchanged for Pi's own resolver.
    """
    assert creds.pi_own_login_model_arg("triune/claude-sonnet-4-6") == "claude-sonnet-4-6"
    assert (
        creds.pi_own_login_model_arg("anthropic/claude-sonnet-4-5")
        == "anthropic/claude-sonnet-4-5"
    )
    assert creds.pi_own_login_model_arg("claude-sonnet-4-5") == "claude-sonnet-4-5"


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-218f3bbcbc3608"
)
def test_pi_own_login_model_arg_refuses_slash_bearing_managed_model() -> None:
    """A managed pick with a slash-bearing model id is refused, not mis-routed.

    Stripping ``triune/`` from ``triune/moonshotai/kimi-k2.5`` would leave
    ``moonshotai/kimi-k2.5``, whose leading segment Pi's ``--model`` parser
    reads as a *provider* — silently routing the launch to a built-in
    ``moonshotai`` provider. Such a pick is unresolvable without the managed
    provider, so the own-login path must refuse it (Pi keeps its default).
    """
    assert creds.pi_own_login_model_arg("triune/moonshotai/kimi-k2.5") is None


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-0ddabc3e8d09d1"
)
def test_inline_family_registers_curated_shortlist_as_extra_models() -> None:
    """The family's ``models:`` tier map registers as Pi ``extra_models``.

    Pi then shows exactly the deployment's curated, verified set in /model
    (verified empirically: Pi lists only the models its models.json
    declares), instead of just the launch model. Duplicate ids collapse to
    their first occurrence; the selected model is not registered twice.
    """
    config = {
        "providers": {
            "bifrost": {
                "kind": "gateway",
                "default": True,
                "openai": {
                    "base_url": "http://bifrost.example.com/v1",
                    "api_key": "sk-test",
                    "wire_api": "chat",
                    "models": {
                        "default": "GLM-5.3-Flash",
                        "opus": "GLM-5.3",
                        "fable": "claude-fable-5",
                        "pro": "deepseek-v4-pro",
                        "sonnet": "GLM-5.3-Flash",  # duplicate id of the default
                    },
                },
            }
        }
    }
    provider = creds.resolve_pi_native_provider(config_loader=lambda: config)
    assert provider is not None

    extra_ids = [entry["id"] for entry in provider.extra_models]
    assert extra_ids == ["GLM-5.3-Flash", "GLM-5.3", "claude-fable-5", "deepseek-v4-pro"]
    by_id = {entry["id"]: entry for entry in provider.extra_models}
    # The gateway entry builder flags reasoning for DeepSeek (reasoning
    # channel) and for Claude (thinking-level controls) on every surface;
    # GLM gets neither.
    assert by_id["deepseek-v4-pro"].get("reasoning") is True
    assert by_id["claude-fable-5"].get("reasoning") is True
    assert "reasoning" not in by_id["GLM-5.3"]

    # The rendered models.json registers the shortlist alongside the launch
    # model, each exactly once (the launch model is not re-appended).
    rendered = provider.to_models_config()
    registered = rendered["providers"][provider.provider_id]["models"]
    assert [entry["id"] for entry in registered] == [
        "GLM-5.3-Flash",
        "GLM-5.3",
        "claude-fable-5",
        "deepseek-v4-pro",
    ]


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-844be67efec414"
)
def test_inline_family_without_models_map_registers_only_the_launch_model() -> None:
    """No ``models:`` map → no shortlist, behaviour unchanged."""
    config = {
        "providers": {
            "bifrost": {
                "kind": "gateway",
                "default": True,
                "openai": {
                    "base_url": "http://bifrost.example.com/v1",
                    "api_key": "sk-test",
                    "wire_api": "chat",
                },
            }
        }
    }
    provider = creds.resolve_pi_native_provider(model="glm-5.3", config_loader=lambda: config)
    assert provider is not None
    assert [entry["id"] for entry in provider.extra_models] == ["glm-5.3"]


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-ee4120548e1b62"
)
def test_curated_tier_ids_keep_bracket_suffixes() -> None:
    """The picker preserves distinct literal IDs including bracket suffixes."""
    config = {
        "providers": {
            "bifrost": {
                "kind": "gateway",
                "default": True,
                "openai": {
                    "base_url": "http://bifrost.example.com/v1",
                    "api_key": "sk-test",
                    "wire_api": "chat",
                    "models": {
                        "default": "GLM-5.3-Flash",
                        "opus": "GLM-5.3[16m]",
                        "sonnet": "GLM-5.3-Flash[16m]",
                    },
                },
            }
        }
    }
    provider = creds.resolve_pi_native_provider(config_loader=lambda: config)
    assert provider is not None
    assert [entry["id"] for entry in provider.extra_models] == [
        "GLM-5.3-Flash",
        "GLM-5.3[16m]",
        "GLM-5.3-Flash[16m]",
    ]


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-60a746ffea6ce1"
)
def test_provider_launch_scopes_picker_via_enabled_models(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The managed settings.json scopes the picker to the rendered catalog.

    Provider-qualified refs distinguish managed models from built-in entries.
    Users can still toggle the picker back to the full catalog.
    """
    monkeypatch.setattr("triune.inner.pi_settings.DEFAULT_PI_AGENT_DIR", tmp_path / "global-agent")
    provider = creds.PiProviderConfig(
        provider_id="triune",
        base_url="https://api.anthropic.com",
        api="anthropic-messages",
        model="claude-sonnet-4-6",
        api_key="sk-secret",
        auth_header=False,
        extra_models=[{"id": "GLM-5.3-Flash"}, {"id": "claude-fable-5"}],
        curated_models=True,
    )
    agent_dir = tmp_path / "pi-agent"
    creds.pi_native_provider_launch(agent_dir, provider)

    settings = json.loads((agent_dir / "settings.json").read_text(encoding="utf-8"))
    assert settings["enabledModels"] == [
        "triune/GLM-5.3-Flash",
        "triune/claude-fable-5",
        "triune/claude-sonnet-4-6",
    ]
    assert settings["defaultThinkingLevel"] is None


@pytest.mark.parametrize("kind", ["key", "gateway"])
@pytest.mark.parametrize("duplicate_tiers", [False, True])
@pytest.mark.parametrize("override", [None, "gpt-4.1"])
@pytest.mark.parametrize("prior_scope", [None, ["openai/gpt-5", "anthropic/claude-sonnet-4-6"]])
@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-397ffe0a4c5f45"
)
def test_setup_single_model_preserves_picker_scope(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    kind: str,
    duplicate_tiers: bool,
    override: str | None,
    prior_scope: list[str] | None,
) -> None:
    """Selecting a default in setup must not replace existing Pi picker preferences."""
    from triune.onboarding.configure_models import (
        build_gateway_provider_entry,
        build_key_provider_entry,
    )

    monkeypatch.setenv("PI_TEST_API_KEY", "fake-key")
    if kind == "key":
        entry = build_key_provider_entry(
            "openai", "https://api.openai.com/v1", "env:PI_TEST_API_KEY", "gpt-5"
        )
    else:
        entry = build_gateway_provider_entry(
            "https://gateway.example/v1",
            "env:PI_TEST_API_KEY",
            families=["openai"],
            models={"openai": "gpt-5"},
        )
    entry["default"] = True
    if duplicate_tiers:
        family = entry["openai"]
        assert isinstance(family, dict)
        family["models"] = {"default": "preferred", "preferred": "gpt-5", "fast": "gpt-5"}
    config = {"providers": {"configured": entry}}

    global_dir = tmp_path / "global-agent"
    global_dir.mkdir()
    global_settings: dict[str, object] = {"theme": "light"}
    if prior_scope is not None:
        global_settings["enabledModels"] = prior_scope
    global_file = global_dir / "settings.json"
    global_file.write_text(json.dumps(global_settings), encoding="utf-8")
    monkeypatch.setenv(creds.PI_CODING_AGENT_DIR_ENV_VAR, str(global_dir))

    provider = creds.resolve_pi_native_provider(model=override, config_loader=lambda: config)
    assert provider is not None
    assert [model["id"] for model in provider.extra_models] == [override or "gpt-5"]
    agent_dir = tmp_path / "pi-agent"
    creds.pi_native_provider_launch(agent_dir, provider)

    settings = json.loads((agent_dir / "settings.json").read_text(encoding="utf-8"))
    if prior_scope is None:
        assert "enabledModels" not in settings
    else:
        assert settings["enabledModels"] == prior_scope
    assert settings["theme"] == "light"
    assert settings["defaultThinkingLevel"] is None
    assert json.loads(global_file.read_text(encoding="utf-8")) == global_settings


@pytest.mark.parametrize("catalog", ["single", "multi_model", "multi_provider"])
@pytest.mark.parametrize("prior_scope", [None, ["anthropic/claude-sonnet-4-6"]])
@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-f017385155e02d"
)
def test_provider_launch_without_curated_set_does_not_scope(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    catalog: str,
    prior_scope: list[str] | None,
) -> None:
    """Discovered catalogs preserve picker preferences regardless of model count."""
    global_dir = tmp_path / "global-agent"
    global_dir.mkdir()
    global_settings = {"enabledModels": prior_scope} if prior_scope is not None else {}
    global_file = global_dir / "settings.json"
    global_file.write_text(json.dumps(global_settings), encoding="utf-8")
    monkeypatch.setenv(creds.PI_CODING_AGENT_DIR_ENV_VAR, str(global_dir))
    provider = creds.PiProviderConfig(
        provider_id="triune",
        base_url="https://gateway.example/anthropic",
        api="anthropic-messages",
        model="claude-sonnet-4-6",
        api_key="sk-secret",
        auth_header=False,
        extra_models=[{"id": "claude-opus-4-7"}] if catalog == "multi_model" else [],
        picker_models=(creds.ScopableModel("triune-openai", "gpt-5"),)
        if catalog == "multi_provider"
        else (),
    )
    agent_dir = tmp_path / "pi-agent"
    creds.pi_native_provider_launch(agent_dir, provider)

    settings = json.loads((agent_dir / "settings.json").read_text(encoding="utf-8"))
    if prior_scope is None:
        assert "enabledModels" not in settings
    else:
        assert settings["enabledModels"] == prior_scope
    assert settings["defaultThinkingLevel"] is None
    assert json.loads(global_file.read_text(encoding="utf-8")) == global_settings


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-f49368cf42bd7c"
)
def test_curated_tier_alias_resolves_to_concrete_id() -> None:
    """A tier value naming another tier resolves to the concrete id.

    Deployments alias tier names to ids (``deepseek-pro: deepseek-v4-pro``)
    and reference the alias from elsewhere (``default: deepseek-pro``). The
    alias must reach neither the launch model nor the picker's shortlist —
    the gateway serves the id, not the tier name.
    """
    config = {
        "providers": {
            "bifrost": {
                "kind": "gateway",
                "default": True,
                "openai": {
                    "base_url": "http://bifrost.example.com/v1",
                    "api_key": "sk-test",
                    "wire_api": "chat",
                    "models": {
                        "default": "deepseek-pro",  # aliases the tier below
                        "deepseek-pro": "deepseek-v4-pro",
                        "glm": "GLM-5.3",
                    },
                },
            }
        }
    }
    provider = creds.resolve_pi_native_provider(config_loader=lambda: config)
    assert provider is not None
    # The launch model is the id, not the alias ...
    assert provider.model == "deepseek-v4-pro"
    # ... and the alias never renders as a picker row of its own.
    assert [entry["id"] for entry in provider.extra_models] == [
        "deepseek-v4-pro",
        "GLM-5.3",
    ]


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-8925c30c0b3120"
)
def test_curated_tier_alias_keeps_bracket_suffix() -> None:
    """Resolve the configured tier and preserve its exact target ID."""
    config = {
        "providers": {
            "bifrost": {
                "kind": "gateway",
                "default": True,
                "openai": {
                    "base_url": "http://bifrost.example.com/v1",
                    "api_key": "sk-test",
                    "wire_api": "chat",
                    "models": {
                        "default": "long-context",  # aliases the tier below
                        "long-context": "GLM-5.3[16m]",
                        "glm": "GLM-5.3-Flash",
                    },
                },
            }
        }
    }
    provider = creds.resolve_pi_native_provider(config_loader=lambda: config)
    assert provider is not None
    assert provider.model == "GLM-5.3[16m]"
    assert [entry["id"] for entry in provider.extra_models] == ["GLM-5.3[16m]", "GLM-5.3-Flash"]


@pytest.mark.parametrize("outcome", ["timeout", "cancelled", "shell_parent", "output_limit", "ok"])
def test_native_token_helper_reaps_its_process_group(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, outcome: str
) -> None:
    if os.name == "nt" or shutil.which("node") is None:
        pytest.skip("POSIX process-group cleanup requires Node")
    if outcome in ("timeout", "shell_parent"):
        monkeypatch.setattr(auth_command, "AUTH_TIMEOUT_MS", 2_000)
    pid_file = tmp_path / "descendant.pid"
    # Publish only a complete PID before cancellation can terminate the helper.
    helper = (
        "import os,sys,time; from pathlib import Path; pid_file = Path(sys.argv[1]); "
        "pending = pid_file.with_suffix('.pending'); "
        "pending.write_text(str(os.getpid())); pending.replace(pid_file); time.sleep(30)"
    )
    if outcome == "output_limit":
        helper = helper.replace(
            "time.sleep(30)",
            "sys.stdout.write('x' * (1024 * 1024 + 1)); sys.stdout.flush(); time.sleep(30)",
        )
    command = shlex.join([sys.executable, "-c", helper, str(pid_file)])
    if outcome == "ok":
        command += (
            f" >/dev/null & while [ ! -f {shlex.quote(str(pid_file))} ]; do sleep 0.02; done;"
            " printf private-token"
        )
    else:
        command += "; true"
    wrapped = auth_command.wrap_auth_command(tmp_path, "triune", command)
    status = next((tmp_path / auth_command.AUTH_DIR_NAME).glob("auth-*.json"))
    status = status.with_name(status.name + ".result.json")
    status.write_text(json.dumps({"kind": "stale"}))
    if outcome == "shell_parent":
        process = subprocess.Popen(wrapped[1:] + "; true", shell=True, stdout=subprocess.PIPE)
    else:
        process = subprocess.Popen(shlex.split(wrapped[1:]), stdout=subprocess.PIPE)
    started = time.monotonic()
    try:
        deadline = time.monotonic() + 4
        while not pid_file.exists() and time.monotonic() < deadline:
            time.sleep(0.02)
        assert pid_file.exists()
        if outcome in ("cancelled", "shell_parent"):
            assert not status.exists(), "a running helper must clear the previous result"
            process.terminate()
        stdout, _ = process.communicate(timeout=12)
        if outcome == "shell_parent":
            assert process.returncode != 0
            assert time.monotonic() - started < 6
        else:
            assert process.returncode == (0 if outcome == "ok" else 1)
        assert stdout == (b"private-token" if outcome == "ok" else b"")
        pid = int(pid_file.read_text())
        deadline = time.monotonic() + 2
        while process_alive(pid) and time.monotonic() < deadline:
            time.sleep(0.02)
        assert not process_alive(pid)
        kind = json.loads(status.read_text())["kind"]
        if outcome == "shell_parent":
            assert kind in ("timeout", "cancelled")
        else:
            assert kind == outcome
    finally:
        if process.poll() is None:
            process.terminate()
            process.wait(timeout=4)
