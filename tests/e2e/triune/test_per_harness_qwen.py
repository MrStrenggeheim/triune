# Modified for Triune.
"""Run the real Qwen ACP client through a local Chat Completions provider."""

from __future__ import annotations

import subprocess
from pathlib import Path

import pytest

from tests.e2e._harness_probes import cli_unavailable_reason
from tests.e2e.triune.conftest import configure_mock_llm

# Model + harness are hardcoded because the test name advertises
# "qwen harness".
_MODEL = "qwen-plus"
_HARNESS = "qwen"
_PROMPT = "say hi in 5 words"

# Minimum assistant-text length. Anything longer than "hi" proves
# the turn produced a real model reply rather than an empty
# response or a pure error banner.
_MIN_ASSISTANT_CHARS = 4

# Subprocess timeout. Qwen ACP mode spawns its own subprocess;
# 120s should be enough for init + first turn.
_RUN_TIMEOUT_SEC = 120

_pytest_qwen_unavailable = cli_unavailable_reason("qwen")
pytestmark = pytest.mark.skipif(
    _pytest_qwen_unavailable is not None,
    reason=(
        "qwen harness e2e requires a runnable 'qwen' CLI; "
        f"{_pytest_qwen_unavailable}. Install/fix Qwen to run this test."
    ),
)


def test_per_harness_qwen_one_shot(
    triune_repo_root: Path,
    triune_python: Path,
    mock_credentials_env: dict[str, str],
    mock_llm_server_url: str,
    tmp_path: Path,
) -> None:
    """
    ``triune run hello_world.yaml --harness qwen -p <prompt>``
    exits 0 and emits a non-trivial assistant reply.

    :param triune_python: Interpreter with triune
        installed and importable.
    :param triune_repo_root: Cwd for the subprocess so the
        YAML spec and example tool modules resolve on sys.path.
    """
    yaml_path = triune_repo_root / "tests" / "resources" / "examples" / "hello_world.yaml"

    config_home = tmp_path / "config"
    config_home.mkdir()
    (config_home / "config.yaml").write_text(
        "providers:\n  qwen-test:\n    kind: key\n    default: [openai]\n"
        "    openai:\n      api_key: mock-key\n      wire_api: chat\n"
        f"      base_url: {mock_llm_server_url}/v1\n      models: {{default: {_MODEL}}}\n"
    )
    marker = "QWEN_TEST_REPLY"
    configure_mock_llm(mock_llm_server_url, [{"text": marker}], key=_MODEL)
    result = subprocess.run(
        [
            str(triune_python),
            "-m",
            "triune",
            "run",
            str(yaml_path),
            "--model",
            _MODEL,
            "--harness",
            _HARNESS,
            "-p",
            _PROMPT,
            "--no-log",
            "--no-session",
        ],
        env={
            **mock_credentials_env,
            "TRIUNE_CONFIG_HOME": str(config_home),
            "HOME": str(tmp_path),
        },
        cwd=str(triune_repo_root),
        capture_output=True,
        text=True,
        timeout=_RUN_TIMEOUT_SEC,
    )

    assert result.returncode == 0, result.stderr
    assert not result.stderr.strip(), result.stderr
    assert marker in result.stdout, result.stdout
    assert len(result.stdout.strip()) >= _MIN_ASSISTANT_CHARS
