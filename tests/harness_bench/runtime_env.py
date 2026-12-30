# Modified for Triune.
"""Explicit, family-specific provider settings for live bench processes."""

from __future__ import annotations

import os
from dataclasses import dataclass, field
from pathlib import Path

import yaml

from tests.harness_bench.profile import BenchProfile
from triune.onboarding.gemini_gateway import GEMINI_BASE_URL_ENV
from triune.onboarding.provider_config import (
    ANTHROPIC_FAMILY,
    OPENAI_FAMILY,
    load_providers,
    provider_family_for_harness,
    valid_setup_endpoint,
)

# The local server, runner and native host share these process settings.
# Provider routes, credentials and CLI login locations are selected separately.
_PROCESS_SETTINGS = (
    "PATH",
    "HOME",
    "USER",
    "SHELL",
    "LANG",
    "LC_ALL",
    "LC_CTYPE",
    "TERM",
    "TMPDIR",
    "TEMP",
    "TMP",
    "SYSTEMROOT",
    "WINDIR",
    "USERPROFILE",
    "APPDATA",
    "LOCALAPPDATA",
    "PATHEXT",
    "COMSPEC",
    "XDG_CONFIG_HOME",
    "XDG_DATA_HOME",
    "XDG_CACHE_HOME",
    "XDG_RUNTIME_DIR",
    "SSL_CERT_FILE",
    "SSL_CERT_DIR",
    "NODE_EXTRA_CA_CERTS",
    "TRIUNE_DATA_DIR",
    "TRIUNE_HARNESS_TMP_PARENT",
    "TRIUNE_DISABLE_KEYRING",
    "TRIUNE_DISABLE_CATALOG_LOOKUP",
    "TRIUNE_SKIP_WEB_UI",
    "TRIUNE_AUTH_ENABLED",
    "TRIUNE_AUTH_PROVIDER",
    "TRIUNE_AUTH_HEADER",
    "TRIUNE_AUTH_HEADER_STRIP_PREFIX",
    "TRIUNE_OIDC_ISSUER",
    "TRIUNE_LOCAL_SINGLE_USER",
)

_NATIVE_SETTINGS = {
    "antigravity-native": (
        "GEMINI_API_KEY",
        GEMINI_BASE_URL_ENV,
        "TRIUNE_GEMINI_API_KEY",
        f"TRIUNE_{GEMINI_BASE_URL_ENV}",
    ),
    "cursor-native": ("CURSOR_API_KEY",),
    "kimi-native": ("KIMI_CODE_HOME",),
    "pi-native": ("PI_CODING_AGENT_DIR",),
    "qwen-native": ("OPENAI_MODEL",),
}


def _family(profile: BenchProfile) -> str:
    if profile.harness in ("pi", "pi-native"):
        # Match the runtime's mixed-provider choice for an explicit Pi model.
        return ANTHROPIC_FAMILY if "claude" in profile.model.lower() else OPENAI_FAMILY
    return provider_family_for_harness(profile.harness) or OPENAI_FAMILY


def bench_creds_skip_reason(profile: BenchProfile, *, require_gateway: bool = True) -> str | None:
    """Check only the endpoint and key for this harness's API family."""
    if not require_gateway:
        return None
    prefix = _family(profile).upper()
    required = (f"{prefix}_BASE_URL", f"{prefix}_API_KEY")
    if any(not os.environ.get(name, "").strip() for name in required):
        return f"{profile.harness} needs both {required[0]} and {required[1]}"
    if not valid_setup_endpoint(os.environ[required[0]]):
        return f"{profile.harness} needs a valid API root in {required[0]}"
    return None


@dataclass(frozen=True)
class BenchRuntimeEnv:
    """Keep actual credentials in the child environment, outside the agent bundle."""

    base_env: dict[str, str] = field(repr=False)
    provider_config: dict[str, object]

    def write_provider_config(self, root: Path) -> Path:
        """Isolate the server and runner from user defaults using environment references."""
        home = root / "triune-config"
        home.mkdir(mode=0o700, exist_ok=True)
        (home / "config.yaml").write_text(yaml.safe_dump(self.provider_config), encoding="utf-8")
        return home

    def sdk_env(self, profile: BenchProfile) -> dict[str, str]:
        """Use the production provider adapter for each supported SDK transport."""
        from triune.runtime.workflow import AgentHarnessType, configure_agent_harness_with_provider

        env = {f"{profile.env_prefix}MODEL": profile.model}
        harnesses: dict[str, AgentHarnessType] = {
            "openai-agents": "openai-agents-sdk",
            "claude-sdk": "claude-sdk",
            "codex": "codex",
            "pi": "pi",
            "qwen": "qwen",
        }
        if harness_type := harnesses.get(profile.harness):
            # The SDK adapter expands references in this process, unlike the server.
            prefix = _family(profile).upper()
            for name in (f"{prefix}_BASE_URL", f"{prefix}_API_KEY"):
                if name not in self.base_env or os.environ.get(name) != self.base_env[name]:
                    raise OSError(f"{name} missing or changed since benchmark setup")
            provider = load_providers(self.provider_config)["bench"]
            configure_agent_harness_with_provider(env, provider, harness_type=harness_type)
        return env


def resolve_bench_env(*profiles: BenchProfile, require_gateway: bool = True) -> BenchRuntimeEnv:
    """Validate selected routes and prepare config without persisting keys or URLs."""
    provider: dict[str, object] = {"kind": "key", "default": True}
    settings = set(_PROCESS_SETTINGS)
    if not require_gateway:
        settings.add("TRIUNE_CONFIG_HOME")
    for profile in profiles:
        if not require_gateway:
            settings.update(_NATIVE_SETTINGS.get(profile.harness, ()))
            if profile.harness not in ("pi-native", "qwen-native"):
                continue
        reason = bench_creds_skip_reason(profile)
        if reason:
            if require_gateway:
                raise OSError(reason)
            continue
        family = _family(profile)
        prefix = family.upper()
        settings.update((f"{prefix}_BASE_URL", f"{prefix}_API_KEY"))
        if require_gateway:
            provider[family] = {
                "base_url": f"${prefix}_BASE_URL",
                "api_key_ref": f"env:{prefix}_API_KEY",
            }
    config: dict[str, object] = {"providers": {"bench": provider}} if require_gateway else {}
    base_env = {name: os.environ[name] for name in settings if name in os.environ}
    base_env["TRIUNE_DISABLE_TELEMETRY"] = "1"
    return BenchRuntimeEnv(base_env=base_env, provider_config=config)
