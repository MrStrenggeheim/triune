# Modified for Triune.
from __future__ import annotations

import os
from pathlib import Path
from typing import Literal
from urllib.parse import unquote, urlsplit

from pydantic import Field, ValidationError, field_validator
from pydantic_settings import BaseSettings, SettingsConfigDict


class ConfigError(Exception):
    """A configuration problem stated in operator-friendly terms.

    Raised by :func:`load_settings` instead of surfacing a raw pydantic
    ``ValidationError`` (internal field names + a traceback). The message is
    safe and useful to print straight to a terminal.
    """


# Host kind an operator may pre-select for every user. Only the managed sandbox
# qualifies: on an authenticated server ``/v1/hosts`` is owner-scoped, so a
# specific external host id could never be pre-selected. See the README.
DefaultHostType = Literal["managed"]


def _local_data_dir() -> Path:
    """Return the local runtime data dir for the bot's SQLite store.

    Honors ``TRIUNE_DATA_DIR`` (the shared data-isolation knob, so a
    checkout/worktree keeps its own state), else ``~/.triune``. Kept as a
    local copy rather than an import so the standalone ``triune-slack``
    package stays decoupled from triune core.

    :returns: The data directory path (callers create it lazily).
    """
    value = os.environ.get("TRIUNE_DATA_DIR")
    if value:
        return Path(value).expanduser()
    return Path.home() / ".triune"


class Settings(BaseSettings):
    # Configuration comes only from the process environment.
    model_config = SettingsConfigDict(
        extra="ignore",
        case_sensitive=False,
        hide_input_in_errors=True,
    )

    slack_bot_token: str = Field(validation_alias="TRIUNE_SLACK_BOT_TOKEN", repr=False)
    slack_app_token: str = Field(validation_alias="TRIUNE_SLACK_APP_TOKEN", repr=False)

    # The one Triune server this bot talks to. Set by the operator, never
    # by a Slack user — so the bot only ever issues requests to this fixed
    # host (closes the SSRF vector a user-supplied URL would open). Every
    # user still authenticates as their own identity against it.
    server_url: str = Field(validation_alias="TRIUNE_SERVER_URL")

    # Optional shared secret proving this socket server is an authorized
    # device-grant client. When the Triune server has
    # TRIUNE_DEVICE_CLIENT_SECRET set, this must match; the bot sends it
    # in the X-Triune-Client-Secret header on device authorize/token/
    # revoke. Leave unset when the server doesn't require it.
    device_client_secret: str | None = Field(
        default=None,
        validation_alias="TRIUNE_DEVICE_CLIENT_SECRET",
        repr=False,
    )

    # Bot SQLite store (thread→session map, user configs, encrypted tokens).
    # Defaults under the runtime data dir (``TRIUNE_DATA_DIR`` or
    # ``~/.triune``) so the daemon doesn't depend on its launch cwd — set
    # TRIUNE_SLACK_DATABASE_PATH to override.
    database_path: Path = Field(
        default_factory=lambda: _local_data_dir() / "triune_slack.sqlite3",
        validation_alias="TRIUNE_SLACK_DATABASE_PATH",
    )
    log_level: str = Field(default="INFO", validation_alias="LOG_LEVEL")

    # ── Operator-set setup defaults ───────────────────────────────────────
    # Pre-select a choice in every user's ``/triune`` setup modal. Unset, the
    # picker opens blank exactly as it always has; set, the menu opens on that
    # choice and the user can still change it. See the README for the behaviour.
    default_agent_id: str | None = Field(
        default=None,
        validation_alias="TRIUNE_SLACK_DEFAULT_AGENT_ID",
    )
    # ``managed`` (see ``DefaultHostType``), or unset/blank for no default. Any
    # other non-blank value fails startup rather than silently doing nothing.
    default_host_type: DefaultHostType | None = Field(
        default=None,
        validation_alias="TRIUNE_SLACK_DEFAULT_HOST_TYPE",
    )

    # Fernet key (urlsafe-base64, 32 bytes) that encrypts the delegated
    # Triune access/refresh tokens at rest in the local SQLite store.
    # Generate with ``python -c "from cryptography.fernet import Fernet;
    # print(Fernet.generate_key().decode())"``. Set this so a stolen
    # database file cannot be used to impersonate users — see
    # designs/DEVICE_AUTH.md. If unset, tokens are kept in memory
    # only (never written to disk) and lost on restart, so users
    # re-authenticate; the integration still works either way.
    token_encryption_key: str | None = Field(
        default=None,
        validation_alias="TRIUNE_SLACK_TOKEN_ENCRYPTION_KEY",
        repr=False,
    )

    @field_validator("default_agent_id", "default_host_type", mode="before")
    @classmethod
    def _blank_default_is_unset(cls, value: object) -> object:
        """Treat a blank optional pre-selection as unset."""
        if isinstance(value, str) and not value.strip():
            return None
        return value.strip() if isinstance(value, str) else value

    @field_validator("server_url")
    @classmethod
    def _normalize_server_url(cls, value: str) -> str:
        # The standalone Slack wheel cannot import core. Keep one public mount
        # for API requests, browser approval and conversation links.
        value = value.strip().rstrip("/")
        try:
            parts = urlsplit(value)
            port = parts.port
        except ValueError:
            raise ValueError("Invalid Triune server address") from None
        if (
            not value.startswith(("http://", "https://"))
            or not parts.hostname
            or parts.username is not None
            or port == 0
            or any(c.isspace() or ord(c) < 32 or c in "\\?#<>|" for c in value)
            or any(piece in {".", ".."} for piece in unquote(parts.path).split("/"))
        ):
            raise ValueError(
                "Use an https:// server URL with an optional base path and no credentials, "
                "query or fragment. Only loopback allows http://."
            )
        if parts.scheme == "http" and parts.hostname not in {"localhost", "127.0.0.1", "::1"}:
            raise ValueError("TRIUNE_SERVER_URL must use https:// except on loopback")
        return value


