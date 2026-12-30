# Modified for Triune; inherited notices remain applicable.
"""Non-interactive credential-write core for UI-driven harness auth.

The web UI's "Add a credential" flow (Setup From the UI, M3) needs to write a
provider credential onto a connected host without the interactive
``triune setup`` wizard. This module is the shared, prompt-free core the host
daemon's ``host.store_secret`` handler calls — and which the CLI wizard can
call too — mirroring how M1 extracted :func:`try_install_harness_cli` as the
non-interactive install core.

It does exactly what the wizard's "add a key / gateway" path does, minus the
prompts: store the secret (OS keychain, else ``~/.triune/secrets.json``),
write a ``providers:`` entry referencing it by ``keychain:<name>`` (never the
raw key), and — for the first provider on a family — make it the default. The
raw secret never lands in ``config.yaml``; it lives only in the secret store.

Scope is deliberately narrow (the v1 UI-auth surface): the ``anthropic`` /
``openai`` families served by ``key`` and ``gateway`` providers, which back the
Claude / Codex / Pi harnesses. Subscription and Bedrock kinds are
out of scope here — they are either CLI-login-bound or configured elsewhere.
"""

from __future__ import annotations

import logging
import os
from collections.abc import Callable, Iterator
from contextlib import contextmanager
from copy import deepcopy
from pathlib import Path
from typing import Literal, NamedTuple
from uuid import uuid4

import yaml
from filelock import FileLock

from triune.errors import ErrorCode, TriuneError
from triune.onboarding.ambient import _ENV_KEY_FAMILY, DetectedProvider
from triune.onboarding.configure_models import (
    build_gateway_provider_entry,
    build_key_provider_entry,
    default_base_url_for_family,
)
from triune.onboarding.detected import (
    DISMISSED_DETECTIONS_KEY,
    dismissed_detection_names,
    synthesize_detected_entries,
)
from triune.onboarding.provider_config import (
    ANTHROPIC_FAMILY,
    OPENAI_FAMILY,
    _config_path,
    load_setup_config,
    setup_provider_settings,
)
from triune.onboarding.providers import PROVIDER_ENV_VARS
from triune.util.env_credentials import env_names_with_triune_prefix

_logger = logging.getLogger(__name__)

# The families the UI auth surface can write. Keeping this explicit (rather
# than accepting any string) means a malformed/spoofed frame can't drive the
# credential writer for a family this flow doesn't support.
_SUPPORTED_FAMILIES: frozenset[str] = frozenset({ANTHROPIC_FAMILY, OPENAI_FAMILY})

CredentialKind = Literal["key", "gateway"]


class StoreCredentialResult(NamedTuple):
    """Outcome of :func:`store_harness_credential`.

    :param stored: Whether the credential was written (secret + provider entry).
    :param provider_name: The ``providers:`` entry name written, or ``None`` on
        failure. Never the secret — only the entry name (e.g. ``"anthropic"``).
    :param reason: Human-readable failure reason when ``stored`` is False;
        ``None`` on success. Never contains the secret value.
    """

    stored: bool
    provider_name: str | None
    reason: str | None


@contextmanager
def setup_config_lock(path: Path) -> Iterator[None]:
    """Serialize setup with other setup writers and cloud configuration imports."""
    try:
        path.parent.mkdir(parents=True, exist_ok=True)
        with FileLock(str(path) + ".import.lock", timeout=5, mode=0o600):
            yield
    except Exception:
        # YAML and keyring errors can contain the submitted credential.
        raise TriuneError(
            "Could not save credentials. Check the credential store and provider defaults.",
            code=ErrorCode.INVALID_INPUT,
        ) from None


def setup_secret_slot(name: str, config: dict[str, object]) -> str:
    """Never rebind a live reference, even during a failed or interrupted save."""
    from triune.onboarding import secrets

    # A keyring may be locked or only intermittently available. Never assume
    # a predictable slot is unused across both the keyring and its file backend.
    if (
        secrets.active_backend() == secrets.KEYRING_BACKEND
        or secrets.load_secret(name) is not None
        or f"keychain:{name}" in yaml.safe_dump(config, allow_unicode=True)
    ):
        return f"{name}-{uuid4().hex}"
    return name


