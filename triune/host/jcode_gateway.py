# Modified for Triune.
"""Configure an explicit OpenAI-compatible provider in a private Jcode home."""

from __future__ import annotations

import hashlib
import json
import os
import tempfile
from pathlib import Path

_JCODE_HOME_ENV = "JCODE_HOME"
_JCODE_RUNTIME_DIR_ENV = "JCODE_RUNTIME_DIR"

# Jcode reuses its daemon for repeated launches of one session and endpoint.
_JCODE_RUN_DIR_BASE = "triune-jcode-run"


def _session_jcode_home(session_id: str | None, base_url: str) -> Path:
    """Scope the private daemon directory by server mount, session and destination."""
    base = os.environ.get("TRIUNE_HARNESS_TMP_PARENT") or tempfile.gettempdir()
    root = Path(base) / _JCODE_RUN_DIR_BASE
    # Hash untrusted IDs rather than interpolating them into filesystem paths.
    scope = (os.environ.get("RUNNER_SERVER_URL"), session_id or f"proc-{os.getpid()}", base_url)
    home = root / hashlib.sha256(json.dumps(scope).encode()).hexdigest()[:32]
    for directory in (root, home, home / "run"):
        directory.mkdir(mode=0o700, parents=True, exist_ok=True)
        if directory.is_symlink():
            raise OSError("Jcode private directory cannot be a symbolic link")
        directory.chmod(0o700)
    return home


def _write_session_config(
    jcode_home: Path,
    *,
    base_url: str,
    model: str,
    provider_id: str,
    credential_env_var: str,
    models: tuple[str, ...] = (),
) -> None:
    """Pin the endpoint and key variable name without persisting the key."""
    # json.dumps emits a valid TOML basic string (escapes " and \\), so an interpolated
    # value can't corrupt the file or inject keys even if its source ever loosens.
    q = json.dumps
    content = (
        "[provider]\n"
        f"default_provider = {q(provider_id)}\n"
        f"default_model = {q(model)}\n\n"
        f"[providers.{q(provider_id)}]\n"
        f"type = {q('openai-compatible')}\n"
        f"base_url = {q(base_url)}\n"
        f"auth = {q('bearer')}\n"
        f"api_key_env = {q(credential_env_var)}\n"
        f"default_model = {q(model)}\n"
        "requires_api_key = true\n\n"
    )
    for model_id in models or (model,):
        content += f"[[providers.{q(provider_id)}.models]]\nid = {q(model_id)}\n"
    # Each launch gets a private staging file, including concurrent respawns.
    fd, temporary = tempfile.mkstemp(dir=jcode_home)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as stream:
            stream.write(content)
        os.replace(temporary, jcode_home / "config.toml")
    finally:
        Path(temporary).unlink(missing_ok=True)


def configured_jcode_gateway_env(
    *,
    base_url: str,
    api_key: str,
    model: str,
    models: tuple[str, ...] = (),
    session_id: str | None = None,
) -> dict[str, str]:
    """Install the selected gateway in this session's private Jcode home."""
    home = _session_jcode_home(session_id, base_url)
    runtime_dir = home / "run"
    key_env = "TRIUNE_JCODE_GATEWAY_KEY"
    _write_session_config(
        home,
        base_url=base_url,
        model=model,
        provider_id="triune",
        credential_env_var=key_env,
        models=models,
    )
    return {key_env: api_key, _JCODE_HOME_ENV: str(home), _JCODE_RUNTIME_DIR_ENV: str(runtime_dir)}
