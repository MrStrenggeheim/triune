"""Native Claude title credential lifetime at the subprocess boundary."""

from __future__ import annotations

import asyncio
import json
import os
import shlex
import sys
from pathlib import Path
from typing import Any

import pytest

from triune.harnesses.claude_native import main as claude
from triune.host.identity_env import HOST_TOKEN_ENV_VAR
from triune.inner.datamodel import OSEnvSandboxSpec, OSEnvSpec
from triune.runner.background_titles import BackgroundTitleContext
from triune.runner.background_titles import claude_native as titles
from triune.runner.identity import RUNNER_AUTH_SECRET_ENV_VARS
from triune.spec.types import AgentSpec, ExecutorSpec


@pytest.mark.parametrize(
    ("switch", "endpoint", "credential"),
    [
        (
            "CLAUDE_CODE_USE_MANTLE",
            "ANTHROPIC_BEDROCK_MANTLE_BASE_URL",
            "AWS_BEARER_TOKEN_BEDROCK",
        ),
        ("CLAUDE_CODE_USE_ANTHROPIC_AWS", "ANTHROPIC_AWS_BASE_URL", "ANTHROPIC_AWS_API_KEY"),
        (
            "CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD",
            "ANTHROPIC_GOOGLE_CLOUD_BASE_URL",
            "GOOGLE_APPLICATION_CREDENTIALS",
        ),
    ],
)
def test_native_login_keeps_cloud_endpoint_and_credential_together(
    monkeypatch: pytest.MonkeyPatch, switch: str, endpoint: str, credential: str
) -> None:
    monkeypatch.setattr(os, "environ", {switch: "on", credential: "synthetic"})
    names = titles._native_login_names()
    assert {switch, endpoint, credential} <= names
    assert {"ANTHROPIC_API_KEY", "CLAUDE_CODE_OAUTH_TOKEN", "AWS_SECRET_ACCESS_KEY"}.isdisjoint(
        names
    )