def commit_setup_settings(
    path: Path,
    config: dict[str, object],
    settings: dict[str, object],
    *,
    slot: str | None,
    secret: str | None,
    save: Callable[[dict[str, object]], None] | None,
) -> None:
    """Commit under setup_config_lock, cleaning up only a newly allocated slot."""
    from triune.onboarding import secrets

    payload = yaml.safe_dump({**config, **settings}, sort_keys=True).encode()
    try:
        if slot is not None and secret is not None:
            secrets.store_secret(slot, secret.strip())
        if load_setup_config(path) != config:
            raise ValueError("Configuration changed during setup.")
        if save is None:
            from triune.configuration_commands import _write_private

            _write_private(path.resolve(), payload)
        else:
            # Keep the CLI's existing atomic writer and legacy harness migration.
            save(settings)
    except Exception:
        if slot is not None:
            try:
                secrets.delete_secret(slot)
            except Exception:
                _logger.warning("Could not remove the unused setup credential.")
        raise


def save_setup_provider(
    name: str,
    entry: dict[str, object],
    *,
    secret: str | None = None,
    detection: str | None = None,
    replace_subscriptions: tuple[str, ...] = (),
    expected_providers: object = None,
    path: Path | None = None,
    save: Callable[[dict[str, object]], None] | None = None,
) -> list[str]:
    """Commit a validated provider and its defaults together under the user config lock."""
    path = path or Path(_config_path())
    with setup_config_lock(path):
        config = load_setup_config(path)
        if expected_providers is not None and config.get("providers", {}) != expected_providers:
            raise ValueError("Providers changed while setup was open.")
        slot = None
        if secret is not None:
            if not secret.strip():
                raise ValueError("Empty provider credential.")
            slot = setup_secret_slot(name, config)
            entry = deepcopy(entry)
            bound = False
            for family in entry.values():
                if isinstance(family, dict) and family.get("api_key_ref") == f"keychain:{name}":
                    family["api_key_ref"] = f"keychain:{slot}"
                    bound = True
            if not bound:
                raise ValueError("Missing credential reference.")
        settings, defaults = setup_provider_settings(
            config, name, entry, replace_subscriptions=replace_subscriptions
        )
        if detection is not None:
            dismissed = dismissed_detection_names(config)
            if detection in dismissed:
                settings[DISMISSED_DETECTIONS_KEY] = sorted(dismissed - {detection})

        commit_setup_settings(path, config, settings, slot=slot, secret=secret, save=save)
        return defaults


def acp_api_key(harness: str) -> str | None:
    """Resolve a builtin ACP row's dedicated host secret."""
    from triune.onboarding.secrets import load_secret

    try:
        return load_secret(f"harness-{harness}")
    except (TriuneError, OSError, ValueError) as exc:
        _logger.warning("ACP credential unavailable for %s (%s)", harness, type(exc).__name__)
        return None


def store_acp_key(harness: str, kind: str, value: str | None) -> StoreCredentialResult:
    """Write the vendor credential without changing shared provider defaults."""
    from triune.onboarding.secrets import store_secret

    if kind != "key" or not value or not value.strip():
        return StoreCredentialResult(False, None, "Enter a non-empty API key.")
    try:
        store_secret(f"harness-{harness}", value.strip())
    except Exception:
        return StoreCredentialResult(False, None, "Could not save the API key on this host.")
    return StoreCredentialResult(True, None, None)


