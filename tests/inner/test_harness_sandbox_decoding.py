# Modified for Triune.
"""Harness startup must restore typed credential policies after JSON transport."""

from __future__ import annotations

import importlib
import os
from collections.abc import Callable
from pathlib import Path
from types import SimpleNamespace

import pytest

from triune.inner import bwrap_sandbox
from triune.inner.credential_proxy import prepare_credential_proxy_runtime
from triune.inner.datamodel import (
    CredentialProxyEntry,
    CredentialProxySpec,
    CredentialSourceSpec,
    GitSshBinding,
    OSEnvSandboxSpec,
    OSEnvSpec,
)
from triune.inner.os_env import _build_credential_proxy_parent_env
from triune.inner.sandbox import resolve_sandbox
from triune.runtime.workflow import _serialize_os_env

_HARNESSES = [
    "acp",
    "claude_sdk",
    "codex",
    "copilot",
    "cursor",
    "goose",
    "hermes",
    "kimi",
    "pi",
    "qwen",
]


@pytest.mark.parametrize(
    ("name", "prefix"),
    [
        ("pi", "PI"),
        ("qwen", "QWEN"),
        ("claude_sdk", "CLAUDE_SDK"),
        ("codex", "CODEX"),
        ("openai_agents_sdk", "OPENAI_AGENTS"),
    ],
)
@pytest.mark.parametrize("selector", ["DATABRICKS_PROFILE", "GATEWAY_HOST"])
def test_harness_rejects_stale_launch_settings_before_using_ambient_auth(
    name: str, prefix: str, selector: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    harness = importlib.import_module(f"triune.inner.{name}_harness")
    monkeypatch.setenv(f"HARNESS_{prefix}_{selector}", "obsolete")
    monkeypatch.setenv("OPENAI_API_KEY", "unrelated")
    with pytest.raises(ValueError, match="Unsupported setting"):
        getattr(harness, f"_build_{name}_executor")()


@pytest.mark.parametrize("model", ["databricks/old", "databricks-old", "system.ai.old"])
def test_stale_model_cannot_reach_a_running_native_session(model: str) -> None:
    from triune.errors import TriuneError
    from triune.inner.executor import ExecutorConfig

    with pytest.raises(TriuneError, match="Unsupported model route"):
        ExecutorConfig(model=model)


@pytest.fixture(params=_HARNESSES)
def decode_sandbox(
    request: pytest.FixtureRequest, monkeypatch: pytest.MonkeyPatch
) -> Callable[[OSEnvSandboxSpec], OSEnvSandboxSpec]:
    harness = importlib.import_module(f"triune.inner.{request.param}_harness")

    def decode(sandbox: OSEnvSandboxSpec) -> OSEnvSandboxSpec:
        payload = _serialize_os_env(OSEnvSpec(sandbox=sandbox))
        assert payload is not None
        monkeypatch.setenv(harness._ENV_OS_ENV, payload)
        resolved = harness._resolve_os_env()
        assert resolved.sandbox is not None
        return resolved.sandbox

    return decode


def test_harness_credential_proxy_resolves_parent_secret(
    decode_sandbox: Callable[[OSEnvSandboxSpec], OSEnvSandboxSpec],
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    sandbox = OSEnvSandboxSpec(
        type="linux_bwrap",
        write_paths=["."],
        egress_rules=["* api.example.com/**"],
        credential_proxy=CredentialProxySpec(
            entries=[
                CredentialProxyEntry(
                    host="api.example.com",
                    scheme="bearer",
                    source=CredentialSourceSpec(kind="env", env="TEST_PROXY_TOKEN"),
                    inject_env=["API_TOKEN"],
                )
            ]
        ),
    )
    decoded = decode_sandbox(sandbox)
    # Only resolve the policy; no bwrap process is spawned in this unit test.
    monkeypatch.setattr(bwrap_sandbox, "sys", SimpleNamespace(platform="linux"))
    monkeypatch.setattr(bwrap_sandbox, "shutil", SimpleNamespace(which=lambda _: "/usr/bin/bwrap"))
    policy = resolve_sandbox(OSEnvSpec(sandbox=decoded), tmp_path)
    assert policy.active
    assert decoded == sandbox
    assert policy.credential_proxy is not None
    parent_env = _build_credential_proxy_parent_env(
        helper_env={},
        parent_env={"TEST_PROXY_TOKEN": "test-secret", "UNRELATED": "excluded"},
        spec=policy.credential_proxy,
    )
    assert parent_env == {"TEST_PROXY_TOKEN": "test-secret"}
    runtime = prepare_credential_proxy_runtime(policy.credential_proxy, parent_env=parent_env)
    assert runtime.rewrites[0].real_secret == "test-secret"
    assert runtime.helper_env_updates["API_TOKEN"].startswith("oa_cred_")
    assert "test-secret" not in runtime.helper_env_updates.values()


def test_harness_preserves_nested_sources(
    decode_sandbox: Callable[[OSEnvSandboxSpec], OSEnvSandboxSpec],
) -> None:
    sources = [
        CredentialSourceSpec(kind="file", path="/tmp/token", refresh_interval_seconds=60),
        CredentialSourceSpec(kind="command", command="example-token-provider"),
        CredentialSourceSpec(
            kind="unix_socket", path="/tmp/token.sock", refresh_interval_seconds=30
        ),
    ]
    sandbox = OSEnvSandboxSpec(
        type="linux_bwrap",
        credential_proxy=CredentialProxySpec(
            entries=[
                CredentialProxyEntry(
                    host="api.example.com", scheme="basic", source=source, username="test-user"
                )
                for source in sources
            ],
        ),
    )
    assert decode_sandbox(sandbox) == sandbox


@pytest.mark.parametrize("proxy", [None, CredentialProxySpec(entries=[])])
@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-38000dba72afbe"
)
def test_harness_preserves_absent_and_empty_credential_proxy(
    decode_sandbox: Callable[[OSEnvSandboxSpec], OSEnvSandboxSpec],
    proxy: CredentialProxySpec | None,
) -> None:
    sandbox = OSEnvSandboxSpec(type="linux_bwrap", credential_proxy=proxy)
    assert decode_sandbox(sandbox) == sandbox


def test_harness_preserves_git_ssh_binding(
    decode_sandbox: Callable[[OSEnvSandboxSpec], OSEnvSandboxSpec], tmp_path: Path
) -> None:
    binding = GitSshBinding(
        host="git.example.test",
        port=22,
        username="git",
        repository="org/repo.git",
        operations=frozenset({"fetch"}),
        identity_file=str(tmp_path / "key"),
        known_hosts_file=str(tmp_path / "known_hosts"),
    )
    sandbox = OSEnvSandboxSpec(type="linux_bwrap", git_ssh=[binding])
    assert decode_sandbox(sandbox) == sandbox


@pytest.mark.parametrize("harness_name", _HARNESSES)
def test_harness_rejects_invalid_nested_credential_policy(
    harness_name: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    harness = importlib.import_module(f"triune.inner.{harness_name}_harness")
    monkeypatch.setenv(
        harness._ENV_OS_ENV,
        '{"sandbox": {"type": "linux_bwrap", "credential_proxy": {"entries": "invalid"}}}',
    )
    with pytest.raises(ValueError, match=r"credential_proxy\.entries"):
        harness._resolve_os_env()


@pytest.mark.parametrize("harness_name", _HARNESSES)
def test_harness_rejects_stale_credential_policy(
    harness_name: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    harness = importlib.import_module(f"triune.inner.{harness_name}_harness")
    monkeypatch.setenv(
        harness._ENV_OS_ENV,
        '{"sandbox":{"credential_proxy":{"entries":[], "profiles":["old"]}}}',
    )
    with pytest.raises(ValueError, match="credential_proxy"):
        harness._resolve_os_env()
