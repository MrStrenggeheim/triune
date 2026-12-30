# Modified for Triune.
"""Claude picker availability and discovery compatibility with older CLIs."""

from __future__ import annotations

import asyncio
import json
import os
import shlex
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import pytest

from triune.harnesses.claude_native import main as claude_native


@pytest.mark.parametrize("outcome", ["success", "echo", "launch_error", "timeout"])
async def test_probe_uses_private_static_key(
    monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture, outcome: str
) -> None:
    secret = "synthetic-'probe'-$VALUE"
    endpoint = "https://gateway.invalid/mounted/anthropic"
    monkeypatch.setenv("CUSTOM_CLAUDE_KEY", secret)
    monkeypatch.setenv("ANTHROPIC_AUTH_TOKEN", "ambient")
    monkeypatch.setattr(
        "triune.claude_launcher.resolve_claude_launch", lambda command, args: (command, args)
    )
    config = claude_native.ClaudeNativeConfig(
        env={"ANTHROPIC_BASE_URL": endpoint},
        api_key_helper=claude_native.ClaudeStaticKey(secret),
    )
    directories = []

    class Process:
        returncode: int | None = None

        async def communicate(self, data: bytes | None) -> tuple[bytes, bytes]:
            if outcome == "timeout":
                raise TimeoutError
            self.returncode = 0
            return (secret.encode() if outcome == "echo" else b"ok"), secret.encode()

        def kill(self) -> None:
            self.returncode = -9

        async def wait(self) -> int:
            assert directories[0].is_dir()
            return -9

    async def spawn(*args: str, **kwargs: Any) -> Process:
        assert secret not in " ".join(args)
        assert secret not in kwargs["env"].values()
        assert "ANTHROPIC_AUTH_TOKEN" not in kwargs["env"]
        assert kwargs["env"]["ANTHROPIC_BASE_URL"] == endpoint
        path = Path(args[args.index("--settings") + 1])
        directories.append(path.parent)
        assert secret not in path.read_text()
        command, key_path = shlex.split(json.loads(path.read_text())["apiKeyHelper"])
        assert command == "/bin/cat"
        assert Path(key_path).parent == path.parent
        assert Path(key_path).read_text() == secret
        assert Path(key_path).stat().st_mode & 0o077 == 0
        if outcome == "launch_error":
            raise OSError(secret)
        return Process()

    monkeypatch.setattr(asyncio, "create_subprocess_exec", spawn)
    result = await claude_native._execute_claude_probe(config)
    assert result == ((0, "ok") if outcome == "success" else None)
    assert len(directories) == 1 and not directories[0].exists()
    assert secret not in caplog.text


