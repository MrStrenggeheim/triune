# Modified for Triune.
"""Encode and decode OS-environment configuration passed to harness subprocesses."""

from typing import Any, cast

from pydantic import TypeAdapter

from triune.inner.datamodel import OSEnvSandboxSpec, OSEnvSpec

_SANDBOX_ADAPTER = TypeAdapter(OSEnvSandboxSpec)
_OS_ENV_ADAPTER = TypeAdapter(OSEnvSpec)


def encode_os_env_spec(value: OSEnvSpec) -> dict[str, Any]:
    """Encode an OS environment, including nested bindings, for JSON transport."""
    return cast(dict[str, Any], _OS_ENV_ADAPTER.dump_python(value, mode="json"))


def encode_sandbox_spec(value: OSEnvSandboxSpec) -> dict[str, Any]:
    """Encode nested sandbox bindings as JSON-safe values."""
    return cast(dict[str, Any], _SANDBOX_ADAPTER.dump_python(value, mode="json"))


def decode_sandbox_spec(value: object) -> OSEnvSandboxSpec:
    """Restore a sandbox from its JSON-safe representation.

    This is the normalized runtime representation, not the agent YAML schema.
    Decode nested credential entries and sources so
    sandbox startup can resolve credentials using their typed attributes.
    Fields are validated during decoding, before sandbox initialization.
    """
    if isinstance(value, dict):
        policy = value.get("credential_proxy")
        if isinstance(policy, dict) and policy.keys() - {"entries"}:
            raise ValueError("Unsupported credential_proxy fields. Configure host entries.")
    return _SANDBOX_ADAPTER.validate_python(value)