def store_harness_credential(
    *,
    family: str,
    kind: CredentialKind,
    secret: str,
    base_url: str | None = None,
    default_model: str | None = None,
    wire_api: str | None = None,
) -> StoreCredentialResult:
    """Write a provider credential for a harness family, non-interactively.

    Stores *secret* in the secret store under a family-derived name, then writes
    a ``providers:`` entry (``key`` or ``gateway``) referencing it as
    ``keychain:<name>`` — never the raw secret — and makes it the family default
    when no default is set yet. This is the prompt-free equivalent of the
    ``triune setup`` "add a key / gateway" path.

    The secret is passed by value and handed straight to the secret store; it is
    never logged, echoed, or written to ``config.yaml``.

    :param family: ``"anthropic"`` or ``"openai"`` (the v1 UI-auth families).
    :param kind: ``"key"`` (a vendor API key at the family's canonical endpoint)
        or ``"gateway"`` (an OpenAI/Anthropic-compatible proxy at *base_url*).
    :param secret: The API key / gateway token to store. Required and non-empty.
    :param base_url: Required for a gateway. Direct keys use the canonical endpoint.
    :param default_model: Optional family default model id to pin.
    :param wire_api: Optional OpenAI wire protocol (``"chat"`` / ``"responses"``)
        for the ``openai`` family; ignored for ``anthropic``.
    :returns: A :class:`StoreCredentialResult`.
    """
    if family not in _SUPPORTED_FAMILIES:
        return StoreCredentialResult(False, None, "Unsupported credential family.")
    if kind not in ("key", "gateway"):
        return StoreCredentialResult(False, None, "Choose an API key or gateway.")
    if not secret or not secret.strip():
        return StoreCredentialResult(False, None, "no credential provided")
    if (
        kind == "key"
        and base_url
        and base_url.strip().rstrip("/") != default_base_url_for_family(family).rstrip("/")
    ):
        return StoreCredentialResult(False, None, "Choose a gateway for a custom base_url.")
    if kind == "gateway":
        if not (base_url and base_url.strip()):
            return StoreCredentialResult(False, None, "a gateway requires a base_url")
        # Reject a non-http(s) base_url here rather than writing a malformed
        # provider entry that fails opaquely at the harness's first turn.
        if not base_url.strip().lower().startswith(("http://", "https://")):
            return StoreCredentialResult(
                False, None, "a gateway base_url must start with http:// or https://"
            )

    # Keep a stable provider name while rotating the credential independently.
    name = family if kind == "key" else f"{family}-gateway"
    api_key_ref = f"keychain:{name}"
    if kind == "key":
        entry = build_key_provider_entry(
            family=family,
            base_url=default_base_url_for_family(family),
            api_key_ref=api_key_ref,
            default_model=default_model,
            wire_api=wire_api,
        )
    else:
        entry = build_gateway_provider_entry(
            base_url=base_url.strip(),  # type: ignore[union-attr]  # validated above
            api_key_ref=api_key_ref,
            families=[family],
            wire_api=wire_api,
            models={family: default_model} if default_model else None,
        )

    try:
        save_setup_provider(name, entry, secret=secret)
    except Exception:
        return StoreCredentialResult(
            False, None, "Could not save the credential. Check providers and models in setup."
        )

    return StoreCredentialResult(True, name, None)


class DetectedCredential(NamedTuple):
    """A credential already present on the host, offered for one-click adopt.

    Carries only non-secret metadata — the source label (e.g. an env var name)
    and the family it serves — never the secret value itself.

    :param family: The family it serves, ``"anthropic"`` or ``"openai"``.
    :param source: A human-readable, non-secret source label, e.g.
        ``"$ANTHROPIC_API_KEY"`` (an env var) or ``"claude CLI login"``.
    :param env_var: The environment variable name when the source is an env
        key (so adopt can write ``api_key_ref: env:<VAR>`` without ever reading
        the value); ``None`` for non-env sources.
    """

    family: str
    source: str
    env_var: str | None


def _provider_for_env_key(family: str, env_var: str) -> str | None:
    """Match only the provider's own declared key, including its Triune prefix."""
    for name, key in PROVIDER_ENV_VARS.items():
        if _ENV_KEY_FAMILY.get(name) == family and env_var in env_names_with_triune_prefix(key):
            return name
    return None


