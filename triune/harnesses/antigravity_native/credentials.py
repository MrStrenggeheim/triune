# Modified for Triune.
"""Resolve setup credentials for the native agy process."""

from dataclasses import dataclass, field

from triune.errors import ErrorCode, TriuneError
from triune.onboarding.antigravity_auth import antigravity_api_key_ref
from triune.onboarding.gemini_gateway import (
    GEMINI_API_BASE_URL,
    GEMINI_BASE_URL_ENV,
    validate_gemini_base_url,
)
from triune.onboarding.provider_config import (
    GEMINI_FAMILY,
    KEY_KIND,
    default_provider_for_harness,
    load_config,
    resolve_secret,
)
from triune.util.env_credentials import getenv_nonempty_with_triune_prefix


@dataclass(frozen=True)
class AntigravityCredentials:
    """A credential and its endpoint resolved together for one launch."""

    api_key: str = field(repr=False)
    base_url: str
    model: str | None = None

    def environment(self) -> dict[str, str]:
        """Return the environment consumed by agy's Gemini API route."""
        return {"GEMINI_API_KEY": self.api_key, GEMINI_BASE_URL_ENV: self.base_url}


def resolve_antigravity_credentials() -> AntigravityCredentials | None:
    """Resolve the Gemini default, legacy setup key, then ambient credentials.

    A configured but invalid provider raises instead of falling back to another
    endpoint or identity. None leaves agy's existing OAuth/ADC behavior intact.
    """
    config = load_config()
    provider = default_provider_for_harness(config, "antigravity-native")
    if provider is not None:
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
