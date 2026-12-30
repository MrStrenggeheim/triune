# Modified for Triune.
"""Session profiles tests for Codex app server."""

from __future__ import annotations

import asyncio
import json
import os
import stat
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import pytest

try:
    import tomllib
except ImportError:  # pragma: no cover - Python < 3.11
    import tomli as tomllib  # type: ignore[no-redef]
from tests.harnesses.codex_native.app_server._support import (
    _PLAIN_TOOL_APPROVALS,
    _disable_codex_startup_rpc,
    _set_codex_version,
    _test_app_server,
)
from triune.harnesses.codex_native.app_server import (
    _FRAMEWORK_APPROVED_TOOLS,
    _build_native_codex_app_server_argv,
    framework_approved_tools,
)
from triune.inner.codex_executor import (
    _provider_codex_config_overrides,
)

_ROUTED_TOOL_APPROVALS = {
    "sys_session_rename": {"approval_mode": "approve"},
    "sys_session_create": {"approval_mode": "approve"},
    "sys_agent_list": {"approval_mode": "approve"},
    "sys_session_send": {"approval_mode": "approve"},
    "sys_read_inbox": {"approval_mode": "approve"},
}


def test_the_framework_tool_approvals_are_scoped_to_the_session_class() -> None:
    assert set(framework_approved_tools(routed_spawns=False)) == set(_PLAIN_TOOL_APPROVALS)
    assert set(framework_approved_tools(routed_spawns=True)) == set(_ROUTED_TOOL_APPROVALS)
    # The base set is a subset of the routed one, so a routed session never
    # loses an approval a plain session has.
    assert set(_FRAMEWORK_APPROVED_TOOLS) <= set(_ROUTED_TOOL_APPROVALS)


# Routed sessions add the spawn gate and tool approvals only on supported
# versions. All sessions retain the CLI catalog.


def _stub_model_catalog_probe(monkeypatch: pytest.MonkeyPatch) -> list[str]:
    """Replace the ``codex debug models`` probe and record its calls."""
    from triune.inner import codex_executor

    probes: list[str] = []

    def _probe(codex_path: str, source_home: Path, *, timeout: float) -> dict[str, Any]:
        del source_home, timeout
        probes.append(codex_path)
        return {
            "models": [
                {"slug": "gpt-5.6-luna", "visibility": "list", "supported_reasoning_levels": []}
            ]
        }

    monkeypatch.setattr(codex_executor, "_find_codex_cli", lambda: "/bin/codex")
    monkeypatch.setattr(codex_executor, "_MODEL_CATALOG_CACHE", {})
    monkeypatch.setattr(codex_executor, "_MODEL_CATALOG_FAILURES", {})
    monkeypatch.setattr(codex_executor, "_probe_codex_model_catalog", _probe)
    return probes


async def _start_codex_home(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    *,
    env: dict[str, str],
) -> tuple[Path, list[str]]:
    """Boot an app-server with *env* and return its home plus probe calls."""
    real_codex_home = tmp_path / "real-codex-home"
    real_codex_home.mkdir()
    (real_codex_home / "config.toml").write_text('model = "gpt-5.5"\n', encoding="utf-8")
    (real_codex_home / "hooks.json").write_text(
        json.dumps(
            {
                "hooks": {
                    "PreToolUse": [{"hooks": [{"type": "command", "command": "user-pre"}]}],
                    "Stop": [{"hooks": [{"type": "command", "command": "user-stop"}]}],
                }
            }
        ),
        encoding="utf-8",
    )
    codex_home = tmp_path / "codex-home"
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    monkeypatch.setenv("CODEX_HOME", str(real_codex_home))
    _disable_codex_startup_rpc(monkeypatch)
    probes = _stub_model_catalog_probe(monkeypatch)

    server = _test_app_server(tmp_path, codex_home, tmp_path / "bridge", workspace, env)
    await server.start()
    await server.close()
    return codex_home, probes


#: The regex the routing gate is registered under (codex flattens the tool name).
_SPAWN_MATCHER = r".*spawn_agent"


