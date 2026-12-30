# Modified for Triune.

"""Synthesize OpenCode provider config for the native-server harness.

OpenCode reads provider credentials from the per-session XDG config.
Explicit bindings use a custom OpenAI-compatible provider and a qualified
model ID. Otherwise OpenCode uses its own providers and login.

The private config file is refreshed at spawn and resume. Credentials from
auth commands are resolved at that time, not during a running turn.
"""

from __future__ import annotations

import json
import logging
import os
import tempfile
from collections.abc import Mapping, Sequence
from dataclasses import dataclass, field
from pathlib import Path
from typing import TYPE_CHECKING

from triune.llms.routing import validate_model_route
from triune.models import model_catalog

if TYPE_CHECKING:
    from triune.spec.types import MCPServerConfig

_logger = logging.getLogger(__name__)


@dataclass(frozen=True)
class OpenCodeGatewayResolution:
    """An explicitly selected provider, credential and model list."""

    base_url: str
    api_key: str = field(repr=False)
    model_id: str
    model_ids: tuple[str, ...] = ()
    provider_id: str = "triune"
    provider_name: str = "Triune"

    @property
    def qualified_model(self) -> str:
        """:returns: The per-prompt ``provider/model`` id opencode expects."""
        return f"{self.provider_id}/{self.model_id}"


def resolve_bound_opencode_gateway(
    *, model: str | None = None, auth: object = None
) -> OpenCodeGatewayResolution | None:
    """Resolve the selected binding, leaving unbound sessions to OpenCode."""
    from triune.inference_config import (
        binding_for_harness,
        load_runtime_inference_config,
        resolve_bound_model,
        resolve_bound_provider,
    )
    from triune.onboarding.provider_config import OPENAI_FAMILY

    config = load_runtime_inference_config()
    entry = resolve_bound_provider(config, "opencode-native", auth)
    if entry is None:
        return None
    family = entry.family(OPENAI_FAMILY)
    selected = resolve_bound_model(config, "opencode-native", model)
    if family is None or not selected:
        raise ValueError("OpenCode requires an OpenAI-compatible provider and a default model.")
    if family.wire_api == "responses":
        raise ValueError("OpenCode's configured gateway must support the chat wire API.")
    validate_model_route(selected)
    binding = binding_for_harness(config, "opencode-native")
    model_ids = (binding.model_allowlist or ()) if binding is not None else ()
    for model_id in model_ids:
        validate_model_route(model_id)
    token = model_catalog._resolve_bearer_token(
        model_catalog.ResolvedModelProvider(
            kind=entry.kind, api_key=family.api_key, auth_command=family.auth_command
        )
    )
    return OpenCodeGatewayResolution(
        base_url=family.base_url,
        api_key=token,
        model_id=selected,
        model_ids=model_ids,
        provider_name=entry.name,
    )


def build_opencode_model_default_config(model: str) -> dict[str, object]:
    """
    Build a minimal ``opencode.json`` that only pins the default model.

    Used when the user's own provider auth (``opencode auth login`` /
    provider env keys) already supplies credentials, but a default model has
    been chosen — via ``triune opencode --model`` or the ``triune setup`` OpenCode
    default — so the per-session TUI (and the first turn) launch on that model
    instead of OpenCode's built-in default (``opencode/big-pickle``). No
    provider block: OpenCode resolves the provider from the model id's prefix
    against its own ``auth.json``.

    :param model: A ``provider/model`` id, e.g. ``"anthropic/claude-sonnet-4-5"``.
    :returns: A config dict ready to serialize to ``opencode.json``.
    """
    validate_model_route(model)
    return {"$schema": "https://opencode.ai/config.json", "model": model}


def build_opencode_provider_config(resolution: OpenCodeGatewayResolution) -> dict[str, object]:
    """
    Build the ``opencode.json`` declaring a custom OpenAI-compatible provider.

    :param resolution: The resolved gateway (base URL + key + model).
    :returns: A config dict ready to serialize to ``opencode.json``.
    """
    return {
        "$schema": "https://opencode.ai/config.json",
        "provider": {
            resolution.provider_id: {
                "npm": "@ai-sdk/openai-compatible",
                "name": resolution.provider_name,
                "options": {
                    "baseURL": resolution.base_url,
                    "apiKey": resolution.api_key,
                },
                "models": {
                    mid: {"name": mid} for mid in (resolution.model_ids or (resolution.model_id,))
                },
            }
        },
    }


