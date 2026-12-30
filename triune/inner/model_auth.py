# Modified for Triune.
"""Errors surfaced when a trusted provider credential needs renewal."""

PROVIDER_AUTH_REQUIRED = "PROVIDER_AUTH_REQUIRED"


class ProviderAuthRequired(RuntimeError):
    """A trusted provider credential is missing, expired, or malformed."""

    code = PROVIDER_AUTH_REQUIRED
    title = "Provider authentication required"
    cause = "The selected provider credential is missing or expired."
    remediation = "Check your provider credentials and retry."
