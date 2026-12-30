# Modified for Triune.
"""Launch config tests for Codex app server."""

from __future__ import annotations

import asyncio
import json
import os
import sys
from pathlib import Path
from typing import Any

import pytest
import tomlkit
from cachetools import TTLCache

try:
    import tomllib
except ImportError:  # pragma: no cover - Python < 3.11
    import tomli as tomllib  # type: ignore[no-redef]
from tests.harnesses.codex_native.app_server._support import (
    _disable_codex_startup_rpc,
    _test_app_server,
)
from triune.harnesses.codex_native.app_server import (
    build_codex_native_server,
    codex_terminal_env,
)


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-1a65040ce78765"
)
def test_native_codex_resource_attributes_reach_server_and_terminal(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("OTEL_RESOURCE_ATTRIBUTES", "deployment=example,launch_mode=direct")
    monkeypatch.setenv("OTEL_EXPORTER_OTLP_HEADERS", "Authorization=Bearer test-token")
    app_server = build_codex_native_server(
        socket_path=tmp_path / "codex.sock",
        codex_home=tmp_path / "codex-home",
        cwd=tmp_path,
        model=None,
        bridge_dir=tmp_path / "bridge",
        codex_path=sys.executable,
    )

    for env in (app_server.env, codex_terminal_env(app_server)):
        assert {key: value for key, value in env.items() if key.startswith("OTEL_")} == {
            "OTEL_RESOURCE_ATTRIBUTES": "deployment=example,launch_mode=triune"
        }


def test_build_codex_native_server_without_bypass_emits_no_bypass_config(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """
    The default (``bypass_sandbox=False``) writes no approval/sandbox overrides.

    Guards the safe default: an app-server built without the opt-in must
    leave Codex's normal approval-prompt + own-sandbox stance untouched, so
    no ``approval_policy`` / ``sandbox_mode`` override leaks in. A regression
    that always emitted them would silently disable the sandbox for every
    native Codex session.
    """
    monkeypatch.setattr(
        "triune.harnesses.codex_native.app_server._find_codex_cli",
        lambda: sys.executable,
    )
    app_server = build_codex_native_server(
        socket_path=tmp_path / "codex.sock",
        codex_home=tmp_path / "codex-home",
        cwd=tmp_path,
        model=None,
        bridge_dir=tmp_path / "bridge",
        ap_server_url=None,
        ap_auth_headers={},
    )

    overrides = "\n".join(app_server.config_overrides)
    assert "approval_policy" not in overrides
    assert "sandbox_mode" not in overrides


def test_build_codex_native_server_bypass_emits_full_access_config(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """
    ``bypass_sandbox=True`` puts the app-server threads into the bypass stance.

    The ``--remote`` TUI launched with
    ``--dangerously-bypass-approvals-and-sandbox`` fixes the thread's
    approval/sandbox stance, but the chat/forwarder seam drives the SAME
    thread through the app-server, so the app-server config must match —
    ``approval_policy="never"`` (no prompts a headless seam can't answer)
    and ``sandbox_mode="danger-full-access"`` (commands run with no command
    sandbox, the #657 ask). Without these the app-server-driven turns would
    keep prompting / keep the sandbox even though the TUI bypassed it.
    """
    monkeypatch.setattr(
        "triune.harnesses.codex_native.app_server._find_codex_cli",
        lambda: sys.executable,
    )
    app_server = build_codex_native_server(
        socket_path=tmp_path / "codex.sock",
        codex_home=tmp_path / "codex-home",
        cwd=tmp_path,
        model=None,
        bridge_dir=tmp_path / "bridge",
        ap_server_url=None,
        ap_auth_headers={},
        bypass_sandbox=True,
    )

    assert 'approval_policy="never"' in app_server.config_overrides
    assert 'sandbox_mode="danger-full-access"' in app_server.config_overrides


@pytest.mark.parametrize(
    ("model", "extra_overrides"),
    [
        ("gpt-5.5", ['model_provider="openai"']),
        ("gpt-5.6-terra", ['model_provider="openai"']),
        ("org/Model+🚀@Preview", ['model_provider="openai"']),
        ("gpt-5.6-sol", None),
        ("gpt-5.5", ['model_provider="custom"']),
    ],
)
@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-d8d6d00f23a492"
)
def test_launch_argv_and_config_pin_name_the_same_model(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    model: str,
    extra_overrides: list[str] | None,
) -> None:
    """The CLI model argument and private configuration use the same exact ID."""

    monkeypatch.setattr(
        "triune.harnesses.codex_native.app_server._find_codex_cli",
        lambda: sys.executable,
    )
    app_server = build_codex_native_server(
        socket_path=tmp_path / "codex.sock",
        codex_home=tmp_path / "codex-home",
        cwd=tmp_path,
        model=model,
        bridge_dir=tmp_path / "bridge",
        ap_server_url=None,
        ap_auth_headers={},
        extra_config_overrides=list(extra_overrides) if extra_overrides else None,
    )

    argv_models = [
        override.split("=", 1)[1]
        for override in app_server.config_overrides
        if override.split("=", 1)[0] == "model"
    ]
    assert len(argv_models) == 1, app_server.config_overrides
    assert tomllib.loads(f"model={argv_models[0]}")["model"] == json.loads(argv_models[0])
    argv_model = json.loads(argv_models[0]) if argv_models[0].startswith('"') else argv_models[0]
    assert argv_model == app_server.pinned_model == model


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-b2ba3520db3971"
)
async def test_start_pins_reasoning_effort_in_config(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """
    Startup seeds ``model_reasoning_effort`` from the session's persisted effort.

    The private config is a copy of the user's shared one, whose effort line is
    whatever the user last ran. Both the app-server and the ``--remote`` TUI
    read it at thread creation, so a session created or forked at ``ultra``
    otherwise starts (and reports in the TUI footer) that stale level.
    """
    real_codex_home = tmp_path / "real-codex-home"
    real_codex_home.mkdir()
    original = 'model_reasoning_effort = "medium"\n'
    (real_codex_home / "config.toml").write_text(original, encoding="utf-8")
    codex_home = tmp_path / "codex-home"
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    monkeypatch.setenv("CODEX_HOME", str(real_codex_home))
    _disable_codex_startup_rpc(monkeypatch)

    server = _test_app_server(tmp_path, codex_home, tmp_path / "bridge", workspace)
    server.pinned_effort = "ultra"
    await server.start()
    await server.close()

    rendered = (codex_home / "config.toml").read_text(encoding="utf-8")
    assert tomllib.loads(rendered)["model_reasoning_effort"] == "ultra"
    assert rendered.count("model_reasoning_effort") == 1
    assert (real_codex_home / "config.toml").read_text(encoding="utf-8") == original


def test_build_codex_native_server_owns_add_dir_roots(tmp_path: Path) -> None:
    """``--add-dir`` roots resolve against the workspace, as Codex resolves them."""
    app_server = build_codex_native_server(
        socket_path=tmp_path / "codex.sock",
        codex_home=tmp_path / "codex-home",
        cwd=tmp_path / "workspace",
        model=None,
        bridge_dir=tmp_path / "bridge",
        codex_path="/opt/codex/bin/codex",
        terminal_launch_args=("--add-dir", "attachments", "--add-dir=/shared"),
    )

    assert app_server.writable_roots == (str(tmp_path / "workspace" / "attachments"), "/shared")


async def test_start_writes_add_dir_roots_for_remote_threads(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """
    Startup appends ``--add-dir`` roots to the private workspace-write roots.

    The ``--remote`` TUI cannot pass them, and the thread it starts takes its
    writable roots from this config. The user's own roots stay first.
    """
    real_codex_home = tmp_path / "real-codex-home"
    real_codex_home.mkdir()
    original = '[sandbox_workspace_write]\nwritable_roots = ["/configured"]\n'
    (real_codex_home / "config.toml").write_text(original, encoding="utf-8")
    codex_home = tmp_path / "codex-home"
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    monkeypatch.setenv("CODEX_HOME", str(real_codex_home))
    _disable_codex_startup_rpc(monkeypatch)

    server = _test_app_server(tmp_path, codex_home, tmp_path / "bridge", workspace)
    server.writable_roots = (str(tmp_path / "attachments"), "/configured")
    await server.start()
    await server.close()

    rendered = tomllib.loads((codex_home / "config.toml").read_text(encoding="utf-8"))
    assert rendered["sandbox_workspace_write"]["writable_roots"] == [
        "/configured",
        str(tmp_path / "attachments"),
    ]
    assert (real_codex_home / "config.toml").read_text(encoding="utf-8") == original


@pytest.fixture
def offline_codex_startup(monkeypatch: pytest.MonkeyPatch) -> None:
    from unittest.mock import AsyncMock

    from triune.harnesses.codex_native import app_server

    _disable_codex_startup_rpc(monkeypatch)
    monkeypatch.setattr(app_server, "_codex_cli_version", AsyncMock(return_value=None))
    monkeypatch.setattr(app_server, "reconcile_codex_native_process_registry", lambda: None)
    monkeypatch.setattr(app_server.CodexNativeAppServer, "_spawn_app_server_process", AsyncMock())


@pytest.mark.usefixtures("offline_codex_startup")
@pytest.mark.parametrize(
    ("requested", "inherited", "expected"),
    [
        ("xhigh", "low", None),
        ("persistent", "low", "persistent"),
        (None, "xhigh", "high"),
        (None, "high", "high"),
    ],
)
@pytest.mark.parametrize("pin_model", [True, False])
@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-55a2eb6d75348e"
)
async def test_start_clamps_effort_to_catalog(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    requested: str | None,
    inherited: str,
    expected: str | None,
    pin_model: bool,
) -> None:
    """Only inherited defaults may switch to a supported effort during launch."""
    source_home = tmp_path / "source"
    source_home.mkdir()
    original = f'model = "gpt-5.4"\nmodel_reasoning_effort = "{inherited}"\n'
    (source_home / "config.toml").write_text(original)
    monkeypatch.setenv("CODEX_HOME", str(source_home))
    server = _test_app_server(tmp_path, tmp_path / "codex-home", tmp_path / "bridge", tmp_path)
    server.pinned_model = "gpt-5.4" if pin_model else None
    server.pinned_effort = requested
    server.model_catalog_rows = [
        {
            "id": "gpt-5.4",
            "supportedReasoningEfforts": (
                ["low", "high", "persistent"] if requested == "persistent" else ["low", "high"]
            ),
        }
    ]

    try:
        if expected is None:
            with pytest.raises(ValueError, match=r"xhigh.*not supported"):
                await server.start()
            assert (source_home / "config.toml").read_text() == original
            return
        await server.start()
        config = tomllib.loads((server.codex_home / "config.toml").read_text())
        assert config["model_reasoning_effort"] == expected
        assert (source_home / "config.toml").read_text() == original
    finally:
        await server.close()


@pytest.mark.usefixtures("offline_codex_startup")
@pytest.mark.parametrize(
    ("write_failure", "symlink_config"),
    [
        (None, False),
        (None, True),
        ("rejected", False),
        ("rejected", True),
        ("disconnected", False),
        ("timeout", False),
        ("unwritable", False),
        ("explicit", False),
    ],
)
@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-4b30d16eb6680f"
)
async def test_start_without_catalog_snapshot_checks_the_live_models(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
    write_failure: str | None,
    symlink_config: bool,
) -> None:
    """Startup repairs the private config without touching the source, locally if the RPC fails."""
    from unittest.mock import AsyncMock, call

    from triune.harnesses.codex_native import app_server

    source_home = tmp_path / "source"
    source_home.mkdir()
    original = 'model = "gpt-5.4"\nmodel_reasoning_effort = "max"\n'
    (source_home / "config.toml").write_text(original)
    private_home = tmp_path / "codex-home"
    if symlink_config:
        private_home.mkdir()
        (private_home / "config.toml").symlink_to(source_home / "config.toml")
    monkeypatch.setenv("CODEX_HOME", str(source_home))
    client = AsyncMock(spec=app_server.CodexAppServerClient)

    async def request(method: str, params: dict[str, Any]) -> dict[str, object]:
        if method == "model/list":
            return {
                "result": {
                    "data": [
                        {
                            "id": "gpt-5.4",
                            "supportedReasoningEfforts": [{"reasoningEffort": "xhigh"}],
                        }
                    ]
                }
            }
        assert method == "config/batchWrite"
        if write_failure in ("rejected", "unwritable"):
            raise app_server.CodexAppServerResponseError(
                {"code": -32601, "message": "unavailable"}
            )
        if write_failure == "disconnected":
            raise ConnectionError("control socket disconnected")
        if write_failure == "timeout":
            await asyncio.Event().wait()
        # Perform the write so an unmaterialized symlink would change the source.
        config_path = Path(params["filePath"])
        document = tomlkit.parse(config_path.read_text())
        for edit in params["edits"]:
            document[edit["keyPath"]] = edit["value"]
        config_path.write_text(tomlkit.dumps(document))
        return {"result": {}}

    client.request.side_effect = request
    monkeypatch.setattr(app_server, "_EFFORT_CATALOG_TIMEOUT_SECONDS", 0.05)
    monkeypatch.setattr(app_server, "_EFFORT_REPAIR_WRITE_TIMEOUT_SECONDS", 0.05)
    monkeypatch.setattr(
        app_server.CodexNativeAppServer, "_wait_until_ready", AsyncMock(return_value=client)
    )
    trust = AsyncMock()
    monkeypatch.setattr(app_server.CodexNativeAppServer, "_trust_policy_hooks", trust)
    server = _test_app_server(tmp_path, private_home, tmp_path / "bridge", tmp_path)
    if write_failure == "explicit":
        server.pinned_effort = "persistent"
        with pytest.raises(ValueError, match=r"persistent.*not supported"):
            await server.start()
        client.request.assert_awaited_once_with("model/list", {"includeHidden": True})
        assert (source_home / "config.toml").read_text() == original
        return
    # A previous server on this transport left capabilities that allowed max.
    transport = str(server.socket_path)
    stale_catalog: TTLCache[str, list[dict[str, Any]]] = TTLCache(maxsize=2, ttl=60)
    stale_catalog[transport] = [
        {"id": "gpt-5.4", "supportedReasoningEfforts": [{"reasoningEffort": "max"}]}
    ]
    stale_misses: TTLCache[str, set[str]] = TTLCache(maxsize=2, ttl=60)
    stale_misses[transport] = {"gpt-5.4"}
    monkeypatch.setattr(app_server, "_effort_catalog_cache", stale_catalog)
    monkeypatch.setattr(app_server, "_effort_catalog_misses", stale_misses)

    if write_failure == "unwritable":
        # With both repair writes failing, startup stops before any TUI thread exists.
        def unwritable(*args: object) -> None:
            raise PermissionError("private config is read-only")

        monkeypatch.setattr(app_server, "_pin_codex_config_effort", unwritable)
        with pytest.raises(PermissionError):
            await server.start()
        assert (source_home / "config.toml").read_text() == original
        return

    try:
        await server.start()
        assert client.request.await_args_list == [
            call("model/list", {"includeHidden": True}),
            call(
                "config/batchWrite",
                {
                    "filePath": str(server.codex_home / "config.toml"),
                    "edits": [
                        {
                            "keyPath": "model_reasoning_effort",
                            "value": "xhigh",
                            "mergeStrategy": "replace",
                        }
                    ],
                },
            ),
        ]
        assert (source_home / "config.toml").read_text() == original
        assert not (private_home / "config.toml").is_symlink()
        # A failed RPC repair falls back to the local write, so the TUI's thread starts supported.
        assert (
            tomllib.loads((private_home / "config.toml").read_text())["model_reasoning_effort"]
            == "xhigh"
        )
        trust.assert_awaited_once_with(client=client)
        client.close.assert_awaited_once()
        if write_failure:
            assert "Could not persist supported Codex reasoning effort at startup" in caplog.text
        next_client = AsyncMock(spec=app_server.CodexAppServerClient)
        assert (
            await app_server.resolve_codex_effort_for_model(
                next_client, "max", "gpt-5.4", transport=str(server.socket_path)
            )
            == "xhigh"
        )
        next_client.request.assert_not_awaited()
    finally:
        await server.close()


class TestPinCodexConfigModel:
    """_pin_codex_config_model seeds the per-session config.toml model."""

    @pytest.mark.skipif(
        os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-1b49cbbe52055b"
    )
    def test_replaces_top_level_model_only(self, tmp_path: Path) -> None:
        """The top-level ``model`` line is replaced; lookalike keys survive.

        ``model_provider`` / ``model_reasoning_effort`` also start with
        "model", and keys inside tables must never be touched — both were
        plausible regressions for a line-match implementation.
        """
        from triune.harnesses.codex_native.app_server import _pin_codex_config_model

        config = tmp_path / "config.toml"
        config.write_text(
            'model = "gpt-5.5"\n'
            'model_provider = "Proxy"\n'
            'model_reasoning_effort = "xhigh"\n'
            "[profiles.default]\n"
            'model = "table-scoped-stays"\n',
            encoding="utf-8",
        )
        _pin_codex_config_model(tmp_path, "gpt-5.4-mini")
        text = config.read_text(encoding="utf-8")
        assert 'model = "gpt-5.4-mini"' in text.splitlines()[0]
        assert 'model_provider = "Proxy"' in text
        assert 'model_reasoning_effort = "xhigh"' in text
        assert 'model = "table-scoped-stays"' in text
        assert "gpt-5.5" not in text

    @pytest.mark.skipif(
        os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-df5caf93767956"
    )
    def test_inserts_model_when_absent(self, tmp_path: Path) -> None:
        """A config with no top-level ``model`` gains one as the first line."""
        from triune.harnesses.codex_native.app_server import _pin_codex_config_model

        config = tmp_path / "config.toml"
        config.write_text("[profiles.default]\nx = 1\n", encoding="utf-8")
        _pin_codex_config_model(tmp_path, "gpt-5.5")
        lines = config.read_text(encoding="utf-8").splitlines()
        assert lines[0] == 'model = "gpt-5.5"'
        assert "[profiles.default]" in lines

    @pytest.mark.skipif(
        os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-a023c8399260b4"
    )
    def test_materializes_symlink_without_touching_source(self, tmp_path: Path) -> None:
        """A symlinked config.toml is copied per-session; the shared source
        keeps its own model line (the live-caught clobber scenario)."""
        from triune.harnesses.codex_native.app_server import _pin_codex_config_model

        shared = tmp_path / "shared-config.toml"
        shared.write_text('model = "gpt-5.5"\n', encoding="utf-8")
        home = tmp_path / "codex-home"
        home.mkdir()
        (home / "config.toml").symlink_to(shared)
        _pin_codex_config_model(home, "gpt-5.4-mini")
        assert not (home / "config.toml").is_symlink()
        assert 'model = "gpt-5.4-mini"' in (home / "config.toml").read_text(encoding="utf-8")
        assert shared.read_text(encoding="utf-8") == 'model = "gpt-5.5"\n'

    @pytest.mark.skipif(
        os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-9d4565a941465c"
    )
    def test_read_back_by_forwarder_mirror_source(self, tmp_path: Path) -> None:
        """The forwarder's mirror source reads back exactly the pinned model.

        This is the regression the pin exists for: the mirror previously
        reported the shared file's stale model and overwrote the child's
        ``model_override``.
        """
        from triune.harnesses.codex_native.app_server import _pin_codex_config_model
        from triune.harnesses.codex_native.bridge import read_codex_config_model

        home = tmp_path / "codex-home"
        home.mkdir()
        (home / "config.toml").write_text('model = "gpt-5.5"\n', encoding="utf-8")
        bridge_dir = tmp_path
        # read_codex_config_model resolves codex-home under the bridge dir.
        _pin_codex_config_model(home, "gpt-5.4-mini")
        assert read_codex_config_model(bridge_dir) == "gpt-5.4-mini"


class TestPinCodexConfigEffort:
    """_pin_codex_config_effort seeds the per-session config.toml effort."""

    def test_pins_are_toml_strings_even_with_quoted_keys_and_multiline_text(
        self, tmp_path: Path
    ) -> None:
        from triune.harnesses.codex_native.app_server import (
            _pin_codex_config_effort,
            _pin_codex_config_model,
        )

        config = tmp_path / "config.toml"
        config.write_text(
            'instructions = """example\nmodel_reasoning_effort = "low"\n"""\n'
            '"model" = "prior"\n"model_reasoning_effort" = "medium"\n'
        )
        model = "org/Model+🚀@Preview"
        effort = 'new"\nextra = "injected'
        _pin_codex_config_model(tmp_path, model)
        _pin_codex_config_effort(tmp_path, effort, model)
        assert tomllib.loads(config.read_text()) == {
            "instructions": 'example\nmodel_reasoning_effort = "low"\n',
            "model": model,
            "model_reasoning_effort": effort,
        }

    @pytest.mark.skipif(
        os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-1c208b12c0eba0"
    )
    def test_replaces_top_level_effort_only(self, tmp_path: Path) -> None:
        """The copied effort line is replaced; model and table-scoped keys survive."""
        from triune.harnesses.codex_native.app_server import _pin_codex_config_effort

        config = tmp_path / "config.toml"
        config.write_text(
            'model = "gpt-5.5"\n'
            'model_reasoning_effort = "medium"\n'
            "[profiles.default]\n"
            'model_reasoning_effort = "table-scoped-stays"\n',
            encoding="utf-8",
        )
        _pin_codex_config_effort(tmp_path, "ultra", "gpt-5.5")
        lines = config.read_text(encoding="utf-8").splitlines()
        assert lines[:2] == ['model = "gpt-5.5"', 'model_reasoning_effort = "ultra"']
        assert 'model_reasoning_effort = "table-scoped-stays"' in lines
        assert "medium" not in "\n".join(lines)

    @pytest.mark.parametrize(
        ("existing", "expected"),
        [
            (
                '  model_reasoning_effort = "medium"  # user default',
                '  model_reasoning_effort = "ultra"  # user default',
            ),
            ("model_reasoning_effort = 'medium'", 'model_reasoning_effort = "ultra"'),
        ],
        ids=["indented-with-comment", "single-quoted"],
    )
    @pytest.mark.skipif(
        os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-b1acab04dae656"
    )
    def test_rewrites_the_existing_line_in_place(
        self, tmp_path: Path, existing: str, expected: str
    ) -> None:
        """An indented key keeps its indent and comment; an unparsable value is replaced whole.

        Missing the indented spelling would insert a second top-level key, which
        codex rejects as invalid TOML — the same regex the model pin uses to clamp
        this line already tolerates it.
        """
        from triune.harnesses.codex_native.app_server import _pin_codex_config_effort

        config = tmp_path / "config.toml"
        config.write_text(f"{existing}\n[profiles.default]\nx = 1\n", encoding="utf-8")
        _pin_codex_config_effort(tmp_path, "ultra", "gpt-5.6-sol")
        lines = config.read_text(encoding="utf-8").splitlines()
        assert lines[0] == expected
        assert sum("model_reasoning_effort" in line for line in lines) == 1
        assert (
            tomllib.loads(config.read_text(encoding="utf-8"))["model_reasoning_effort"] == "ultra"
        )

    @pytest.mark.skipif(
        os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-b75eb4ab7f93f7"
    )
    def test_inserts_effort_when_absent(self, tmp_path: Path) -> None:
        """A config with no top-level effort gains one before the first table."""
        from triune.harnesses.codex_native.app_server import _pin_codex_config_effort

        config = tmp_path / "config.toml"
        config.write_text("[profiles.default]\nx = 1\n", encoding="utf-8")
        _pin_codex_config_effort(tmp_path, "high", None)
        lines = config.read_text(encoding="utf-8").splitlines()
        assert lines[0] == 'model_reasoning_effort = "high"'
        assert "[profiles.default]" in lines

    @pytest.mark.skipif(
        os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-fb7ba71e889a7a"
    )
    def test_clamps_to_the_pinned_models_ladder(self, tmp_path: Path) -> None:
        """A level the pinned model rejects is coerced so the first turn cannot 400."""
        from triune.harnesses.codex_native.app_server import _pin_codex_config_effort

        _pin_codex_config_effort(tmp_path, "ultra", "glm-5-2")
        assert (tmp_path / "config.toml").read_text(encoding="utf-8") == (
            'model_reasoning_effort = "medium"\n'
        )


@pytest.mark.parametrize(
    ("labels", "harness_override", "expected"),
    [
        ({"triune.routing.auto_harness": "1"}, None, True),
        # The sentinel survives until first-message routing resolves a harness.
        ({}, "auto", True),
        ({}, "codex-native", False),
        ({}, None, False),
    ],
    ids=["label", "sentinel", "pinned", "neither"],
)
@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-fb196109acff35"
)
async def test_codex_native_launch_config_reads_the_auto_harness_flag(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    labels: dict[str, str],
    harness_override: str | None,
    expected: bool,
) -> None:
    """Only an auto-harness codex session gets the routed-spawn instructions."""
    import httpx

    from triune.runner.native.orchestration import _codex_native_launch_config
    from triune.runner.subagent_routing import AUTO_HARNESS_LABEL_KEY

    assert AUTO_HARNESS_LABEL_KEY == "triune.routing.auto_harness"
    monkeypatch.setenv("RUNNER_SERVER_URL", "http://127.0.0.1:9999")

    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(
            200,
            json={
                "workspace": str(tmp_path),
                "labels": labels,
                "harness_override": harness_override,
            },
        )

    async with httpx.AsyncClient(
        transport=httpx.MockTransport(handler), base_url="http://runner"
    ) as client:
        config = await _codex_native_launch_config(session_id="conv_abc", server_client=client)

    assert config.auto_harness is expected


@pytest.mark.parametrize(
    ("persisted", "expected"),
    [
        ("ultra", "ultra"),
        ("persistent", "persistent"),
        ("Mode+β@2", "Mode+β@2"),
        ("off", "off"),
        ("--flag", None),
        ("high\n/model evil", None),
        (None, None),
    ],
)
@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-0f09b79623aa66"
)
async def test_codex_native_launch_config_reads_reasoning_effort(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    persisted: str | None,
    expected: str | None,
) -> None:
    """Preserve native IDs and discard malformed legacy settings before launch."""
    import httpx

    from triune.runner.native.orchestration import _codex_native_launch_config

    monkeypatch.setenv("RUNNER_SERVER_URL", "http://127.0.0.1:9999")

    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(
            200,
            json={"workspace": str(tmp_path), "labels": {}, "reasoning_effort": persisted},
        )

    async with httpx.AsyncClient(
        transport=httpx.MockTransport(handler), base_url="http://runner"
    ) as client:
        config = await _codex_native_launch_config(session_id="conv_abc", server_client=client)

    assert config.reasoning_effort == expected
