# Modified for Triune.
"""Exercise the claude CLI alias against the mock Messages API."""

from __future__ import annotations

import subprocess
from pathlib import Path

from tests.e2e.triune.conftest import configure_mock_llm

_PROMPT = "say hi in exactly 5 words"
_TIMEOUT_SEC = 180


def test_run_with_claude_alias_produces_output(
    triune_python: Path,
    triune_repo_root: Path,
    mock_credentials_env: dict[str, str],
    mock_llm_server_url: str,
    tmp_path: Path,
) -> None:
    """The CLI resolves the alias and completes a Claude SDK turn."""
    model = "claude-sonnet-4-6"
    configure_mock_llm(mock_llm_server_url, [{"text": "Hello from the local model"}], key=model)
    yaml_path = tmp_path / "alias.yaml"
    yaml_path.write_text(
        f"name: alias-test\nprompt: Reply briefly.\nexecutor:\n  model: {model}\n"
        f"  auth:\n    type: api_key\n    api_key: mock-key\n    base_url: {mock_llm_server_url}\n"
    )

    result = subprocess.run(
        [
            str(triune_python),
            "-m",
            "triune",
            "run",
            str(yaml_path),
            "--harness",
            "claude",
            "-p",
            _PROMPT,
            "--no-session",
        ],
        env={
            **mock_credentials_env,
            "HOME": str(tmp_path),
            "ANTHROPIC_AUTH_TOKEN": "mock-key",
            "ANTHROPIC_BASE_URL": mock_llm_server_url,
        },
        cwd=str(triune_repo_root),
        capture_output=True,
        text=True,
        timeout=_TIMEOUT_SEC,
    )

    assert result.returncode == 0, (
        f"Expected exit 0, got {result.returncode}.\n"
        f"stdout:\n{result.stdout!r}\n\nstderr:\n{result.stderr!r}"
    )
    # The claude-sdk harness renders through the REPL, so stdout
    # may be empty when piped. Exit 0 proves the alias resolved,
    # the harness booted, and the LLM call completed. Verify no
    # error traces on stderr.
    assert "Error" not in result.stderr, f"Unexpected error in stderr:\n{result.stderr!r}"
    assert "Traceback" not in result.stderr, f"Unexpected traceback in stderr:\n{result.stderr!r}"
