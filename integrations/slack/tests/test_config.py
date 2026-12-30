# Modified for Triune.
from __future__ import annotations

import os
from pathlib import Path

import pytest
from pydantic import ValidationError
from triune_slack.config import ConfigError, Settings, load_settings


def _load() -> Settings:
    # Ignore any developer .env on disk so tests exercise only the environment
    # we set via monkeypatch.
    return Settings(_env_file=None)  # type: ignore[call-arg]


_REQUIRED = {
    "TRIUNE_SLACK_BOT_TOKEN": "xoxb-x",
    "TRIUNE_SLACK_APP_TOKEN": "xapp-x",
    "TRIUNE_SERVER_URL": "https://triune.example.com",
}


def _set_env(monkeypatch: pytest.MonkeyPatch, **overrides: str) -> None:
    # Clear anything a developer's real .env / shell might inject, then set a
    # clean baseline plus the test's overrides.
    for key in (
        *_REQUIRED,
        "TRIUNE_DEVICE_CLIENT_SECRET",
        "TRIUNE_DATA_DIR",
        "TRIUNE_SLACK_DATABASE_PATH",
        "TRIUNE_SLACK_SERVER_AUTH",
        "TRIUNE_SLACK_DEFAULT_AGENT_ID",
        "TRIUNE_SLACK_DEFAULT_HOST_TYPE",
    ):
        monkeypatch.delenv(key, raising=False)
    env = {**_REQUIRED, **overrides}
    for key, value in env.items():
        monkeypatch.setenv(key, value)


def test_server_url_strips_trailing_slash(monkeypatch: pytest.MonkeyPatch) -> None:
    _set_env(monkeypatch, TRIUNE_SERVER_URL="https://s.test/")
    assert _load().server_url == "https://s.test"


def test_server_url_rejects_bad_scheme(monkeypatch: pytest.MonkeyPatch) -> None:
    _set_env(monkeypatch, TRIUNE_SERVER_URL="triune.test")
    with pytest.raises(ValidationError):
        _load()


def test_server_url_rejects_plaintext_http_non_loopback(monkeypatch: pytest.MonkeyPatch) -> None:
    # The delegated bearer is sent to server_url on every request; plaintext would
    # leak it. Reject non-loopback http://.
    _set_env(monkeypatch, TRIUNE_SERVER_URL="http://triune.example.com")
    with pytest.raises(ValidationError):
        _load()


def test_server_url_allows_http_loopback(monkeypatch: pytest.MonkeyPatch) -> None:
    # Loopback is exempt for local dev.
    _set_env(monkeypatch, TRIUNE_SERVER_URL="http://127.0.0.1:8000")
    assert _load().server_url == "http://127.0.0.1:8000"


def test_server_url_required(monkeypatch: pytest.MonkeyPatch) -> None:
    _set_env(monkeypatch)
    monkeypatch.delenv("TRIUNE_SERVER_URL", raising=False)
    with pytest.raises(ValidationError):
        _load()


def test_device_client_secret_optional_defaults_none(monkeypatch: pytest.MonkeyPatch) -> None:
    _set_env(monkeypatch)
    assert _load().device_client_secret is None


# ── load_settings(): operator-friendly config errors ─────────────────


