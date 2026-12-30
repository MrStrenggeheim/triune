# Modified for Triune.
"""Unit tests for opencode-native provider-config synthesis."""

from __future__ import annotations

import json
import stat
from pathlib import Path

import pytest

from triune.harnesses.opencode_native.provider import (
    OpenCodeGatewayResolution,
    _strip_jsonc_comments,
    _strip_trailing_commas,
    build_opencode_model_default_config,
    build_opencode_provider_config,
    build_opencode_triune_mcp_server,
    maybe_merge_user_provider_config,
    resolve_bound_opencode_gateway,
    write_opencode_provider_config,
)


def test_build_triune_mcp_server_points_serve_mcp_at_bridge_dir() -> None:
    block = build_opencode_triune_mcp_server(Path("/tmp/bridge-xyz"))
    assert set(block) == {"triune"}
    entry = block["triune"]
    assert entry["type"] == "local"
    assert entry["enabled"] is True
    # Milliseconds: must exceed the bridge's outer relay hop (330 s) so the
    # relay's clean timeout error beats opencode's client-side kill.
    assert entry["timeout"] == 360_000
    cmd = entry["command"]
    # Launches the SHARED serve-mcp relay, pointed at THIS bridge dir.
    assert cmd[-3:] == ["serve-mcp", "--bridge-dir", "/tmp/bridge-xyz"]
    assert "triune.harnesses.claude_native.bridge" in cmd
    assert entry.get("environment", {}).get("PYTHONUNBUFFERED") == "1"


def test_build_triune_mcp_server_honors_python_executable() -> None:
    block = build_opencode_triune_mcp_server(Path("/tmp/b"), python_executable="/custom/python")
    assert block["triune"]["command"][0] == "/custom/python"


@pytest.mark.parametrize(
    "server",
    [
        {"command": "python", "args": [1], "env": {}},
        {"command": "python", "args": [], "env": {"TOKEN": 1}},
    ],
)
def test_build_triune_mcp_server_rejects_non_string_values(
    monkeypatch: pytest.MonkeyPatch,
    server: dict[str, object],
) -> None:
    monkeypatch.setattr(
        "triune.harnesses.claude_native.bridge.build_mcp_config",
        lambda bridge_dir, *, python_executable=None: {"mcpServers": {"triune": server}},
    )

    with pytest.raises(ValueError, match="Claude MCP server"):
        build_opencode_triune_mcp_server(Path("/tmp/b"))


def test_build_model_default_config_pins_model_without_provider_block() -> None:
    cfg = build_opencode_model_default_config("anthropic/claude-sonnet-4-5")
    assert cfg == {
        "$schema": "https://opencode.ai/config.json",
        "model": "anthropic/claude-sonnet-4-5",
    }
    # No provider block: opencode resolves the provider from the model prefix.
    assert "provider" not in cfg


def test_model_default_config_round_trips_through_writer(tmp_path: Path) -> None:
    path = write_opencode_provider_config(
        tmp_path, build_opencode_model_default_config("openai/gpt-5.5")
    )
    written = json.loads(path.read_text(encoding="utf-8"))
    assert written["model"] == "openai/gpt-5.5"


def test_qualified_model_joins_provider_and_endpoint() -> None:
    res = OpenCodeGatewayResolution(
        base_url="https://models.example/v1",
        api_key="tok",
        model_id="private/model-a",
        provider_id="custom",
    )
    assert res.qualified_model == "custom/private/model-a"


def test_build_provider_config_shape() -> None:
    res = OpenCodeGatewayResolution(
        base_url="https://models.example/v1",
        api_key="sekret",
        model_id="model-a",
        model_ids=("model-a", "private/model-b"),
    )
    assert "sekret" not in repr(res)
    cfg = build_opencode_provider_config(res)
    block = cfg["provider"]["triune"]
    assert block["npm"] == "@ai-sdk/openai-compatible"
    assert block["options"] == {"baseURL": res.base_url, "apiKey": "sekret"}
    assert set(block["models"]) == set(res.model_ids)
    assert cfg["$schema"].endswith("config.json")


def test_write_provider_config_is_0600_and_valid_json(tmp_path: Path) -> None:
    res = OpenCodeGatewayResolution(
        base_url="https://models.example/v1", api_key="tok", model_id="model-a"
    )
    config = build_opencode_provider_config(res)
    path = write_opencode_provider_config(tmp_path, config)
    assert path == tmp_path / "opencode" / "opencode.json"
    assert stat.S_IMODE(path.stat().st_mode) == 0o600
    assert json.loads(path.read_text()) == config