def test_probe_static_credential_write_failure_prevents_launch(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    secret = "synthetic-unavailable"

    def fail(**kwargs: Any) -> None:
        raise OSError(secret)

    monkeypatch.setattr("tempfile.NamedTemporaryFile", fail)
    config = claude_native.ClaudeNativeConfig(
        env={}, api_key_helper=claude_native.ClaudeStaticKey(secret)
    )
    with pytest.raises(RuntimeError, match="private Claude credential") as error:
        with claude_native._claude_model_probe_invocation(config):
            pytest.fail("launched without the selected credential")
    assert secret not in str(error.value)


@pytest.mark.parametrize("source", ["api_key", "api_key_ref"])
def test_static_key_source_removed_even_after_rotation(
    monkeypatch: pytest.MonkeyPatch, source: str
) -> None:
    from triune.onboarding.provider_config import FamilyConfig, ProviderEntry

    monkeypatch.setenv("DO_NOT_TRACK", "1")
    monkeypatch.setenv("CUSTOM_CREDENTIAL", "1")
    family = FamilyConfig(
        base_url="https://gateway.invalid",
        api_key="$CUSTOM_CREDENTIAL" if source == "api_key" else None,
        api_key_ref="env:CUSTOM_CREDENTIAL" if source == "api_key_ref" else None,
    )
    entry = ProviderEntry(name="test", kind="key", families={"anthropic": family})
    config = claude_native._provider_config_for_native_claude(entry)
    monkeypatch.setenv("CUSTOM_CREDENTIAL", "new-key")
    monkeypatch.setenv("TRIUNE_CUSTOM_CREDENTIAL", "other-key")
    with claude_native._claude_model_probe_invocation(config) as (_, _, env):
        assert "CUSTOM_CREDENTIAL" not in env
        assert "TRIUNE_CUSTOM_CREDENTIAL" not in env
        assert env["DO_NOT_TRACK"] == "1"
        assert env["DISABLE_TELEMETRY"] == "1"


@pytest.mark.parametrize("secret", [" ", "synthetic\nother", "synthetic\0other"])
def test_invalid_static_key_fails_before_invocation(secret: str) -> None:
    with pytest.raises(ValueError, match="single-line API key") as error:
        claude_native.ClaudeStaticKey(secret)
    assert "synthetic" not in str(error.value)


@pytest.mark.parametrize("helper", [None, "", "printf test-token"])
def test_model_probe_uses_configured_auth_helper(
    monkeypatch: pytest.MonkeyPatch, helper: str | None
) -> None:
    for name in ("ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN"):
        monkeypatch.setenv(name, "ambient-credential")
    monkeypatch.setattr(
        "triune.claude_launcher.resolve_claude_launch", lambda command, args: (command, args)
    )
    config = (
        claude_native.ClaudeNativeConfig(
            env={"CLAUDE_CODE_USE_GATEWAY": "1"}, api_key_helper=helper
        )
        if helper is not None
        else None
    )

    with claude_native._claude_model_probe_invocation(config) as (_, args, env):
        for name in ("ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN"):
            if helper:
                assert name not in env
            else:
                assert env[name] == "ambient-credential"
        if helper:
            path = Path(args[args.index("--settings") + 1])
            assert helper not in " ".join(args)
            assert json.loads(path.read_text())["apiKeyHelper"] == helper
            if os.name == "posix":
                assert path.stat().st_mode & 0o077 == 0
        else:
            assert "--settings" not in args


def _stub_picker(
    monkeypatch: pytest.MonkeyPatch,
    models: list[dict[str, Any]] | None,
    *,
    default: str = "claude-opus-5",
    control_failure: str | None = None,
    legacy_failure: bool = False,
    help_text: str = "Usage: /model <name>. Available: opus, fable, best, fable[1m], default, "
    "or a full model ID.",
) -> list[tuple[str, ...]]:
    launches: list[tuple[str, ...]] = []
    events = [
        {
            "type": "control_response",
            "response": {
                "subtype": "success",
                "request_id": "model-catalog",
                "response": {"models": models},
            },
        },
        {"type": "system", "subtype": "init", "model": default},
        {
            "type": "result",
            "result": f"Current model: `Opus 5`\n{help_text}",
        },
    ]

    class Process:
        returncode = 0

        def __init__(self, alias: str | None) -> None:
            self.alias = alias

        async def communicate(self, input: bytes | None = None) -> tuple[bytes, bytes]:
            if input is None:
                if self.alias is not None:
                    model = "claude-fable-5-1" if "fable" in self.alias else "claude-opus-5"
                    return json.dumps(
                        {"type": "system", "subtype": "init", "model": model}
                    ).encode(), b""
                if legacy_failure:
                    self.returncode = 1
                    return b"", b"probe failed"
                return "\n".join(json.dumps(event) for event in events[1:]).encode(), b""
            if control_failure == "timeout":
                self.returncode = None
                raise TimeoutError
            if control_failure == "cancelled":
                self.returncode = None
                raise asyncio.CancelledError
            if control_failure == "exit":
                self.returncode = 1
                return b"", b"unsupported control request"
            if control_failure == "unsupported":
                return json.dumps(
                    {
                        "type": "control_response",
                        "response": {"subtype": "error", "request_id": "model-catalog"},
                    }
                ).encode(), b""
            requests = [json.loads(line) for line in input.splitlines()]
            assert requests[0] == {
                "type": "control_request",
                "request_id": "model-catalog",
                "request": {"subtype": "initialize"},
            }
            assert requests[1]["message"] == {"role": "user", "content": "/model"}
            if control_failure == "after_picker":
                self.returncode = 1
            return "\n".join(json.dumps(event) for event in events).encode(), b""

        def kill(self) -> None:
            self.returncode = -9

        async def wait(self) -> int:
            assert self.returncode == -9
            return self.returncode

    async def spawn(command: str, *args: str, **kwargs: Any) -> Process:
        launches.append(args)
        alias = args[args.index("--model") + 1] if "--model" in args else None
        if "--input-format" in args:
            assert kwargs["stdin"] == asyncio.subprocess.PIPE
        return Process(alias)

    monkeypatch.setattr(
        claude_native,
        "asyncio",
        SimpleNamespace(**{**vars(asyncio), "create_subprocess_exec": spawn}),
    )
    return launches


@pytest.mark.parametrize("control_failure", [None, "after_picker"])
@pytest.mark.parametrize("disabled_row", [False, True], ids=["hidden", "disabled"])
@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-bdce3c8e5470dc"
)
async def test_catalog_excludes_unavailable_fable(
    monkeypatch: pytest.MonkeyPatch, disabled_row: bool, control_failure: str | None
) -> None:
    models: list[dict[str, Any]] = [
        {"value": "default", "resolvedModel": "claude-opus-5", "displayName": "Default"},
        {"value": "opus", "resolvedModel": "claude-opus-5", "displayName": "Opus 5"},
    ]
    if disabled_row:
        models.append(
            {
                "value": "fable",
                "resolvedModel": "claude-fable-5-1",
                "displayName": "Fable (disabled)",
                "disabled": True,
                "description": "Requires usage credits",
            }
        )
    launches = _stub_picker(monkeypatch, models, control_failure=control_failure)

    assert await claude_native.claude_model_catalog(None) == [
        {"id": "opus", "model": "claude-opus-5", "displayName": "Opus 5", "isDefault": True}
    ]
    assert len(launches) == 1