@pytest.mark.parametrize(
    "route",
    [
        "subscription",
        "profile",
        "gateway",
        "helper",
        "bedrock",
        "aws",
        "aws-proxy",
        "bearer",
        "vertex",
        "foundry",
        "named",
    ],
)
async def test_claude_title_inherits_only_selected_route(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, route: str
) -> None:
    """Run a local child that reports only unexpected variable names."""
    for name in tuple(os.environ):
        monkeypatch.delenv(name)
    keep = {
        "HOME": str(tmp_path),
        "PATH": str(tmp_path / "bin"),
        "CLAUDE_CONFIG_DIR": str(tmp_path),
        "HTTPS_PROXY": "https://proxy.invalid",
        "no_proxy": "localhost",
        "NODE_EXTRA_CA_CERTS": str(tmp_path / "ca.pem"),
        "CLAUDE_CODE_CLIENT_CERT": str(tmp_path / "client.pem"),
        "CLAUDE_CODE_CLIENT_KEY": str(tmp_path / "client.key"),
        "SSL_CERT_FILE": str(tmp_path / "cert.pem"),
        "XDG_CONFIG_HOME": str(tmp_path / "config"),
        "DO_NOT_TRACK": "1",
        "DISABLE_TELEMETRY": "1",
        "TRIUNE_DISABLE_TELEMETRY": "1",
        "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC": "1",
    }
    excluded = {
        *RUNNER_AUTH_SECRET_ENV_VARS,
        HOST_TOKEN_ENV_VAR,
        "TRIUNE_DATABASE_URI",
        "TRIUNE_INFERENCE_CONFIG",
        "OPENAI_API_KEY",
        "TRIUNE_OPENAI_API_KEY",
        "CODEX_ACCESS_TOKEN",
        "GEMINI_API_KEY",
        "GIT_TOKEN",
        "HARNESS_CLAUDE_SDK_API_KEY",
        "HTTP_AUTHORIZATION",
        "OTEL_EXPORTER_OTLP_HEADERS",
        "CLAUDE_OTHER_SECRET",
        "ANTHROPIC_OTHER_TOKEN",
        "XDG_RUNTIME_DIR",
        "SSH_AUTH_SOCK",
        "TRIUNE_RUNNER_ENV_PASSTHROUGH",
        "CLAUDECODE",
        "UNRELATED",
    }
    login = {
        "CLAUDE_CODE_OAUTH_TOKEN": "synthetic-oauth",
        "CLAUDE_CODE_SESSION_ACCESS_TOKEN": "synthetic-session",
    }
    gateway = {
        "ANTHROPIC_BASE_URL": "https://ambient.invalid",
        "ANTHROPIC_AUTH_TOKEN": "synthetic-gateway-token",
        "ANTHROPIC_DEFAULT_HAIKU_MODEL": "ambient-model",
    }
    anthropic_profile = {
        "ANTHROPIC_PROFILE": "selected",
        "ANTHROPIC_CONFIG_DIR": str(tmp_path / "profiles"),
    }
    aws = {
        "AWS_SECRET_ACCESS_KEY": "synthetic-aws",
        "AWS_ACCESS_KEY_ID": "synthetic-id",
        "AWS_SESSION_TOKEN": "synthetic-session-token",
    }
    profile = {
        "AWS_PROFILE": "selected",
        "AWS_REGION": "us-east-1",
    }
    bedrock = {
        "ANTHROPIC_BEDROCK_BASE_URL": "https://ambient-bedrock.invalid",
        "CLAUDE_CODE_USE_BEDROCK": "1",
        "CLAUDE_CODE_SKIP_BEDROCK_AUTH": "1",
    }
    bearer = {"AWS_BEARER_TOKEN_BEDROCK": "other-bearer"}
    vertex = {
        "CLAUDE_CODE_USE_VERTEX": "true",
        "ANTHROPIC_VERTEX_PROJECT_ID": "project",
        "CLOUD_ML_REGION": "us-east5",
        "GOOGLE_APPLICATION_CREDENTIALS": str(tmp_path / "adc.json"),
    }
    foundry = {
        "CLAUDE_CODE_USE_FOUNDRY": "1",
        "ANTHROPIC_FOUNDRY_BASE_URL": "https://foundry.invalid",
        "ANTHROPIC_FOUNDRY_API_KEY": "synthetic-foundry",
    }
    ambient = aws | profile | bearer
    config = None
    expected = dict(keep)
    if route == "subscription":
        ambient.update(login)
        expected.update(login)
    elif route == "profile":
        ambient.update(anthropic_profile)
        expected.update(anthropic_profile)
    elif route == "gateway":
        ambient.update(gateway)
        expected.update(gateway)
    elif route in ("aws", "bearer", "aws-proxy"):
        if route == "aws":
            del bedrock["CLAUDE_CODE_SKIP_BEDROCK_AUTH"]
        if route == "aws-proxy":
            bedrock["ANTHROPIC_CUSTOM_HEADERS"] = "Authorization: synthetic"
        ambient.update(bedrock | login)
        if route != "bearer":
            del ambient["AWS_BEARER_TOKEN_BEDROCK"]
        expected.update(bedrock | profile)
        if route == "aws":
            expected.update(aws)
        elif route == "bearer":
            expected.update(bearer)
    elif route in ("vertex", "foundry"):
        selected = vertex if route == "vertex" else foundry
        ambient.update(selected | login)
        ambient["AZURE_CLIENT_SECRET"] = "unrelated"
        expected.update(selected)
    else:
        ambient.update(login | gateway | bedrock | vertex | foundry | anthropic_profile)

    if route == "helper":
        config = claude.ClaudeNativeConfig(
            env={"ANTHROPIC_BASE_URL": "https://selected.invalid"},
            api_key_helper='get-token --profile "$AWS_PROFILE" --team "$TEAM"',
        )
        ambient.update(HELPER_SETTING="custom", TEAM="engineering")
        expected.update(config.env | profile, HELPER_SETTING="custom", TEAM="engineering")
    elif route == "bedrock":
        config = claude.ClaudeNativeConfig(
            env={
                "ANTHROPIC_BEDROCK_BASE_URL": "https://selected.invalid",
                "AWS_BEARER_TOKEN_BEDROCK": "selected-bearer",
                "CLAUDE_CODE_USE_BEDROCK": "1",
            },
            bedrock_source_names=("HELPER_SETTING",),
        )
        ambient["HELPER_SETTING"] = "rotated"
        expected.update(config.env | profile, CLAUDE_CODE_SKIP_BEDROCK_AUTH="1")
    elif route == "named":
        monkeypatch.setenv("TRIUNE_HARNESS_ACCOUNT_ID", "a" * 32)
        monkeypatch.setattr("triune.host.harness_accounts.profile_home", lambda *_: tmp_path)
        monkeypatch.setattr("triune._platform.resolve_cli_binary", lambda *_: sys.executable)

    for name in excluded:
        monkeypatch.setenv(name, "unrelated")
    monkeypatch.setenv(
        "TRIUNE_RUNNER_ENV_PASSTHROUGH", " TEAM,TRIUNE_HOST_TOKEN,CLAUDECODE,XDG_RUNTIME_DIR"
    )
    for name, value in (keep | ambient).items():
        monkeypatch.setenv(name, value)
    excluded.update(ambient.keys() - expected.keys())

    def resolve(**kwargs: Any) -> claude.ClaudeNativeConfig | None:
        assert route != "named"
        return config

    monkeypatch.setattr(claude, "resolve_native_claude_config", resolve)
    monkeypatch.setattr(
        "triune.claude_launcher.resolve_claude_launch", lambda _, args: (sys.executable, args)
    )
    spawn = asyncio.create_subprocess_exec

    async def check_child(command: str, *args: str, **kwargs: Any) -> asyncio.subprocess.Process:
        assert command == sys.executable
        if route == "named":
            assert args[args.index("--setting-sources") + 1] == ""
        if route == "helper":
            settings = json.loads(Path(args[args.index("--settings") + 1]).read_text())
            assert config and settings["apiKeyHelper"] == config.api_key_helper
        assert all(kwargs["env"].get(k) == v for k, v in expected.items())
        return await spawn(
            command,
            "-I",
            "-c",
            "import os, sys; print(sorted(set(os.environ) & set(sys.argv[1:])) or 'Clean')",
            *sorted(excluded),
            **kwargs,
        )

    monkeypatch.setattr(asyncio, "create_subprocess_exec", check_child)
    spec = AgentSpec(
        spec_version=1,
        name="synthetic",
        executor=ExecutorSpec(),
        os_env=OSEnvSpec(
            type="caller_process",
            sandbox=OSEnvSandboxSpec(
                type="none",
                env_passthrough=[
                    "HELPER_SETTING",
                    HOST_TOKEN_ENV_VAR,
                    *RUNNER_AUTH_SECRET_ENV_VARS,
                ],
            ),
        ),
    )
    context = BackgroundTitleContext(
        prompt="Synthetic request",
        harness="claude-native",
        spawn_env={"HARNESS_CLAUDE_SDK_API_KEY": "unused"},
        process_manager=None,
        cwd=tmp_path,
        session_spec=spec,
    )
    assert await titles.generate_background_title(context) == "Clean"
    assert os.environ[HOST_TOKEN_ENV_VAR] == "unrelated"