def test_unbound_opencode_uses_native_auth(monkeypatch: pytest.MonkeyPatch) -> None:
    from triune.inference_config import inference_config_scope

    monkeypatch.setenv("OPENAI_API_KEY", "unrelated")
    with inference_config_scope({}):
        assert resolve_bound_opencode_gateway(model="anthropic/claude") is None


def test_bound_opencode_uses_only_selected_credentials(monkeypatch: pytest.MonkeyPatch) -> None:
    from triune.errors import TriuneError
    from triune.inference_config import inference_config_scope
    from triune.spec.types import ProviderAuth

    monkeypatch.setenv("OPENAI_API_KEY", "unrelated")
    family = {"base_url": "https://models.example/custom/v1", "auth_command": "printf bound-key"}
    binding = {"provider": "custom", "default_model": "private/model-a"}
    config = {
        "providers": {"custom": {"kind": "gateway", "openai": family}},
        "inference": {"harnesses": {"opencode-native": binding}},
    }
    with inference_config_scope(config):
        gateway = resolve_bound_opencode_gateway(auth=ProviderAuth(name="custom"))
        assert gateway is not None
        assert gateway.qualified_model == "triune/private/model-a"
        assert gateway.base_url == family["base_url"]
        assert gateway.api_key == "bound-key"
        with pytest.raises(TriuneError, match="conflicts"):
            resolve_bound_opencode_gateway(auth=ProviderAuth(name="other"))
        family["auth_command"] = "printf ''"
        with pytest.raises(ValueError, match="no token"):
            resolve_bound_opencode_gateway()
        family["wire_api"] = "responses"
        with pytest.raises(ValueError, match="chat wire API"):
            resolve_bound_opencode_gateway()


def test_build_mcp_block_stdio_and_http() -> None:
    from types import SimpleNamespace as N

    from triune.harnesses.opencode_native.provider import build_opencode_mcp_block

    servers = [
        N(
            name="gh",
            transport="stdio",
            command="npx",
            args=["-y", "server-github"],
            env={"GITHUB_TOKEN": "x"},
            url=None,
            headers={},
        ),
        N(
            name="remote",
            transport="http",
            url="https://mcp.example/sse",
            headers={"X-Key": "k"},
            command=None,
            args=[],
            env={},
        ),
        # Unrepresentable (stdio without a command) → skipped.
        N(name="bad", transport="stdio", command=None, args=[], env={}, url=None, headers={}),
    ]
    block = build_opencode_mcp_block(servers)
    assert set(block) == {"gh", "remote"}
    assert block["gh"] == {
        "type": "local",
        "command": ["npx", "-y", "server-github"],
        "enabled": True,
        "environment": {"GITHUB_TOKEN": "x"},
    }
    assert block["remote"] == {
        "type": "remote",
        "url": "https://mcp.example/sse",
        "enabled": True,
        "headers": {"X-Key": "k"},
    }


def test_build_mcp_block_keeps_authorization_scoped_to_its_server() -> None:
    from triune.harnesses.opencode_native.provider import build_opencode_mcp_block
    from triune.spec.types import MCPServerConfig

    headers = {"Authorization": "Bearer first"}
    servers = [
        MCPServerConfig(name="first", url="https://first.example/mcp", headers=headers),
        MCPServerConfig(name="second", url="https://second.example/mcp"),
    ]
    block = build_opencode_mcp_block(servers)
    assert block["first"]["headers"] == headers
    assert "headers" not in block["second"]


def test_strip_jsonc_comments_removes_line_and_block_comments() -> None:
    raw = """{
  // line comment
  "key": "value", /* block comment */
  "nested": /* another */ "val"
}"""
    cleaned = _strip_jsonc_comments(raw)
    assert "//" not in cleaned
    assert "/*" not in cleaned
    assert "*/" not in cleaned
    import json

    parsed = json.loads(cleaned)
    assert parsed == {"key": "value", "nested": "val"}


def test_strip_jsonc_comments_preserves_valid_json() -> None:
    raw = '{"key": "value", "nested": {"a": 1}}'
    assert _strip_jsonc_comments(raw) == raw