def write_opencode_provider_config(xdg_config_home: Path, config: Mapping[str, object]) -> Path:
    """
    Atomically write ``<xdg_config_home>/opencode/opencode.json`` (``0600``).

    :param xdg_config_home: The per-session ``XDG_CONFIG_HOME`` the server uses.
    :param config: The provider config dict (see
        :func:`build_opencode_provider_config`).
    :returns: The path written.
    """
    cfg_dir = xdg_config_home / "opencode"
    cfg_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
    path = cfg_dir / "opencode.json"
    payload = json.dumps(config, indent=2, sort_keys=True) + "\n"
    fd, tmp_name = tempfile.mkstemp(prefix="opencode.json.", dir=str(cfg_dir))
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            handle.write(payload)
        os.chmod(tmp_name, 0o600)
        os.replace(tmp_name, path)
    finally:
        if os.path.exists(tmp_name):
            os.unlink(tmp_name)
    return path


def build_opencode_mcp_block(
    servers: Sequence[MCPServerConfig],
) -> dict[str, dict[str, object]]:
    """
    Translate Triune MCP server declarations into opencode.json's ``mcp`` block.

    Mirrors how codex/claude expose the agent's MCP servers, but via opencode's
    own config (no relay): ``stdio`` → ``{type:"local", command:[cmd, *args],
    environment, enabled}``; ``http`` → ``{type:"remote", url, headers,
    enabled}``. Remote servers receive only their declared headers.
    Entries without a command or URL are skipped.

    :param servers: The agent spec's ``mcp_servers``.
    :returns: An opencode ``mcp`` block keyed by server name (empty when none
        are representable).
    """
    block: dict[str, dict[str, object]] = {}
    for server in servers:
        name = getattr(server, "name", None)
        if not name:
            continue
        if getattr(server, "transport", "http") == "stdio":
            command = getattr(server, "command", None)
            if not command:
                continue
            entry: dict[str, object] = {
                "type": "local",
                "command": [command, *getattr(server, "args", [])],
                "enabled": True,
            }
            env = dict(getattr(server, "env", {}) or {})
            if env:
                entry["environment"] = env
        else:
            url = getattr(server, "url", None)
            if not url:
                continue
            headers = dict(getattr(server, "headers", {}) or {})
            entry = {"type": "remote", "url": url, "enabled": True}
            if headers:
                entry["headers"] = headers
        timeout = getattr(server, "timeout", None)
        if isinstance(timeout, (int, float)) and not isinstance(timeout, bool) and timeout > 0:
            # MCPServerConfig.timeout is seconds; opencode's mcp entry wants ms.
            entry["timeout"] = int(timeout * 1000)
        block[str(name)] = entry
    return block


def build_opencode_triune_mcp_server(
    bridge_dir: Path, *, python_executable: str | None = None
) -> dict[str, dict[str, object]]:
    """
    Build the opencode ``mcp`` entry that connects opencode to Triune's MCP.

    This is what makes opencode's model call the Triune builtin tools
    (``sys_session_*``, ``sys_agent_*``, ``load_skill``, ``web_fetch``,
    ``list_comments``/``update_comment``, policy tools, …). opencode launches the
    SHARED ``triune.harnesses.claude_native.bridge serve-mcp`` as a ``{type:"local"}``
    stdio MCP server (the same relay codex/cursor/qwen use); ``serve-mcp`` reads
    the relay URL+token from ``tool_relay.json`` in *bridge_dir* (written by the
    runner's comment relay) and proxies each tool call back through the Triune
    server, where policy is enforced. The command is sourced from
    :func:`claude_native_bridge.build_mcp_config` so the invocation stays in one
    place.

    :param bridge_dir: OpenCode-native bridge directory (must hold ``bridge.json``
        + ``tool_relay.json``).
    :param python_executable: Python to run ``serve-mcp`` with; ``None`` uses the
        runner interpreter (has ``triune`` importable).
    :returns: A one-entry ``mcp`` block ``{"triune": {type:"local", …}}``.
    """
    from triune.harnesses.claude_native.bridge import (
        _TOOL_RELAY_POST_TIMEOUT_S,
        build_mcp_config,
    )

    claude_cfg = build_mcp_config(bridge_dir, python_executable=python_executable)
    # build_mcp_config returns {"mcpServers": {"<name>": {command, args, env}}};
    # opencode wants a flat command list + ``environment``.
    servers = claude_cfg.get("mcpServers")
    if not isinstance(servers, dict) or not servers:
        raise ValueError("Claude MCP config is missing mcpServers")
    name, server = next(iter(servers.items()))
    if not isinstance(server, dict):
        raise ValueError("Claude MCP server config is malformed")
    command = server.get("command")
    args = server.get("args", [])
    if (
        not isinstance(command, str)
        or not isinstance(args, list)
        or not all(isinstance(arg, str) for arg in args)
    ):
        raise ValueError("Claude MCP server command is malformed")
    entry: dict[str, object] = {
        "type": "local",
        "command": [command, *args],
        "enabled": True,
        # opencode's mcp timeout is in MILLISECONDS and flows straight into the
        # MCP SDK's per-request deadline (default 60 s). Give the client more
        # headroom than the bridge's outer relay hop so the relay's own clean
        # timeout error always arrives before opencode kills the call. This is
        # server-wide, so a hung local (non-relay) tool also gets this window
        # before the client kills it — an accepted trade-off; local tools get
        # no heartbeat, so they stay killable at this deadline.
        "timeout": int((_TOOL_RELAY_POST_TIMEOUT_S + 30.0) * 1000),
    }
    env_value = server.get("env")
    if env_value is None:
        env: dict[str, str] = {}
    elif isinstance(env_value, dict) and all(
        isinstance(key, str) and isinstance(value, str) for key, value in env_value.items()
    ):
        env = dict(env_value)
    else:
        raise ValueError("Claude MCP server environment is malformed")
    if env:
        entry["environment"] = env
    return {str(name): entry}