def _mcp_tool_approvals(codex_home: Path) -> dict[str, Any]:
    parsed = tomllib.loads((codex_home / "config.toml").read_text(encoding="utf-8"))
    return parsed["mcp_servers"]["triune"]["tools"]


def _hook_matchers(codex_home: Path, event: str) -> list[str | None]:
    payload = json.loads((codex_home / "hooks.json").read_text(encoding="utf-8"))
    return [entry.get("matcher") for entry in payload["hooks"].get(event, [])]


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-faf09089b6e51b"
)
async def test_a_plain_codex_native_session_looks_like_a_plain_codex_session(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    codex_home, probes = await _start_codex_home(tmp_path, monkeypatch, env={})

    assert probes == []
    assert not (codex_home / "model_catalog.json").exists()
    assert "model_catalog_json" not in (codex_home / "config.toml").read_text(encoding="utf-8")
    assert _mcp_tool_approvals(codex_home) == _PLAIN_TOOL_APPROVALS
    # The policy gate and the user's own hooks are a plain codex session's
    # pre-existing PreToolUse entries; what it must not gain is a gate on the
    # spawn tool, which stalls ~30 s on a wedged server before failing open.
    assert _SPAWN_MATCHER not in _hook_matchers(codex_home, "PreToolUse")


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-fbdb792c4b182a"
)
async def test_a_smart_routing_codex_native_session_gains_the_spawn_apparatus(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Pinned and auto-harness alike: the routed spawn has to be able to run.

    The pinned class used to be withheld the advertisement, which took the
    ``spawn_agent`` gate AND the four routed-spawn approvals with it — so a
    pinned Smart Routing session's spawns did not merely go unrouted, they
    stalled on an approval prompt nobody was watching.
    """
    from triune.inner.codex_executor import (
        CODEX_ROUTER_DIR_ENV_VAR,
        CODEX_ROUTER_SESSION_ID_ENV_VAR,
    )

    router_dir = tmp_path / "router"
    router_dir.mkdir()
    codex_home, probes = await _start_codex_home(
        tmp_path,
        monkeypatch,
        env={
            CODEX_ROUTER_DIR_ENV_VAR: str(router_dir),
            CODEX_ROUTER_SESSION_ID_ENV_VAR: "conv_abc",
        },
    )

    assert probes == []
    assert not (codex_home / "model_catalog.json").exists()
    assert "model_catalog_json" not in (codex_home / "config.toml").read_text(encoding="utf-8")
    assert _mcp_tool_approvals(codex_home) == _ROUTED_TOOL_APPROVALS
    # Triune's policy hook stays first, then the spawn gate, then user hooks.
    assert _hook_matchers(codex_home, "PreToolUse") == [None, _SPAWN_MATCHER, None]


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-3b6810754f30df"
)
async def test_an_old_codex_skips_the_routed_spawn_gate(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Below the spawn gate CLI floor the session launches without routing."""
    from triune.inner.codex_executor import (
        CODEX_ROUTER_DIR_ENV_VAR,
        CODEX_ROUTER_SESSION_ID_ENV_VAR,
    )

    router_dir = tmp_path / "router"
    router_dir.mkdir()
    _set_codex_version(monkeypatch, (0, 144, 9))
    codex_home, probes = await _start_codex_home(
        tmp_path,
        monkeypatch,
        env={
            CODEX_ROUTER_DIR_ENV_VAR: str(router_dir),
            CODEX_ROUTER_SESSION_ID_ENV_VAR: "conv_abc",
        },
    )

    assert probes == []
    assert not (codex_home / "model_catalog.json").exists()
    assert _mcp_tool_approvals(codex_home) == _PLAIN_TOOL_APPROVALS
    assert _SPAWN_MATCHER not in _hook_matchers(codex_home, "PreToolUse")


@pytest.mark.parametrize("static", [False, True])
async def test_native_codex_materializes_provider_auth_for_app_server_and_tui(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture, static: bool
) -> None:
    """Native app-server and remote TUI argv contain no provider secret."""
    from triune.harnesses.codex_native import app_server as codex_native_app_server

    source_home = tmp_path / "source-codex-home"
    source_home.mkdir()
    (source_home / "config.toml").write_text(
        'model_providers = { existing = { name = "Existing", '
        'base_url = "https://existing.invalid/v1", wire_api = "responses" } }\n',
        encoding="utf-8",
    )
    codex_home = tmp_path / "codex-home"
    bridge_dir = tmp_path / "bridge"
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    monkeypatch.setenv("CODEX_HOME", str(source_home))
    _disable_codex_startup_rpc(monkeypatch)
    _set_codex_version(monkeypatch, (0, 177, 4))
    monkeypatch.setattr(
        codex_native_app_server, "acquire_codex_native_process_owner_lock", lambda: None
    )
    monkeypatch.setattr(codex_native_app_server, "unregister_codex_native_process", lambda _: None)
    monkeypatch.setattr(codex_native_app_server, "harness_stderr_capture_enabled", lambda: False)
    caplog.set_level("DEBUG", logger=codex_native_app_server.__name__)
    secret = "sentinel-$literal-'test'"
    command = "credential-helper --token sk-sentinel-do-not-use"
    spawns = []

    async def spawn(*args: str, **kwargs: Any) -> SimpleNamespace:
        spawns.append(args)
        assert secret not in " ".join(args)
        assert secret not in kwargs["env"].values()
        assert command not in " ".join(args)
        stderr = asyncio.StreamReader()
        if static:
            stderr.feed_data(f"Invalid configuration: {secret}\n".encode())
        stderr.feed_eof()
        return SimpleNamespace(pid=1234, returncode=0, stderr=stderr)

    monkeypatch.setattr(asyncio, "create_subprocess_exec", spawn)

    server = _test_app_server(tmp_path, codex_home, bridge_dir, workspace)
    server.reconcile_process_registry = False
    if static:
        server.env["OPENAI_CUSTOM_KEY"] = secret
    server.config_overrides = [
        *_provider_codex_config_overrides(
            model="test-model",
            base_url="https://provider.invalid/v1",
            api_key=secret if static else None,
            auth_command=None if static else command,
            wire_api="responses",
        ),
        'approval_policy="never"',
        'sandbox_mode="danger-full-access"',
    ]
    await server.start()
    assert server.stderr_task is not None
    await server.stderr_task
    await server.close()
    assert len(spawns) == 1
    assert secret not in repr(server)
    assert secret not in caplog.text
    if static:
        assert server.recent_stderr == ["Invalid configuration: [REDACTED]"]
        assert secret not in server._codex_config_error_hint()

    app_server_argv = _build_native_codex_app_server_argv(
        tagged_argv0="codex session-tag",
        listen_url="ws://127.0.0.1:9876",
        config_overrides=server.config_overrides,
    )
    remote_argv = codex_native_app_server.build_codex_remote_args(
        codex_args=(),
        thread_id=None,
        remote_url="ws://127.0.0.1:9876",
        config_overrides=tuple(server.config_overrides),
    )
    assert all("sk-sentinel-do-not-use" not in arg for arg in app_server_argv)
    assert all("sk-sentinel-do-not-use" not in arg for arg in remote_argv)
    assert secret not in repr((app_server_argv, remote_argv, server.env))
    assert secret not in (source_home / "config.toml").read_text()
    assert 'model_provider="triune_provider"' in app_server_argv
    assert 'model_provider="triune_provider"' in remote_argv
    assert 'approval_policy="never"' in app_server_argv
    assert 'sandbox_mode="danger-full-access"' in app_server_argv

    config_path = codex_home / "config.toml"
    config = tomllib.loads(config_path.read_text(encoding="utf-8"))
    provider = config["model_providers"]["triune_provider"]
    assert config["model_providers"]["existing"]["name"] == "Existing"
    assert provider["base_url"] == "https://provider.invalid/v1"
    if static:
        assert provider["experimental_bearer_token"] == secret
        assert "auth" not in provider
    else:
        assert provider["auth"]["args"] == ["-c", command]
        assert provider["auth"]["refresh_interval_ms"] > 0
        assert "experimental_bearer_token" not in provider
    assert provider["wire_api"] == "responses"
    assert stat.S_IMODE(codex_home.stat().st_mode) == 0o700
    assert stat.S_IMODE(config_path.stat().st_mode) == 0o600


def test_remote_codex_rejects_unmaterialized_provider_config() -> None:
    """Remote TUI construction fails closed on provider table overrides."""
    from triune.harnesses.codex_native import app_server as codex_native_app_server

    provider_override = _provider_codex_config_overrides(
        model=None,
        base_url="https://provider.invalid/v1",
        auth_command="printf %s sk-sentinel-do-not-use",
        wire_api="responses",
    )[-1]

    with pytest.raises(ValueError, match="must be materialized") as error:
        _build_native_codex_app_server_argv(
            tagged_argv0="codex",
            listen_url="ws://127.0.0.1:9876",
            config_overrides=[provider_override],
        )
    assert "sk-sentinel-do-not-use" not in str(error.value)
    with pytest.raises(ValueError, match="must be materialized"):
        codex_native_app_server.build_codex_remote_args(
            codex_args=(),
            thread_id=None,
            remote_url="ws://127.0.0.1:9876",
            config_overrides=(provider_override,),
        )


@pytest.mark.parametrize("extra", ['auth={command="other"}', 'env_key="OTHER"', ""])
def test_invalid_static_codex_provider_does_not_expose_key(extra: str) -> None:
    from triune.harnesses.codex_native import app_server

    key = "synthetic-key" if extra else "synthetic-key\nother"
    override = (
        "model_providers.test={experimental_bearer_token="
        + json.dumps(key)
        + ("," + extra if extra else "")
        + "}"
    )
    with pytest.raises(ValueError, match="credentials") as error:
        app_server._native_provider_keys([override])
    assert "synthetic-key" not in str(error.value)


async def test_static_codex_probe_is_private_and_sanitizes_early_exit(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    from triune.harnesses.codex_native import app_server

    secret = "synthetic-discovery-$VALUE"
    endpoint = "https://gateway.invalid/mounted/v1"
    monkeypatch.setenv("CODEX_HOME", str(tmp_path / "source"))
    monkeypatch.setenv("OPENAI_CUSTOM_KEY", secret)
    monkeypatch.setattr(app_server, "_allocate_loopback_port", lambda: 12345)
    monkeypatch.setattr(app_server, "acquire_codex_native_process_owner_lock", lambda: None)
    monkeypatch.setattr(app_server, "unregister_codex_native_process", lambda _: None)
    homes: list[Path] = []

    async def spawn(*args: str, **kwargs: Any) -> SimpleNamespace:
        assert secret not in " ".join(args)
        assert secret not in kwargs["env"].values()
        home = Path(kwargs["env"]["CODEX_HOME"])
        homes.append(home)
        path = home / "config.toml"
        assert path.stat().st_mode & 0o077 == 0
        provider = tomllib.loads(path.read_text())["model_providers"]["triune_provider"]
        assert provider["experimental_bearer_token"] == secret
        assert provider["base_url"] == endpoint
        assert "auth" not in provider
        stderr = asyncio.StreamReader()
        stderr.feed_data(f"rejected: {secret}\n".encode())
        stderr.feed_eof()
        return SimpleNamespace(
            pid=None, returncode=1, stderr=stderr, wait=lambda: asyncio.sleep(0, result=1)
        )

    monkeypatch.setattr(asyncio, "create_subprocess_exec", spawn)
    launch = app_server.NativeCodexLaunch(
        config_overrides=_provider_codex_config_overrides(
            model=None, base_url=endpoint, api_key=secret, auth_command=None, wire_api="responses"
        ),
        model=None,
    )
    with pytest.raises(RuntimeError) as error:
        await app_server.probe_codex_model_options(codex_path="/fake/codex", launch=launch)
    assert secret not in str(error.value)
    assert secret not in caplog.text
    assert len(homes) == 1 and not homes[0].exists()
