# Modified for Triune.
"""Resolve setup credentials for the native agy process."""

import configparser
from dataclasses import dataclass, field
from typing import TYPE_CHECKING

from triune.errors import ErrorCode, TriuneError
from triune.onboarding.antigravity_auth import antigravity_api_key_ref
from triune.onboarding.gemini_gateway import (
    GEMINI_API_BASE_URL,
    GEMINI_BASE_URL_ENV,
    validate_gemini_base_url,
)
from triune.onboarding.provider_config import (
    DATABRICKS_KIND,
    GEMINI_FAMILY,
    KEY_KIND,
    default_provider_for_harness,
    load_config,
    resolve_secret,
)
from triune.util.env_credentials import getenv_nonempty_with_triune_prefix

if TYPE_CHECKING:
    from triune.inner.credential_proxy import DatabricksProfileTokenProvider


def databricks_token_source(profile: str) -> "DatabricksProfileTokenProvider":
    """Bind the workspace and refreshed identity to the selected profile."""
    from triune.harnesses.antigravity_native.databricks_auth import (
        ProfileAuthConfig,
        validate_workspace_host,
    )
    from triune.inner.credential_proxy import DatabricksProfileTokenProvider
    from triune.inner.databricks_executor import _read_databrickscfg_host

    if not profile.strip():
        raise TriuneError("Enter a Databricks profile name.", code=ErrorCode.INVALID_INPUT)
    try:
        host = _read_databrickscfg_host(profile)
    except (configparser.Error, OSError, UnicodeError):
        # Parser errors can include entire lines containing credentials.
        raise TriuneError(
            "Cannot read the Databricks profile file. Repair ~/.databrickscfg "
            "(or the file selected by DATABRICKS_CONFIG_FILE), then run triune setup again.",
            code=ErrorCode.INVALID_INPUT,
        ) from None
    if not host:
        raise TriuneError(
            f"Databricks profile {profile!r} has no workspace host.", code=ErrorCode.INVALID_INPUT
        )
    host = validate_workspace_host(host)
    try:
        import databricks.sdk.config  # noqa: F401 - check the optional dependency at setup.
    except ImportError:
        raise TriuneError(
            "Native agy Databricks routing requires `pip install 'triune[databricks]'`.",
            code=ErrorCode.INVALID_INPUT,
        ) from None
    return DatabricksProfileTokenProvider(
        profile, config_factory=lambda name: ProfileAuthConfig(name, host)
    )


@dataclass(frozen=True)
class AntigravityCredentials:
    """A credential and its endpoint resolved together for one launch."""

    api_key: str = field(repr=False)
    base_url: str
    model: str | None = None
    profile: str | None = None

    def environment(self) -> dict[str, str]:
        """Return the environment consumed by agy's Gemini API route."""
        environment = {"GEMINI_API_KEY": self.api_key, GEMINI_BASE_URL_ENV: self.base_url}
        if self.profile is not None:
            environment["TRIUNE_AGY_DATABRICKS_PROFILE"] = self.profile
        return environment


def resolve_antigravity_credentials() -> AntigravityCredentials | None:
    """Resolve the Gemini default, legacy setup key, then ambient credentials.

    A configured but invalid provider raises instead of falling back to another
    endpoint or identity. None leaves agy's existing OAuth/ADC behavior intact.
    """
    config = load_config()
    provider = default_provider_for_harness(config, "antigravity-native")
    if provider is not None:
        if provider.kind == DATABRICKS_KIND and provider.native_gemini:
            source = databricks_token_source(provider.profile or "")
            return AntigravityCredentials(
                "triune-adapter-pending", source.workspace_url, profile=provider.profile
            )
        family = provider.family(GEMINI_FAMILY)
        key = (family.api_key or "").strip() if family is not None else ""
        if family is None or not key:
            raise TriuneError(
                "The selected Gemini provider has no usable API key.",
                code=ErrorCode.INVALID_INPUT,
            )
        base_url = family.base_url
        # Older key entries store Google's OpenAI model-listing URL.
        if provider.kind == KEY_KIND and base_url.rstrip("/") == (
            GEMINI_API_BASE_URL + "/v1beta/openai"
        ):
            base_url = GEMINI_API_BASE_URL
        return AntigravityCredentials(
            api_key=key,
            base_url=validate_gemini_base_url(base_url),
            model=family.default_model,
        )

    legacy_ref = antigravity_api_key_ref(config)
    if legacy_ref is not None:
        key = resolve_secret(legacy_ref).strip()
        base_url = GEMINI_API_BASE_URL
        # An adopted ambient key keeps its companion endpoint.
        if legacy_ref in {"env:GEMINI_API_KEY", "env:TRIUNE_GEMINI_API_KEY"}:
            endpoint = getenv_nonempty_with_triune_prefix(GEMINI_BASE_URL_ENV)
            if endpoint is not None:
                base_url = validate_gemini_base_url(endpoint[1])
        if not key:
            raise TriuneError(
                "The configured Gemini API key is empty.", code=ErrorCode.INVALID_INPUT
            )
        return AntigravityCredentials(key, base_url)

    key_env = getenv_nonempty_with_triune_prefix("GEMINI_API_KEY")
    if key_env is None:
        return None
    endpoint = getenv_nonempty_with_triune_prefix(GEMINI_BASE_URL_ENV)
    return AntigravityCredentials(
        key_env[1].strip(),
        validate_gemini_base_url(endpoint[1]) if endpoint is not None else GEMINI_API_BASE_URL,
    )


def antigravity_credentials_ready() -> bool:
    """Resolve configured credentials, otherwise use agy login detection."""
    from triune.onboarding.gemini_auth import gemini_login_detected

    try:
        return resolve_antigravity_credentials() is not None or gemini_login_detected()
    except (TriuneError, OSError, ValueError):
        return False