# Required env vars → a short human label, so a missing-config error can name
# exactly what to set. Only the fields with no default are truly required.
_REQUIRED_ENV_VARS: dict[str, str] = {
    "TRIUNE_SLACK_BOT_TOKEN": "Slack bot token (xoxb-…)",
    "TRIUNE_SLACK_APP_TOKEN": "Slack app-level token (xapp-…)",
    "TRIUNE_SERVER_URL": "Triune server URL (https://…)",
}


def load_settings() -> Settings:
    """Load settings from the environment, with an operator-friendly error.

    A missing/invalid config raises :class:`ConfigError` carrying a message
    fit to print directly — naming the missing environment variables and how
    to set them — instead of a raw pydantic ``ValidationError`` traceback.
    Config is read from real environment variables only (no ``.env`` loading);
    see the module docstring / integrations/slack/README.
    """
    if any(key.upper() == "TRIUNE_SLACK_SERVER_AUTH" for key in os.environ):
        raise ConfigError(
            "Remove TRIUNE_SLACK_SERVER_AUTH and configure accounts or OIDC on the "
            "Triune server. Use a separate database when changing servers."
        )
    try:
        return Settings()  # type: ignore[call-arg]
    except ValidationError as exc:
        # Separate the two failure kinds so the message is precise: a required
        # var not set at all (pydantic "missing") vs. a value that failed a
        # validator (bad URL, bad host type, …).
        missing: list[str] = []
        invalid: list[str] = []
        for err in exc.errors():
            # The field's env alias is the useful name to show; fall back to
            # the field name when a loc isn't a known field.
            field = str(err["loc"][0]) if err["loc"] else ""
            env_name = _env_alias_for(field)
            if err["type"] == "missing":
                missing.append(env_name)
            else:
                invalid.append(f"{env_name}: {err['msg']}")

        lines: list[str] = []
        if missing:
            lines.append("Missing required configuration. Set these environment variables:")
            for name in missing:
                label = _REQUIRED_ENV_VARS.get(name, "")
                lines.append(f"  • {name}" + (f"  — {label}" if label else ""))
        if invalid:
            if lines:
                lines.append("")
            lines.append("Invalid configuration:")
            lines.extend(f"  • {item}" for item in invalid)
        lines.append(
            "\nThe bot reads config from the environment (it does NOT load a .env "
            "file itself). Export the variables, or launch under a tool that "
            "injects them — e.g. `uv run --env-file .env triune integration slack`. "
            "See integrations/slack/.env.example for the full set."
        )
        raise ConfigError("\n".join(lines)) from exc


def _env_alias_for(field_name: str) -> str:
    """Return the env-var alias for a Settings field (fallback: the field name).

    The friendly error names the environment variable the operator sets (e.g.
    ``TRIUNE_SERVER_URL``), not the internal snake_case field (``server_url``).
    """
    info = Settings.model_fields.get(field_name)
    alias = getattr(info, "validation_alias", None) if info is not None else None
    return alias if isinstance(alias, str) else field_name.upper()