def detect_adoptable_credentials() -> list[DetectedCredential]:
    """Return credentials already on the host the UI can offer to adopt.

    Wraps the existing ambient detection (:func:`ambient.detect_providers`),
    surfacing only the ``key``-kind env-var credentials for the v1 UI-auth
    families as non-secret descriptors. Never returns a secret value — only the
    source label + env var name, so the UI can offer "Use $ANTHROPIC_API_KEY"
    and adopt it by reference. Never raises (a detection failure yields an empty
    list rather than crashing the readiness/adopt path).
    """
    try:
        from triune.onboarding.ambient import detect_providers

        detected = detect_providers()
    except Exception:
        _logger.debug("Credential detection failed.")
        return []

    result: list[DetectedCredential] = []
    seen: set[tuple[str, str]] = set()
    for provider in detected:
        family = getattr(provider, "family", None)
        kind = getattr(provider, "kind", None)
        source = getattr(provider, "source", None)
        if (
            not isinstance(family, str)
            or family not in _SUPPORTED_FAMILIES
            or kind != "key"
            or not isinstance(source, str)
        ):
            continue
        # Only env-var sources are adoptable by reference (env:<VAR>); a CLI
        # login isn't a key the UI can point a provider entry at.
        env_var = source.lstrip("$") if source.startswith("$") else None
        if env_var is None or _provider_for_env_key(family, env_var) is None:
            continue
        key = (family, env_var)
        if key in seen:
            continue
        seen.add(key)
        result.append(DetectedCredential(family=family, source=source, env_var=env_var))
    return result


def adopt_env_credential(*, family: str, env_var: str) -> StoreCredentialResult:
    """Adopt an existing host env-var credential as a family key, by reference.

    Writes a ``key`` provider entry whose ``api_key_ref`` is ``env:<env_var>``
    — pointing at the credential the host already has, without ever reading its
    value. The reference form means the secret stays only in the environment;
    triune resolves it at run time.

    :param family: ``"anthropic"`` or ``"openai"``.
    :param env_var: The environment variable to reference, e.g.
        ``"ANTHROPIC_API_KEY"``. Must be present in the host's environment —
        adopting a var that isn't set would persist a provider entry that
        resolves to nothing at run time, so it's refused here.
    :returns: A :class:`StoreCredentialResult` (``provider_name`` is the entry).
    """
    if family not in _SUPPORTED_FAMILIES:
        return StoreCredentialResult(False, None, "Unsupported credential family.")
    env_var = env_var.strip() if env_var else ""
    if not env_var:
        return StoreCredentialResult(False, None, "no environment variable named")
    # Only adopt a var that's actually set on this host — otherwise the entry
    # would reference an empty credential and fail at the first turn. Test
    # PRESENCE ONLY (``in os.environ``, never reading the value) so the "never
    # reads the value" contract stays literally true; the caller (the daemon's
    # adopt handler) already restricts this to vars ambient detection surfaced,
    # which are meaningfully set. (This runs on the runner, so os.environ is the
    # host's environment.)
    name = _provider_for_env_key(family, env_var)
    if name is None:
        return StoreCredentialResult(False, None, "Choose a detected API key for this family.")
    if env_var not in os.environ:
        return StoreCredentialResult(False, None, f"{env_var} is not set on this host")
    # Use the same endpoint, protocol and model as ambient setup.
    detected = DetectedProvider(name=name, kind="key", family=family, source=f"${env_var}")
    try:
        entry = synthesize_detected_entries([detected]).get(name)
        if entry is None:
            return StoreCredentialResult(False, None, "Check the detected API endpoint.")
        save_setup_provider(name, entry, detection=name)
    except Exception:
        return StoreCredentialResult(False, None, "Could not adopt the key. Check triune setup.")
    return StoreCredentialResult(True, name, None)