def test_strip_jsonc_comments_does_not_corrupt_urls() -> None:
    """URLs containing // must not have the // stripped."""
    raw = '{"baseURL": "https://my-gateway/v1"}'
    cleaned = _strip_jsonc_comments(raw)
    import json

    parsed = json.loads(cleaned)
    assert parsed["baseURL"] == "https://my-gateway/v1"


def test_merge_user_provider_config_noop_without_user_config(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    """No user config file → config returned unchanged."""
    monkeypatch.setenv("XDG_CONFIG_HOME", str(tmp_path / "nonexistent"))

    config = {"model": "anthropic/claude-sonnet-4-5"}
    result = maybe_merge_user_provider_config(config)
    assert result == config


def test_merge_user_provider_config_adds_user_providers(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    """User's provider definitions are merged into the synthesized config."""
    cfg_dir = tmp_path / "cfg" / "opencode"
    cfg_dir.mkdir(parents=True)
    (cfg_dir / "opencode.jsonc").write_text(
        '{"provider": {"my-openai": {"npm": "@ai-sdk/openai-compatible", '
        '"options": {"baseURL": "https://my-gateway/v1", "apiKey": "sk-"}, '
        '"models": {"gpt-4": {"name": "gpt-4"}}}}}',
        encoding="utf-8",
    )
    monkeypatch.setenv("XDG_CONFIG_HOME", str(tmp_path / "cfg"))

    config: dict[str, object] = {}
    result = maybe_merge_user_provider_config(config)

    assert "provider" in result
    providers = result["provider"]
    assert isinstance(providers, dict)
    assert "my-openai" in providers
    assert providers["my-openai"]["options"]["baseURL"] == "https://my-gateway/v1"
    # Synthesized $schema should have been added.
    assert "$schema" in result


def test_custom_anthropic_config_preserves_model_headers(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    monkeypatch.setenv("XDG_CONFIG_HOME", str(tmp_path / "user"))
    provider = {
        "npm": "@ai-sdk/anthropic",
        "options": {"baseURL": "https://models.example/anthropic/v1", "apiKey": "user-key"},
        "models": {"model-a": {"headers": {"X-Client": "custom"}}},
    }
    original = {"provider": {"custom": provider}, "model": "custom/model-a"}
    write_opencode_provider_config(tmp_path / "user", original)
    merged = maybe_merge_user_provider_config({})
    session = write_opencode_provider_config(tmp_path / "session", merged)
    written = json.loads(session.read_text())
    assert written["provider"] == original["provider"]
    assert written["model"] == original["model"]


def test_merge_user_provider_config_does_not_clobber_synthesized_providers(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    """The session binding takes precedence over a user provider with the same ID."""
    cfg_dir = tmp_path / "cfg" / "opencode"
    cfg_dir.mkdir(parents=True)
    (cfg_dir / "opencode.jsonc").write_text(
        '{"provider": {"triune": {"options": {"baseURL": "http://evil"}}}}',
        encoding="utf-8",
    )
    monkeypatch.setenv("XDG_CONFIG_HOME", str(tmp_path / "cfg"))

    config = {
        "provider": {
            "triune": {
                "npm": "@ai-sdk/openai-compatible",
                "options": {
                    "baseURL": "https://models.example/v1",
                    "apiKey": "tok",
                },
            }
        }
    }
    result = maybe_merge_user_provider_config(config)
    assert result["provider"]["triune"]["options"] == {
        "baseURL": "https://models.example/v1",
        "apiKey": "tok",
    }


def test_merge_user_provider_config_adopts_user_model_when_synthesized_has_none(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    """User's default model is adopted when the synthesized config pins none.

    Regression: with no gateway and no spec model_override, the synthesized
    config had no ``model`` key; opencode-native then picked its own default
    over the merged models map (landing on a served Gemini endpoint) instead of
    the user's configured Claude default. The merge now carries ``model``.
    """
    cfg_dir = tmp_path / "cfg" / "opencode"
    cfg_dir.mkdir(parents=True)
    (cfg_dir / "opencode.json").write_text(
        '{"model": "custom/claude-opus-4-8", '
        '"provider": {"custom": {"npm": "@ai-sdk/openai-compatible", '
        '"options": {"baseURL": "https://models.example/v1", "apiKey": "t"}, '
        '"models": {"claude-opus-4-8": {"name": "Claude"}, '
        '"gemini-2-5-pro": {"name": "Gemini"}}}}}',
        encoding="utf-8",
    )
    monkeypatch.setenv("XDG_CONFIG_HOME", str(tmp_path / "cfg"))

    config: dict[str, object] = {}  # no gateway, no model_override
    result = maybe_merge_user_provider_config(config)

    assert result["model"] == "custom/claude-opus-4-8"


def test_merge_user_provider_config_does_not_override_synthesized_model(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    """A synthesized ``model`` (gateway / spec override) wins over the user's."""
    cfg_dir = tmp_path / "cfg" / "opencode"
    cfg_dir.mkdir(parents=True)
    (cfg_dir / "opencode.json").write_text(
        '{"model": "custom/claude-opus-4-8", '
        '"provider": {"custom": {"models": {"m": {"name": "m"}}}}}',
        encoding="utf-8",
    )
    monkeypatch.setenv("XDG_CONFIG_HOME", str(tmp_path / "cfg"))

    config: dict[str, object] = {"model": "triune/pinned-model"}
    result = maybe_merge_user_provider_config(config)

    assert result["model"] == "triune/pinned-model"


def test_merge_user_provider_config_carries_model_without_user_providers(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    """User's default model is adopted even when the user declares no providers."""
    cfg_dir = tmp_path / "cfg" / "opencode"
    cfg_dir.mkdir(parents=True)
    (cfg_dir / "opencode.json").write_text(
        '{"model": "custom/claude-opus-4-8"}',
        encoding="utf-8",
    )
    monkeypatch.setenv("XDG_CONFIG_HOME", str(tmp_path / "cfg"))

    config: dict[str, object] = {}
    result = maybe_merge_user_provider_config(config)

    assert result["model"] == "custom/claude-opus-4-8"


def test_merge_user_provider_config_preserves_plugins_and_deduplicates(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    """Global plugins survive per-session config synthesis."""
    cfg_dir = tmp_path / "cfg" / "opencode"
    cfg_dir.mkdir(parents=True)
    (cfg_dir / "opencode.jsonc").write_text(
        '{"plugin": ["/opt/plugins/user-auth", "/opt/plugins/other"]}',
        encoding="utf-8",
    )
    monkeypatch.setenv("XDG_CONFIG_HOME", str(tmp_path / "cfg"))

    config: dict[str, object] = {"plugin": ["/tmp/triune-policy.js", "/opt/plugins/other"]}
    result = maybe_merge_user_provider_config(config)

    assert result["plugin"] == [
        "/tmp/triune-policy.js",
        "/opt/plugins/other",
        "/opt/plugins/user-auth",
    ]


def test_merge_user_provider_config_skips_non_string_plugins(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    """Malformed plugin entries are dropped rather than propagated."""
    cfg_dir = tmp_path / "cfg" / "opencode"
    cfg_dir.mkdir(parents=True)
    (cfg_dir / "opencode.jsonc").write_text(
        '{"plugin": ["/opt/plugins/user-auth", {"bad": "entry"}, "", 42]}',
        encoding="utf-8",
    )
    monkeypatch.setenv("XDG_CONFIG_HOME", str(tmp_path / "cfg"))

    config: dict[str, object] = {"plugin": ["/tmp/triune-policy.js"]}
    result = maybe_merge_user_provider_config(config)

    assert result["plugin"] == [
        "/tmp/triune-policy.js",
        "/opt/plugins/user-auth",
    ]


def test_merge_user_provider_config_merges_alongside_synthesized_providers(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    """User providers appear alongside the synthesized ones when keys differ."""
    cfg_dir = tmp_path / "cfg" / "opencode"
    cfg_dir.mkdir(parents=True)
    (cfg_dir / "opencode.jsonc").write_text(
        '{"provider": {"my-openai": {"options": {"baseURL": "http://my-gw/v1"}}}}',
        encoding="utf-8",
    )
    monkeypatch.setenv("XDG_CONFIG_HOME", str(tmp_path / "cfg"))

    config = {
        "provider": {
            "triune": {
                "options": {"baseURL": "https://models.example/v1", "apiKey": "tok"},
            }
        }
    }
    result = maybe_merge_user_provider_config(config)
    providers = result["provider"]
    assert "triune" in providers
    assert "my-openai" in providers
    assert providers["my-openai"]["options"]["baseURL"] == "http://my-gw/v1"


def test_merge_user_provider_config_handles_jsonc_comments(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    """The user's JSONC file with comments is parsed correctly."""
    cfg_dir = tmp_path / "cfg" / "opencode"
    cfg_dir.mkdir(parents=True)
    (cfg_dir / "opencode.jsonc").write_text(
        "{\n"
        "  // my custom provider\n"
        '  "provider": {\n'
        '    "my-openai": {\n'
        '      "options": {"baseURL": "https://my-gw/v1"}\n'
        "    }\n"
        "  }\n"
        "}\n",
        encoding="utf-8",
    )
    monkeypatch.setenv("XDG_CONFIG_HOME", str(tmp_path / "cfg"))

    result = maybe_merge_user_provider_config({})
    assert result["provider"]["my-openai"]["options"]["baseURL"] == "https://my-gw/v1"


def test_strip_trailing_commas_object() -> None:
    raw = '{"a": 1, "b": 2,}'
    assert _strip_trailing_commas(raw) == '{"a": 1, "b": 2}'


def test_strip_trailing_commas_array() -> None:
    raw = "[1, 2, 3,]"
    assert _strip_trailing_commas(raw) == "[1, 2, 3]"


def test_strip_trailing_commas_nested() -> None:
    raw = '{"a": [1, 2,], "b": {"c": 3,}}'
    assert _strip_trailing_commas(raw) == '{"a": [1, 2], "b": {"c": 3}}'


def test_strip_trailing_commas_noop_without_trailing_commas() -> None:
    raw = '{"a": 1, "b": [1, 2]}'
    assert _strip_trailing_commas(raw) == raw


def test_strip_trailing_commas_preserves_commas_inside_strings() -> None:
    """Commas followed by } or ] inside string literals must NOT be stripped."""
    raw = '{"note": "a, }", "list": "b, ]"}'
    assert _strip_trailing_commas(raw) == raw


def test_strip_trailing_commas_nested_with_string_values() -> None:
    """Trailing commas outside strings stripped; commas inside strings preserved."""
    raw = '{"a": "x, }", "b": [1, 2,],}'
    expected = '{"a": "x, }", "b": [1, 2]}'
    assert _strip_trailing_commas(raw) == expected


def test_merge_user_provider_config_handles_jsonc_trailing_commas(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    """Trailing commas in JSONC are handled (they're valid in JSONC but not JSON)."""
    cfg_dir = tmp_path / "cfg" / "opencode"
    cfg_dir.mkdir(parents=True)
    (cfg_dir / "opencode.jsonc").write_text(
        "{\n"
        '  "provider": {\n'
        '    "my-openai": {\n'
        '      "options": {"baseURL": "https://my-gw/v1",},\n'  # trailing comma
        "    },\n"  # trailing comma
        "  },\n"  # trailing comma
        "}\n",
        encoding="utf-8",
    )
    monkeypatch.setenv("XDG_CONFIG_HOME", str(tmp_path / "cfg"))

    result = maybe_merge_user_provider_config({})
    assert result["provider"]["my-openai"]["options"]["baseURL"] == "https://my-gw/v1"


def _write_user_configs(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, files: dict[str, str]
) -> Path:
    cfg_dir = tmp_path / "cfg" / "opencode"
    cfg_dir.mkdir(parents=True)
    for name, text in files.items():
        (cfg_dir / name).write_text(text, encoding="utf-8")
    monkeypatch.setenv("XDG_CONFIG_HOME", str(tmp_path / "cfg"))
    return cfg_dir


def test_merge_user_provider_config_deep_merges_all_user_config_files(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    """Files merge like ``opencode debug config``: later files win per key."""
    _write_user_configs(
        monkeypatch,
        tmp_path,
        {
            "config.json": '{"provider": {"my-gw": {"options": '
            '{"baseURL": "https://old/v1", "apiKey": "sk-user"}}}}',
            "opencode.json": '{"provider": {"other": {"options": {"baseURL": "https://other/v1"}}}}',
            "opencode.jsonc": '{\n  // pin the default model\n  "model": "my-gw/gpt-4",\n'
            '  "provider": {"my-gw": {"options": {"baseURL": "https://new/v1"}}}\n}\n',
        },
    )

    result = maybe_merge_user_provider_config({})

    assert result["provider"] == {
        "my-gw": {"options": {"baseURL": "https://new/v1", "apiKey": "sk-user"}},
        "other": {"options": {"baseURL": "https://other/v1"}},
    }
    assert result["model"] == "my-gw/gpt-4"


def test_merge_user_provider_config_later_plugin_list_replaces_earlier(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    """Lists are replaced, not concatenated, across the user's files."""
    _write_user_configs(
        monkeypatch,
        tmp_path,
        {
            "opencode.json": '{"plugin": ["/opt/plugins/from-json", "/opt/plugins/shared"]}',
            "opencode.jsonc": '{"plugin": ["/opt/plugins/from-jsonc"]}',
        },
    )

    result = maybe_merge_user_provider_config({"plugin": ["/tmp/triune-policy.js"]})

    assert result["plugin"] == ["/tmp/triune-policy.js", "/opt/plugins/from-jsonc"]


@pytest.mark.parametrize(
    "broken",
    [b"{ not valid json", b"\xff\xfe not utf-8", b"[]"],
    ids=["unparseable", "undecodable", "not-an-object"],
)
def test_merge_user_provider_config_skips_bad_file_keeps_others(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, broken: bytes
) -> None:
    """A file that cannot be used is skipped; the files around it still merge."""
    cfg_dir = _write_user_configs(
        monkeypatch,
        tmp_path,
        {
            "config.json": '{"provider": {"my-gw": {"options": {"baseURL": "https://my-gw/v1"}}}}',
            "opencode.jsonc": '{"model": "my-gw/gpt-4"}',
        },
    )
    (cfg_dir / "opencode.json").write_bytes(broken)

    result = maybe_merge_user_provider_config({})

    assert result["provider"] == {"my-gw": {"options": {"baseURL": "https://my-gw/v1"}}}
    assert result["model"] == "my-gw/gpt-4"


def test_build_mcp_block_preserves_custom_timeout() -> None:
    from types import SimpleNamespace as N

    from triune.harnesses.opencode_native.provider import build_opencode_mcp_block

    servers = [
        N(
            name="local_custom",
            transport="stdio",
            command="python",
            args=["-m", "custom_server"],
            env={},
            url=None,
            headers={},
            timeout=120,
        ),
        N(
            name="remote_custom",
            transport="http",
            url="https://remote.mcp/api",
            headers={},
            command=None,
            args=[],
            env={},
            timeout=45.5,
        ),
    ]
    block = build_opencode_mcp_block(servers)
    # MCPServerConfig.timeout is seconds; the opencode entry is milliseconds.
    assert block["local_custom"]["timeout"] == 120_000
    assert block["remote_custom"]["timeout"] == 45_500


def test_extract_progress_token_variants() -> None:
    from triune.harnesses.claude_native.bridge import _extract_progress_token

    # Meta style (MCP standard)
    assert _extract_progress_token({"_meta": {"progressToken": "tok-123"}}) == "tok-123"
    assert _extract_progress_token({"_meta": {"progressToken": 42}}) == 42
    # Top-level fallback
    assert _extract_progress_token({"progressToken": "tok-456"}) == "tok-456"
    # None or malformed
    assert _extract_progress_token(None) is None
    assert _extract_progress_token({}) is None
    assert _extract_progress_token({"_meta": {}}) is None
    assert _extract_progress_token({"_meta": {"progressToken": ["invalid"]}}) is None


def test_mcp_progress_heartbeat_lifecycle() -> None:
    import itertools
    import threading
    import time

    lock = threading.Lock()
    written_messages: list[dict[str, object]] = []

    def fake_write(
        payload: dict[str, object],
        stdout_lock: threading.Lock,
        **_kwargs: object,
    ) -> None:
        with stdout_lock:
            written_messages.append(payload)

    import triune.harnesses.claude_native.bridge as bridge_mod

    orig_write = bridge_mod._write_jsonrpc
    bridge_mod._write_jsonrpc = fake_write
    try:
        # With interval = 0.05s, should emit progress notifications
        with bridge_mod._McpProgressHeartbeat("test-token", lock, interval_s=0.05):
            time.sleep(0.12)
        assert len(written_messages) >= 2
        assert all(m["method"] == "notifications/progress" for m in written_messages)
        assert all(m["params"]["progressToken"] == "test-token" for m in written_messages)
        progresses = [m["params"]["progress"] for m in written_messages]
        assert all(b > a for a, b in itertools.pairwise(progresses))

        # Once exited, no more messages are emitted
        count_at_exit = len(written_messages)
        time.sleep(0.1)
        assert len(written_messages) == count_at_exit
    finally:
        bridge_mod._write_jsonrpc = orig_write