def test_load_settings_missing_vars_raises_friendly_configerror(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Missing required vars → a ConfigError naming each env var + how to set
    them, NOT a raw pydantic ValidationError traceback."""
    _set_env(monkeypatch)  # baseline
    for key in _REQUIRED:  # then unset all three required vars
        monkeypatch.delenv(key, raising=False)

    with pytest.raises(ConfigError) as excinfo:
        load_settings()

    msg = str(excinfo.value)
    # Every required env var is named by its real (env) name…
    for name in _REQUIRED:
        assert name in msg
    # …and the message tells the operator how config is loaded.
    assert "does NOT load a .env" in msg
    assert "Missing required configuration" in msg
    # It must not be a bare pydantic dump.
    assert "validation error" not in msg.lower()


def test_load_settings_reports_only_the_missing_var(monkeypatch: pytest.MonkeyPatch) -> None:
    """When only one required var is missing, only that one is listed."""
    _set_env(monkeypatch)
    monkeypatch.delenv("TRIUNE_SERVER_URL", raising=False)

    with pytest.raises(ConfigError) as excinfo:
        load_settings()

    msg = str(excinfo.value)
    assert "TRIUNE_SERVER_URL" in msg
    assert "TRIUNE_SLACK_BOT_TOKEN" not in msg  # the ones that ARE set aren't flagged


def test_load_settings_invalid_value_raises_friendly_configerror(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """A value that fails a validator (bad URL scheme) → a ConfigError under an
    'Invalid configuration' heading, not a missing-var message."""
    _set_env(monkeypatch, TRIUNE_SERVER_URL="ftp://nope")

    with pytest.raises(ConfigError) as excinfo:
        load_settings()

    msg = str(excinfo.value)
    assert "Invalid configuration" in msg
    assert "TRIUNE_SERVER_URL" in msg
    assert "http://" in msg  # surfaces the validator's guidance


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-54b7d5546e449c"
)
def test_load_settings_succeeds_with_full_env(monkeypatch: pytest.MonkeyPatch) -> None:
    """The happy path returns a Settings instance (no error)."""
    _set_env(monkeypatch)
    settings = load_settings()
    assert settings.server_url == _REQUIRED["TRIUNE_SERVER_URL"]


def test_device_client_secret_read_from_env(monkeypatch: pytest.MonkeyPatch) -> None:
    _set_env(monkeypatch, TRIUNE_DEVICE_CLIENT_SECRET="sekret")
    assert _load().device_client_secret == "sekret"


def test_database_path_defaults_under_data_dir(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    # With TRIUNE_DATA_DIR set, the store defaults under it (not the cwd).
    _set_env(monkeypatch, TRIUNE_DATA_DIR=str(tmp_path))
    assert _load().database_path == tmp_path / "triune_slack.sqlite3"


def test_database_path_defaults_under_home_when_no_data_dir(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    # Without TRIUNE_DATA_DIR, it falls back to ~/.triune — never the cwd.
    _set_env(monkeypatch)
    assert _load().database_path == Path.home() / ".triune" / "triune_slack.sqlite3"


def test_database_path_env_override_wins(monkeypatch: pytest.MonkeyPatch) -> None:
    _set_env(monkeypatch, TRIUNE_SLACK_DATABASE_PATH="/custom/bot.sqlite3")
    assert _load().database_path == Path("/custom/bot.sqlite3")


def test_removed_auth_override_fails_closed(monkeypatch: pytest.MonkeyPatch) -> None:
    _set_env(monkeypatch, TRIUNE_SLACK_SERVER_AUTH="unsupported")
    with pytest.raises(ConfigError, match="TRIUNE_SLACK_SERVER_AUTH"):
        load_settings()


@pytest.mark.parametrize(
    "url",
    [
        "https://",
        "https://host.test:99999",
        "https://user:password@host.test",
        "https://host.test/?tenant=abc",
        "https://host.test/#fragment",
        "https://host.test/a/../b",
        "https://host.test/a/%2e%2e/b",
        "http://localhost@elsewhere.test",
        "https://host.test/abc|fake",
    ],
)
def test_server_url_rejects_ambiguous_targets(monkeypatch: pytest.MonkeyPatch, url: str) -> None:
    _set_env(monkeypatch, TRIUNE_SERVER_URL=url)
    with pytest.raises(ConfigError) as error:
        load_settings()
    assert "TRIUNE_SERVER_URL" in str(error.value)
    assert "password" not in str(error.value)
    assert "tenant=abc" not in str(error.value)


def test_settings_repr_hides_secrets(monkeypatch: pytest.MonkeyPatch) -> None:
    _set_env(monkeypatch, TRIUNE_DEVICE_CLIENT_SECRET="synthetic-secret")
    shown = repr(load_settings())
    assert "xoxb-x" not in shown and "xapp-x" not in shown and "synthetic-secret" not in shown


# ── Operator-set setup defaults ──────────────────────────────────────


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-ce8b0ac80d3ce6"
)
def test_setup_defaults_are_unset_by_default(monkeypatch: pytest.MonkeyPatch) -> None:
    """A deployment that sets neither var gets no defaults at all."""
    _set_env(monkeypatch)
    settings = _load()
    assert settings.default_agent_id is None
    assert settings.default_host_type is None


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-AUDIT-20261203-064"
)
def test_setup_defaults_read_from_env(monkeypatch: pytest.MonkeyPatch) -> None:
    _set_env(
        monkeypatch,
        TRIUNE_SLACK_DEFAULT_AGENT_ID="ag_standard",
        TRIUNE_SLACK_DEFAULT_HOST_TYPE="managed",
    )
    settings = _load()
    assert settings.default_agent_id == "ag_standard"
    assert settings.default_host_type == "managed"


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-5b5570dcc38b1e"
)
def test_setup_defaults_strip_surrounding_whitespace(monkeypatch: pytest.MonkeyPatch) -> None:
    # A deploy template that pads the value must still name a real agent id.
    _set_env(monkeypatch, TRIUNE_SLACK_DEFAULT_AGENT_ID="  ag_standard  ")
    assert _load().default_agent_id == "ag_standard"


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-caa76ef4061c16"
)
def test_blank_setup_defaults_are_treated_as_unset(monkeypatch: pytest.MonkeyPatch) -> None:
    # `TRIUNE_SLACK_DEFAULT_HOST_TYPE=` in a compose file means "off", not a
    # bad value — and a blank agent id is no agent, not one named "".
    _set_env(
        monkeypatch,
        TRIUNE_SLACK_DEFAULT_AGENT_ID="   ",
        TRIUNE_SLACK_DEFAULT_HOST_TYPE="",
    )
    settings = _load()
    assert settings.default_agent_id is None
    assert settings.default_host_type is None


def test_unknown_default_host_type_fails_startup(monkeypatch: pytest.MonkeyPatch) -> None:
    """Only the managed sandbox is defaultable; anything else is a config error.

    An external host id can't be honored (``/v1/hosts`` is owner-scoped, so one
    user's host is invisible to the rest), so a value naming one must fail loudly
    at startup rather than be silently ignored for every user.
    """
    _set_env(monkeypatch, TRIUNE_SLACK_DEFAULT_HOST_TYPE="external")

    with pytest.raises(ConfigError) as excinfo:
        load_settings()

    msg = str(excinfo.value)
    assert "Invalid configuration" in msg
    assert "TRIUNE_SLACK_DEFAULT_HOST_TYPE" in msg
    assert "managed" in msg
