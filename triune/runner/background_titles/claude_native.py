"""Background title generation through isolated Claude Code print mode."""

# Modified for Triune.

from __future__ import annotations

import asyncio
import contextlib
import logging
import os
from pathlib import Path
from typing import TYPE_CHECKING

from triune.debug_logging import runner_primary_session_id
from triune.host.identity_env import HOST_TOKEN_ENV_VAR
from triune.inner.agent_env import BASE_ALLOW_EXACT, DESKTOP_SESSION_ENV_VARS, declared_passthrough
from triune.models.claude_model_vocabulary import MODEL_VOCABULARY_ENV_VARS
from triune.runner.background_titles.service import (
    BACKGROUND_TITLE_INFERENCE_TIMEOUT_SECONDS,
    BackgroundTitleContext,
    build_background_title_instructions,
)
from triune.runner.identity import strip_runner_auth_secrets

if TYPE_CHECKING:
    from triune.harnesses.claude_native.main import ClaudeNativeConfig

_logger = logging.getLogger("triune.runner.background_titles.claude_native")

# The print process has no tools. Keep CLI discovery, login, TLS and privacy
# settings without passing HTTP_AUTHORIZATION or other prefix lookalikes.
_PROXY_NAMES = {"HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY"}
_TITLE_RUNTIME = {
    *(BASE_ALLOW_EXACT - {"SSH_AUTH_SOCK", "BROWSER", "GH_CONFIG_DIR", "GLAB_CONFIG_DIR"}),
    "USER",
    "LOGNAME",
    "SHELL",
    "LANG",
    "LANGUAGE",
    "TZ",
    "PYTHONUTF8",
    "CI",
    "IS_SANDBOX",
    "LC_ALL",
    "LC_CTYPE",
    "LC_MESSAGES",
    "LC_COLLATE",
    "LC_MONETARY",
    "LC_NUMERIC",
    "LC_TIME",
    "XDG_CONFIG_HOME",
    "XDG_CONFIG_DIRS",
    "XDG_DATA_HOME",
    "XDG_CACHE_HOME",
    "XDG_STATE_HOME",
    "TRIUNE_CONFIG_HOME",
    "TRIUNE_DATA_DIR",
    "CLAUDE_CONFIG_DIR",
    "CLAUDE_CODE_CLIENT_CERT",
    "CLAUDE_CODE_CLIENT_KEY",
    "CLAUDE_CODE_CLIENT_KEY_PASSPHRASE",
    "SSL_CERT_FILE",
    "SSL_CERT_DIR",
    "REQUESTS_CA_BUNDLE",
    "CURL_CA_BUNDLE",
    *_PROXY_NAMES,
    *(name.lower() for name in _PROXY_NAMES),
    "DO_NOT_TRACK",
    "DISABLE_TELEMETRY",
    "DISABLE_ERROR_REPORTING",
    "DISABLE_AUTOUPDATER",
    "TRIUNE_DISABLE_TELEMETRY",
    "TRIUNE_ANALYTICS",
    "OTEL_SDK_DISABLED",
    "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC",
    "CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS",
    "CLAUDE_CODE_USE_GATEWAY",
    "CLAUDE_CODE_API_KEY_HELPER_TTL_MS",
}
_AWS_REGION = {"AWS_REGION", "AWS_DEFAULT_REGION"}
_AWS_PROFILE = {"AWS_PROFILE", "AWS_DEFAULT_PROFILE", "AWS_CONFIG_FILE"}
_AWS_KEYS = {"AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "AWS_SESSION_TOKEN"}
_CLAUDE_LOGIN = {
    "ANTHROPIC_CONFIG_DIR",
    "ANTHROPIC_PROFILE",
    "ANTHROPIC_FEDERATION_RULE_ID",
    "ANTHROPIC_ORGANIZATION_ID",
    "ANTHROPIC_IDENTITY_TOKEN_FILE",
    "ANTHROPIC_API_KEY",
    "ANTHROPIC_AUTH_TOKEN",
    "ANTHROPIC_BASE_URL",
    "ANTHROPIC_CUSTOM_HEADERS",
    "CLAUDE_CODE_OAUTH_TOKEN",
    "CLAUDE_CODE_SESSION_ACCESS_TOKEN",
}
_AWS_SETTINGS = {
    *_AWS_REGION,
    *_AWS_PROFILE,
    "AWS_SHARED_CREDENTIALS_FILE",
    "AWS_EC2_METADATA_DISABLED",
    "AWS_WEB_IDENTITY_TOKEN_FILE",
    "AWS_ROLE_ARN",
    "AWS_CA_BUNDLE",
}
_GOOGLE_SETTINGS = {
    "GOOGLE_APPLICATION_CREDENTIALS",
    "GOOGLE_CLOUD_PROJECT",
    "GOOGLE_CLOUD_QUOTA_PROJECT",
    "CLOUDSDK_CONFIG",
    "CLOUDSDK_ACTIVE_CONFIG_NAME",
}
_CLOUD_ROUTES = {
    "CLAUDE_CODE_USE_BEDROCK": {
        *_AWS_SETTINGS,
        "CLAUDE_CODE_SKIP_BEDROCK_AUTH",
        "ANTHROPIC_BEDROCK_BASE_URL",
        "AWS_BEARER_TOKEN_BEDROCK",
        "AWS_ENDPOINT_URL",
        "AWS_ENDPOINT_URL_BEDROCK_RUNTIME",
    },
    "CLAUDE_CODE_USE_MANTLE": {
        *_AWS_SETTINGS,
        "CLAUDE_CODE_SKIP_MANTLE_AUTH",
        "ANTHROPIC_BEDROCK_MANTLE_BASE_URL",
        "AWS_BEARER_TOKEN_BEDROCK",
    },
    "CLAUDE_CODE_USE_ANTHROPIC_AWS": {
        *_AWS_SETTINGS,
        "CLAUDE_CODE_SKIP_ANTHROPIC_AWS_AUTH",
        "ANTHROPIC_AWS_API_KEY",
        "ANTHROPIC_AWS_BASE_URL",
        "ANTHROPIC_AWS_WORKSPACE_ID",
    },
    "CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD": {
        *_GOOGLE_SETTINGS,
        "CLAUDE_CODE_SKIP_ANTHROPIC_GOOGLE_CLOUD_AUTH",
        "ANTHROPIC_GOOGLE_CLOUD_BASE_URL",
        "ANTHROPIC_GOOGLE_CLOUD_LOCATION",
        "ANTHROPIC_GOOGLE_CLOUD_PROJECT",
        "ANTHROPIC_GOOGLE_CLOUD_WORKSPACE_ID",
    },
    "CLAUDE_CODE_USE_VERTEX": {
        *_GOOGLE_SETTINGS,
        "ANTHROPIC_VERTEX_BASE_URL",
        "ANTHROPIC_VERTEX_PROJECT_ID",
        "CLOUD_ML_REGION",
        "CLAUDE_CODE_SKIP_VERTEX_AUTH",
    },
    "CLAUDE_CODE_USE_FOUNDRY": {
        "ANTHROPIC_FOUNDRY_BASE_URL",
        "ANTHROPIC_FOUNDRY_RESOURCE",
        "ANTHROPIC_FOUNDRY_API_KEY",
        "ANTHROPIC_FOUNDRY_AUTH_TOKEN",
        "CLAUDE_CODE_SKIP_FOUNDRY_AUTH",
    },
}


def _native_login_names() -> set[str]:
    """Preserve Claude's environment-only route when Triune supplies no credential."""

    def enabled(name: str) -> bool:
        return os.environ.get(name, "").strip().lower() in {"1", "true", "yes", "on"}

    names = {*MODEL_VOCABULARY_ENV_VARS, "ANTHROPIC_MODEL", *_CLOUD_ROUTES}
    active = {key for key in _CLOUD_ROUTES if enabled(key)}
    if not active:
        return names | _CLAUDE_LOGIN
    for key in active:
        names.update(_CLOUD_ROUTES[key])
    names.add("ANTHROPIC_CUSTOM_HEADERS")
    if "CLAUDE_CODE_USE_FOUNDRY" in active and not (
        enabled("CLAUDE_CODE_SKIP_FOUNDRY_AUTH")
        or os.environ.get("ANTHROPIC_FOUNDRY_API_KEY")
        or os.environ.get("ANTHROPIC_FOUNDRY_AUTH_TOKEN")
    ):
        names.update({"AZURE_CLIENT_ID", "AZURE_CLIENT_SECRET", "AZURE_TENANT_ID"})
    for route, token in (
        ("BEDROCK", "AWS_BEARER_TOKEN_BEDROCK"),
        ("MANTLE", "AWS_BEARER_TOKEN_BEDROCK"),
        ("ANTHROPIC_AWS", "ANTHROPIC_AWS_API_KEY"),
    ):
        if (
            f"CLAUDE_CODE_USE_{route}" in active
            and not enabled(f"CLAUDE_CODE_SKIP_{route}_AUTH")
            and not os.environ.get(token)
        ):
            names.update(_AWS_KEYS)
    return names


def _title_env(
    context: BackgroundTitleContext, config: ClaudeNativeConfig | None, account_home: Path | None
) -> dict[str, str]:
    """Keep environment-only logins available without overriding a resolved credential."""
    from triune.harnesses.claude_native.main import build_native_claude_terminal_env
    from triune.runner.native.account_profiles import account_auth_env_unset
    from triune.runner.native.orchestration import _claude_terminal_env_unset

    os_env = context.session_spec.os_env if context.session_spec is not None else None
    allowed = {*_TITLE_RUNTIME, *declared_passthrough(os_env)}
    if account_home is not None:
        allowed.difference_update(account_auth_env_unset("claude-native"))
        allowed.discard("AWS_BEARER_TOKEN_BEDROCK")
    elif config is not None and (config.api_key_helper or config.uses_bedrock_bearer):
        if config.uses_bedrock_bearer:
            allowed.update(
                _AWS_REGION, _AWS_PROFILE, {"CLAUDE_CODE_SKIP_BEDROCK_AUTH", "AWS_CA_BUNDLE"}
            )
        elif isinstance(config.api_key_helper, str):
            # Operator-declared inputs for a custom command must survive the second hop.
            allowed.update(_AWS_REGION, _AWS_PROFILE, {"AWS_SHARED_CREDENTIALS_FILE"})
            helper_inputs = {
                name.strip()
                for name in os.environ.get("TRIUNE_RUNNER_ENV_PASSTHROUGH", "").split(",")
            }
            allowed.update(helper_inputs - DESKTOP_SESSION_ENV_VARS)
        allowed.difference_update(_CLAUDE_LOGIN, _CLOUD_ROUTES, {"AWS_BEARER_TOKEN_BEDROCK"})
    else:
        allowed.update(_native_login_names())

    env = {name: value for name, value in os.environ.items() if name in allowed}
    env.update(build_native_claude_terminal_env(config))
    for name in (HOST_TOKEN_ENV_VAR, *_claude_terminal_env_unset(config)):
        env.pop(name, None)
    if account_home is not None:
        env["CLAUDE_CONFIG_DIR"] = str(account_home)
    return strip_runner_auth_secrets(env)


def _echoes_login(text: str, env: dict[str, str]) -> bool:
    """Keep environment credentials out of titles and launch diagnostics."""
    return any(
        value and value in text
        for name, value in env.items()
        if name.endswith(("_KEY", "_TOKEN", "_SECRET", "_PASSPHRASE"))
        or name in {"ANTHROPIC_CUSTOM_HEADERS", "AWS_ACCESS_KEY_ID", "AWS_BEARER_TOKEN_BEDROCK"}
    )


async def generate_background_title(context: BackgroundTitleContext) -> str | None:
    """Generate a title with an isolated Claude Code print-mode process."""
    from triune._platform import resolve_cli_binary
    from triune.claude_launcher import resolve_claude_launch
    from triune.harnesses.claude_native.bridge import (
        ClaudeNativeHookInterpreterMismatchError,
        validate_claude_hook_interpreter_compatibility,
    )
    from triune.harnesses.claude_native.main import (
        resolve_native_claude_config,
        temporary_claude_settings,
    )
    from triune.runner.native.account_profiles import (
        runner_account_command,
        runner_account_home,
        runner_account_id,
    )

    account_id = runner_account_id()
    account_home = (
        await asyncio.to_thread(runner_account_home, "claude-native", account_id)
        if account_id is not None
        else None
    )
    claude_config = None
    if account_home is None:
        claude_config = await asyncio.to_thread(
            resolve_native_claude_config, spec=context.session_spec
        )
    effective_model = (
        context.title_model
        or context.spawn_env.get("HARNESS_CLAUDE_SDK_MODEL")
        or context.model_override
        or (claude_config.model if claude_config is not None else None)
    )
    args = [
        "--safe-mode",
        "--system-prompt",
        build_background_title_instructions(context.additional_instructions),
        "-p",
        f"<user_message>\n{context.prompt}\n</user_message>",
        "--tools",
        "",
        "--output-format",
        "text",
        "--no-session-persistence",
        "--effort",
        "low",
    ]
    if effective_model:
        args.extend(("--model", effective_model))
    with temporary_claude_settings(claude_config, include_model_overrides=True) as settings_args:
        args.extend(settings_args)
        if account_home is None:
            command, launch_args = resolve_claude_launch("claude", args)
            resolved_claude = resolve_cli_binary("claude") if command == "claude" else None
        else:
            command = runner_account_command("claude")
            launch_args = ["--setting-sources", "", *args]
            resolved_claude = command
        if resolved_claude is not None:
            try:
                validate_claude_hook_interpreter_compatibility(resolved_claude)
            except ClaudeNativeHookInterpreterMismatchError:
                _logger.warning(
                    "background Claude Code title skipped: %s is Windows-native "
                    "under WSL and cannot run Triune's hook command",
                    resolved_claude,
                )
                return None
        env = _title_env(context, claude_config, account_home)

        process = None
        try:
            process = await asyncio.create_subprocess_exec(
                command,
                *launch_args,
                cwd=str(context.cwd) if context.cwd is not None else None,
                env=env,
                stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.PIPE,
            )
            async with asyncio.timeout(BACKGROUND_TITLE_INFERENCE_TIMEOUT_SECONDS):
                stdout, _ = await process.communicate()
        except (Exception, asyncio.CancelledError) as exc:
            if process is not None:
                if process.returncode is None:
                    with contextlib.suppress(ProcessLookupError):
                        process.kill()
                with contextlib.suppress(Exception):
                    await process.wait()
            if isinstance(exc, Exception) and _echoes_login(str(exc), env):
                raise RuntimeError("Claude Code credential dispatch failed.") from None
            raise

    if process.returncode != 0:
        _logger.warning(
            "background Claude Code title failed returncode=%s",
            process.returncode,
            extra={"session_id": runner_primary_session_id()},
        )
        return None
    title = stdout.decode(errors="replace").strip()
    if _echoes_login(title, env) or (
        claude_config is not None and claude_config.contains_credential(title)
    ):
        return None
    return title