def _strip_jsonc_comments(text: str) -> str:
    """
    Strip ``//`` line comments and ``/* */`` block comments from JSONC text.

    Uses a character-level state machine to track string boundaries, so
    ``//`` inside string literals (e.g. URLs like ``"https://example.com"``)
    are never mistaken for comments.
    """
    result: list[str] = []
    i = 0
    length = len(text)
    in_string = False
    string_char: str | None = None

    while i < length:
        ch = text[i]

        if in_string:
            if ch == "\\":
                result.append(ch)
                i += 1
                if i < length:
                    result.append(text[i])
                    i += 1
            elif ch == string_char:
                in_string = False
                result.append(ch)
                i += 1
            else:
                result.append(ch)
                i += 1
        elif ch in ('"', "'"):
            in_string = True
            string_char = ch
            result.append(ch)
            i += 1
        elif ch == "/" and i + 1 < length:
            next_ch = text[i + 1]
            if next_ch == "/":
                i += 2
                while i < length and text[i] != "\n":
                    i += 1
            elif next_ch == "*":
                i += 2
                while i + 1 < length:
                    if text[i] == "*" and text[i + 1] == "/":
                        i += 2
                        break
                    i += 1
            else:
                result.append(ch)
                i += 1
        else:
            result.append(ch)
            i += 1

    return "".join(result)


def _strip_trailing_commas(text: str) -> str:
    """Remove trailing commas before ``}`` or ``]`` (valid in JSONC, invalid in JSON).

    Operates on text that has already had its JSONC comments stripped, so the
    only commas present are real JSON commas.  Uses a character-level state
    machine that tracks string boundaries so that ``, }`` or ``, ]`` inside
    quoted values are never mistaken for trailing commas — preventing silent
    corruption of provider options like ``"note": "a, }"``.
    """
    result: list[str] = []
    i = 0
    length = len(text)
    in_string = False
    string_char: str | None = None

    while i < length:
        ch = text[i]

        if in_string:
            if ch == "\\":
                result.append(ch)
                i += 1
                if i < length:
                    result.append(text[i])
                    i += 1
            elif ch == string_char:
                in_string = False
                result.append(ch)
                i += 1
            else:
                result.append(ch)
                i += 1
        elif ch in ('"', "'"):
            in_string = True
            string_char = ch
            result.append(ch)
            i += 1
        elif ch == ",":
            j = i + 1
            while j < length and text[j] in (" ", "\t", "\n", "\r"):
                j += 1
            if j < length and text[j] in ("}", "]"):
                i = j
            else:
                result.append(ch)
                i += 1
        else:
            result.append(ch)
            i += 1

    return "".join(result)


_SKIPPED_CONFIG_CONSEQUENCE = (
    "any provider defined only here is dropped, so a model pin in another config "
    "file that points at it may no longer resolve"
)


def _load_user_config_file(path: Path) -> dict[str, object] | None:
    """Parse one user OpenCode config file (JSON, with a JSONC fallback).

    A file that cannot be read or parsed is skipped with a warning so the
    other config files still contribute.
    """
    try:
        raw = path.read_text(encoding="utf-8")
        try:
            parsed = json.loads(raw)
        except json.JSONDecodeError:
            cleaned = _strip_jsonc_comments(raw)
            cleaned = _strip_trailing_commas(cleaned)
            parsed = json.loads(cleaned)
    except (OSError, UnicodeDecodeError, json.JSONDecodeError) as err:
        _logger.warning(
            "Skipping user OpenCode config at %s: %s; %s",
            path,
            err,
            _SKIPPED_CONFIG_CONSEQUENCE,
        )
        return None
    if not isinstance(parsed, dict):
        _logger.warning(
            "Skipping user OpenCode config at %s: top level is not an object; %s",
            path,
            _SKIPPED_CONFIG_CONSEQUENCE,
        )
        return None
    return parsed