@pytest.mark.parametrize("default", ["fable", "claude-fable-5-1"])
@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-96f3d1cb6f9d97"
)
async def test_catalog_does_not_restore_a_disabled_default(
    monkeypatch: pytest.MonkeyPatch, default: str
) -> None:
    _stub_picker(
        monkeypatch,
        [{"value": "fable", "resolvedModel": "claude-fable-5-1", "disabled": True}],
        default=default,
    )
    assert await claude_native.claude_model_catalog(None) == []


@pytest.mark.parametrize("configured", [False, True])
@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-5a6a5cd8c60259"
)
async def test_catalog_uses_cli_managed_picker_for_every_launch_config(
    monkeypatch: pytest.MonkeyPatch, configured: bool
) -> None:
    _stub_picker(
        monkeypatch,
        [{"value": "gateway-opus", "resolvedModel": "gateway-opus", "displayName": "Opus"}],
        default="gateway-opus",
    )
    # Managed-file rows alone cannot describe the CLI's availability decisions.
    monkeypatch.setattr(
        "triune.onboarding.ambient.claude_managed_model_picker",
        lambda: (("fable", "Fable"), ("gateway-opus", "Opus")),
    )
    config = claude_native.ClaudeNativeConfig(env={}, model="gateway-opus") if configured else None
    assert await claude_native.claude_model_catalog(config) == [
        {"id": "gateway-opus", "model": "gateway-opus", "displayName": "Opus", "isDefault": True}
    ]


