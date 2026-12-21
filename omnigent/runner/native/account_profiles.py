# Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
"""Runner-local binding for a host-provisioned native CLI login profile."""

import os
import re
from collections.abc import Sequence
from pathlib import Path

from omnigent.runner.identity import RUNNER_ID_ENV_VAR
from omnigent.util.json_types import JsonObject


def runner_account_id() -> str | None:
    account_id = os.environ.get("TRIUNE_HARNESS_ACCOUNT_ID") or None
    if (
        account_id is not None
        and account_id != "default"
        and not re.fullmatch(r"[0-9a-f]{32}", account_id)
    ):
        raise RuntimeError("Invalid runner harness account binding")
    return account_id


def runner_account_home(harness: str, account_id: str | None) -> Path | None:
    if account_id is None or account_id == "default":
        return None
    from omnigent.host.harness_accounts import profile_home

    home = profile_home(harness, account_id)
    env_name = "CODEX_HOME" if harness == "codex-native" else "CLAUDE_CONFIG_DIR"
    configured = os.environ.get(env_name)
    if (
        not configured
        or home.is_symlink()
        or Path(configured).resolve() != home.resolve()
        or not home.is_dir()
    ):
        raise RuntimeError("Host did not provision the selected native login profile")
    return home


def account_codex_bridge_id(session_id: str, account_id: str | None) -> str | None:
    if account_id is None or account_id == "default":
        return None
    runner_id = os.environ.get(RUNNER_ID_ENV_VAR)
    if not runner_id:
        raise RuntimeError("Native login profiles require a host-bound runner")
    return f"{session_id}:account:{account_id}:{runner_id}"


def runner_account_command(command: str) -> str:
    from omnigent._platform import resolve_cli_binary

    binary = resolve_cli_binary(command)
    if not binary or not os.path.isabs(binary):
        raise RuntimeError(f"Native login profiles require an installed {command} CLI")
    return binary


def validate_codex_account_launch_args(args: Sequence[str]) -> None:
    """Permit the built-in reviewer options without allowing provider config injection."""
    from omnigent.harnesses.codex_native.launch_args import canonical_codex_launch_args

    tokens = iter(canonical_codex_launch_args(args))
    for arg in tokens:
        if arg == "--":
            break
        flag, separator, value = arg.partition("=")
        if flag in {"-c", "--config"}:
            if not separator:
                value = next(tokens, "")
            if value in {'approvals_reviewer="user"', 'approvals_reviewer="auto_review"'}:
                continue
            raise RuntimeError("Codex login profiles cannot be combined with CLI config overrides")
        if flag in {"-p", "--profile", "--config-profile", "--oss", "--local-provider"}:
            raise RuntimeError("Codex login profiles cannot be combined with CLI config overrides")


def account_history_has_context(
    items: Sequence[JsonObject], *, forwarding_prompt: bool = False
) -> bool:
    """Detect prior context when the bridge never recorded a native session ID."""
    context = [
        item
        for item in items
        if item.get("type")
        not in {"resource_event", "error", "routing_decision", "slash_command", "terminal_command"}
    ]
    # Startup can commit the first prompt before opening a fresh terminal.
    return bool(context) and not (
        forwarding_prompt
        and len(context) == 1
        and context[0].get("type") == "message"
        and context[0].get("role") == "user"
    )


def require_committed_account_history(account_id: str | None, default_bridge: Path) -> bool:
    return account_id is not None or (default_bridge / "named-account-runtime").is_file()


def record_account_runtime(account_home: Path | None, default_bridge: Path) -> None:
    """Keep default cold resumes strict after this chat has used a named profile."""
    if account_home is not None:
        default_bridge.mkdir(mode=0o700, parents=True, exist_ok=True)
        (default_bridge / "named-account-runtime").touch(mode=0o600)


def account_auth_env_unset(harness: str) -> list[str]:
    """Exclude ambient provider settings that can override a native login."""
    if harness == "codex-native":
        prefixes = ("OPENAI_", "DATABRICKS_")
        keys = ("CODEX_API_KEY", "CODEX_ACCESS_TOKEN")
    else:
        prefixes = ("ANTHROPIC_", "CLAUDE_CODE_USE_")
        keys = (
            "ANTHROPIC_API_KEY",
            "ANTHROPIC_AUTH_TOKEN",
            "ANTHROPIC_BASE_URL",
            "CLAUDE_CODE_OAUTH_TOKEN",
            "CLAUDE_CODE_SESSION_ACCESS_TOKEN",
        )
    return sorted(set(keys).union(name for name in os.environ if name.startswith(prefixes)))