def _deep_merge_configs(
    base: dict[str, object], override: Mapping[str, object]
) -> dict[str, object]:
    """Merge *override* into *base* the way OpenCode merges its global config:
    nested dicts merge recursively; any other value, lists included, is
    replaced by *override*."""
    merged = dict(base)
    for key, value in override.items():
        existing = merged.get(key)
        if isinstance(existing, dict) and isinstance(value, Mapping):
            merged[key] = _deep_merge_configs(existing, value)
        else:
            merged[key] = value
    return merged


def maybe_merge_user_provider_config(config: dict[str, object]) -> dict[str, object]:
    """
    Merge the user's global OpenCode provider definitions into *config*.

    OpenCode deep-merges ``XDG_CONFIG_HOME/opencode/config.json``,
    ``opencode.json`` and ``opencode.jsonc`` (later files win), and users keep
    custom provider definitions there (e.g. OpenAI-compatible endpoints with
    custom base URLs). The per-session ``XDG_CONFIG_HOME`` override hides that
    config, so this resolves it the same way and merges any ``provider`` block
    into *config*, alongside explicitly bound providers.

    ``provider`` entries are merged, and the user's top-level ``plugin``
    entries are appended after any synthesized ones (synthesized policy
    plugins stay first; duplicate paths are dropped) so plugin-based
    provider auth keeps working in native sessions. The user config's
    ``model`` default is adopted **only when the synthesized config pins
    none** — for the other keys it sets (model, mcp, permission, etc.) the
    synthesized config still takes precedence. The ``model`` carry-over
    matters because when
    neither a gateway nor a spec-supplied ``model_override`` is present, the
    synthesized config has no ``model`` key, and opencode-native would otherwise
    pick its own default over the merged models map (e.g. landing on a served
    Gemini endpoint even though the user's config defaults to Claude).

    :param config: The synthesized config dict (may be empty).
    :returns: *config* with user's ``provider`` entries (and, if unset, the
        user's default ``model``) merged in.
    """
    from triune.harnesses.opencode_native.bridge import user_opencode_config_paths

    user_config: dict[str, object] = {}
    loaded_any = False
    for user_path in user_opencode_config_paths():
        parsed = _load_user_config_file(user_path)
        if parsed is None:
            continue
        user_config = _deep_merge_configs(user_config, parsed)
        loaded_any = True
    if not loaded_any:
        return config

    # Adopt the user's default ``model`` when the synthesized config pins none.
    # ``setdefault`` keeps the synthesized value authoritative (gateway /
    # spec-supplied ``model_override`` win); it only fills the gap where both
    # were absent, so opencode-native launches on the user's chosen default
    # instead of picking its own over the merged models map.
    def _carry_model(target: dict[str, object]) -> None:
        user_model = user_config.get("model")
        if isinstance(user_model, str) and user_model:
            target.setdefault("model", user_model)

    def _merge_plugins(target: dict[str, object]) -> None:
        """Preserve user plugins while retaining synthesized policy hooks."""
        user_plugins = user_config.get("plugin")
        if not isinstance(user_plugins, list):
            return
        existing = target.get("plugin")
        merged: list[object] = list(existing) if isinstance(existing, list) else []
        for plugin in user_plugins:
            # Plugin entries are paths/identifiers; skip anything that isn't a
            # non-empty string so we never emit a config OpenCode would reject.
            if not isinstance(plugin, str) or not plugin:
                continue
            if plugin not in merged:
                merged.append(plugin)
        if merged:
            target["plugin"] = merged

    user_providers = user_config.get("provider")
    if not isinstance(user_providers, dict) or not user_providers:
        # No custom providers to merge, but the user's default model still
        # applies when the synthesized config didn't pin one.
        result = dict(config)
        _carry_model(result)
        _merge_plugins(result)
        return result

    result = dict(config)
    existing = result.get("provider")
    if isinstance(existing, dict):
        # Keep each bound provider’s endpoint and credentials together.
        merged = dict(existing)
        for key, value in user_providers.items():
            if key not in merged:
                merged[key] = value
        result["provider"] = merged
    else:
        result["provider"] = dict(user_providers)

    _carry_model(result)
    _merge_plugins(result)
    result.setdefault("$schema", "https://opencode.ai/config.json")

    return result