@pytest.mark.parametrize("failure", [None, "unsupported", "exit", "timeout"])
@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-57e7bcf2ff41bf"
)
async def test_catalog_falls_back_for_older_claude(
    monkeypatch: pytest.MonkeyPatch, failure: str | None
) -> None:
    launches = _stub_picker(
        monkeypatch,
        None,
        control_failure=failure,
        help_text="Available: `opus`, default, or a full model ID.",
    )
    monkeypatch.setattr(
        "triune.onboarding.ambient.claude_managed_model_picker",
        lambda: (("fable", "Fable"),),
    )
    assert await claude_native.claude_model_catalog(None) == [
        {"id": "opus", "model": "claude-opus-5", "displayName": "opus", "isDefault": True}
    ]
    assert len(launches) == 3
    assert "--input-format" in launches[0]
    assert launches[1][:2] == ("-p", "/model")
    assert "--input-format" not in launches[1]
    assert "--model" in launches[2]


@pytest.mark.parametrize("configured", [False, True])
@pytest.mark.parametrize(
    "models",
    [[], [{"value": "fable", "resolvedModel": "claude-fable-5-1", "disabled": True}]],
    ids=["empty", "disabled-only"],
)
@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-019fdbc9c7c51b"
)
async def test_empty_structured_catalog_never_falls_back(
    monkeypatch: pytest.MonkeyPatch, configured: bool, models: list[dict[str, Any]]
) -> None:
    launches = _stub_picker(monkeypatch, models)
    config = (
        claude_native.ClaudeNativeConfig(env={}, model="gateway-default") if configured else None
    )
    assert await claude_native.claude_model_catalog(config) == []
    assert len(launches) == 1


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-f62c5a616b2009"
)
async def test_default_only_structured_picker_keeps_its_enabled_default(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _stub_picker(monkeypatch, [{"value": "default", "resolvedModel": "claude-opus-5"}])
    assert await claude_native.claude_model_catalog(None) == [
        {
            "id": "claude-opus-5",
            "model": "claude-opus-5",
            "displayName": "Opus 5",
            "isDefault": True,
        }
    ]


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-5ff4563bc71c15"
)
async def test_disabled_only_refresh_replaces_the_cached_catalog(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    monkeypatch.setenv("TRIUNE_DATA_DIR", str(tmp_path))
    monkeypatch.setattr(claude_native, "claude_catalog_fingerprint", lambda _: "test-picker")
    model = {"value": "opus", "resolvedModel": "claude-opus-5", "displayName": "Opus 5"}
    _stub_picker(monkeypatch, [model])
    assert await claude_native.claude_launch_catalog(None)

    launches = _stub_picker(monkeypatch, [{**model, "disabled": True}])
    assert await claude_native.claude_reprobed_launch_catalog(None) == []
    assert await claude_native.claude_launch_catalog(None) == []
    assert len(launches) == 1


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-506170497067f4"
)
async def test_legacy_catalog_keeps_observed_default_without_help(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _stub_picker(monkeypatch, None, help_text="")
    assert await claude_native.claude_model_catalog(None) == [
        {
            "id": "claude-opus-5",
            "model": "claude-opus-5",
            "displayName": "Opus 5",
            "isDefault": True,
        }
    ]


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-491d0cbe62fa31"
)
async def test_legacy_catalog_failure_preserves_probe_failure(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _stub_picker(monkeypatch, None, legacy_failure=True)
    assert await claude_native.claude_model_catalog(None) is None


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-42c4d52b376732"
)
async def test_cancelled_catalog_probe_never_starts_a_fallback(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    launches = _stub_picker(monkeypatch, None, control_failure="cancelled")
    with pytest.raises(asyncio.CancelledError):
        await claude_native.claude_model_catalog(None)
    assert len(launches) == 1


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-544b672ec7dbf8"
)
async def test_catalog_keeps_enabled_fable_and_future_picker_models(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _stub_picker(
        monkeypatch,
        [
            {"value": "fable", "resolvedModel": "claude-fable-5-1", "displayName": "Fable 5.1"},
            {"value": "future", "resolvedModel": "vendor-future", "displayName": "Future model"},
        ],
        default="claude-fable-5-1",
    )
    assert await claude_native.claude_model_catalog(None) == [
        {
            "id": "fable",
            "model": "claude-fable-5-1",
            "displayName": "Fable 5.1",
            "isDefault": True,
        },
        {"id": "future", "model": "vendor-future", "displayName": "Future model"},
    ]