@pytest.mark.parametrize("outcome", ["echo", "spawn_error"])
async def test_claude_title_rejects_ambient_login_echo(
    monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture, outcome: str
) -> None:
    secret = "synthetic-oauth-credential"
    monkeypatch.setenv("CLAUDE_CODE_OAUTH_TOKEN", secret)
    monkeypatch.delenv("TRIUNE_HARNESS_ACCOUNT_ID", raising=False)
    for switch in titles._CLOUD_ROUTES:
        monkeypatch.delenv(switch, raising=False)
    monkeypatch.setattr(claude, "resolve_native_claude_config", lambda **kwargs: None)
    monkeypatch.setattr(
        "triune.claude_launcher.resolve_claude_launch", lambda _, args: ("fake", args)
    )

    class Process:
        returncode = 0

        async def communicate(self) -> tuple[bytes, bytes]:
            return f"Title {secret}".encode(), secret.encode()

    async def spawn(*args: str, **kwargs: Any) -> Process:
        assert kwargs["env"]["CLAUDE_CODE_OAUTH_TOKEN"] == secret
        if outcome == "spawn_error":
            raise OSError(secret)
        return Process()

    monkeypatch.setattr(asyncio, "create_subprocess_exec", spawn)
    context = BackgroundTitleContext(
        prompt="Synthetic request", harness="claude-native", spawn_env={}, process_manager=None
    )
    if outcome == "spawn_error":
        with pytest.raises(RuntimeError, match="credential dispatch failed") as error:
            await titles.generate_background_title(context)
        assert secret not in str(error.value)
    else:
        assert await titles.generate_background_title(context) is None
    assert secret not in caplog.text


@pytest.mark.parametrize(
    "outcome", ["success", "echo", "nonzero", "timeout", "cancel", "spawn_error", "pipe_error"]
)
async def test_claude_title_private_key_lifetime(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
    outcome: str,
) -> None:
    secret = "synthetic-'title'-$KEY"
    endpoint = "https://gateway.invalid/mounted/anthropic"
    config = claude.ClaudeNativeConfig(
        env={"ANTHROPIC_BASE_URL": endpoint},
        api_key_helper=claude.ClaudeStaticKey(secret),
        model_overrides={"alias": "actual-model"},
    )
    monkeypatch.setenv("CUSTOM_TITLE_KEY", secret)
    monkeypatch.delenv("TRIUNE_HARNESS_ACCOUNT_ID", raising=False)
    monkeypatch.setenv("TRIUNE_RUNNER_TUNNEL_BINDING_TOKEN", "synthetic-runner")
    monkeypatch.setenv("ANTHROPIC_AUTH_TOKEN", "competing")
    monkeypatch.setenv("CLAUDE_CODE_USE_BEDROCK", "1")
    monkeypatch.setenv("AWS_BEARER_TOKEN_BEDROCK", "competing")
    monkeypatch.setattr(claude, "resolve_native_claude_config", lambda **kwargs: config)
    monkeypatch.setattr(
        "triune.claude_launcher.resolve_claude_launch", lambda _, args: ("fake", args)
    )
    if outcome == "timeout":
        monkeypatch.setattr(titles, "BACKGROUND_TITLE_INFERENCE_TIMEOUT_SECONDS", 0)
    started = asyncio.Event()
    files: list[Path] = []

    class Process:
        returncode: int | None = None
        waited = False

        async def communicate(self) -> tuple[bytes, bytes]:
            started.set()
            if outcome in ("cancel", "timeout"):
                await asyncio.Event().wait()
            if outcome == "pipe_error":
                raise OSError(secret)
            self.returncode = 1 if outcome == "nonzero" else 0
            return (secret.encode() if outcome == "echo" else b"Synthetic title"), secret.encode()

        def kill(self) -> None:
            self.returncode = -9

        async def wait(self) -> int:
            assert all(path.exists() for path in files)
            self.waited = True
            assert self.returncode == -9
            return self.returncode

    process = Process()

    async def spawn(*args: str, **kwargs: Any) -> Process:
        assert secret not in " ".join(args)
        assert secret not in kwargs["env"].values()
        assert "competing" not in kwargs["env"].values()
        assert "CLAUDE_CODE_USE_BEDROCK" not in kwargs["env"]
        assert RUNNER_AUTH_SECRET_ENV_VARS.isdisjoint(kwargs["env"])
        assert kwargs["env"]["ANTHROPIC_BASE_URL"] == endpoint
        settings = Path(args[args.index("--settings") + 1])
        assert secret not in settings.read_text()
        payload = json.loads(settings.read_text())
        assert payload["modelOverrides"] == config.model_overrides
        command, key_path = shlex.split(payload["apiKeyHelper"])
        assert command == "/bin/cat"
        key = Path(key_path)
        assert key.read_text() == secret
        assert settings.parent == key.parent
        files.extend([settings, key, key.parent])
        assert all(path.stat().st_mode & 0o077 == 0 for path in files)
        if outcome == "spawn_error":
            raise OSError(secret)
        return process

    monkeypatch.setattr(asyncio, "create_subprocess_exec", spawn)
    context = BackgroundTitleContext(
        prompt="Synthetic request",
        harness="claude-native",
        spawn_env={},
        process_manager=None,
        cwd=tmp_path,
    )
    task = asyncio.create_task(titles.generate_background_title(context))
    if outcome == "cancel":
        await asyncio.wait_for(started.wait(), timeout=2)
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task
    elif outcome == "timeout":
        with pytest.raises(TimeoutError):
            await task
    elif outcome in ("spawn_error", "pipe_error"):
        with pytest.raises(RuntimeError, match="credential dispatch failed") as error:
            await task
        assert secret not in str(error.value)
    else:
        assert await task == ("Synthetic title" if outcome == "success" else None)
    assert files and all(not path.exists() for path in files)
    assert process.waited == (outcome in ("timeout", "cancel", "pipe_error"))
    assert secret not in caplog.text
