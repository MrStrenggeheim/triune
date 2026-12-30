# Modified for Triune.
"""CLI e2e: Pi must enable thinking for reasoning-capable gateway models.

Drives the reported user journey through the *real* ``triune pi`` CLI under a
pseudo-TTY (pexpect), rendering the TUI with ``pyte``:

1. Configure a local chat endpoint and seed the catalog for the available models.
2. Launch a pi-native session (``triune pi``) and read the footer for the
   Claude model Pi boots with (the control).
3. ``/model`` -> pick the GPT model -> read the footer; repeat for Gemini.

Pi's status footer renders ``<model> • <level>`` (for example ``• medium`` or
``• thinking off``) only for ``models.json`` entries flagged ``reasoning:
true``; a non-reasoning model shows just ``<model>`` with no bullet. The test
asserts the GPT and Gemini footers carry the indicator like Claude's, guarding
the contract that every reasoning-capable gateway model offers thinking
whatever its vendor.

The footer indicator is the thinking surface available on every Pi build this
suite runs against: the ``/thinking`` slash command only exists in newer Pi,
while the footer reflects ``model.reasoning`` with no picker, model request, or
network round-trip.
"""

from __future__ import annotations

import contextlib
import json
import os
import re
import signal
import subprocess
import sys
import time
from collections.abc import Callable
from pathlib import Path
from typing import Any

import pytest

from tests.e2e._harness_probes import cli_unavailable_reason

pexpect = pytest.importorskip("pexpect")
pyte = pytest.importorskip("pyte")

pytestmark = [
    pytest.mark.skipif(
        sys.platform != "linux",
        reason="pi-native thinking e2e seeds the Linux XDG catalog cache.",
    ),
    pytest.mark.skipif(
        (_reason := cli_unavailable_reason("pi")) is not None,
        reason=f"pi-native thinking e2e requires a runnable 'pi' CLI; {_reason}.",
    ),
    pytest.mark.timeout(900),
]

_REPO_ROOT = Path(__file__).resolve().parents[2]
_LAUNCH_TIMEOUT = 180
_SCREEN_COLS, _SCREEN_ROWS = 140, 40

CLAUDE_MODEL = "claude-sonnet-4-6"
GPT_MODEL = "gpt-5.4"
GEMINI_MODEL = "gemini-3-flash"
DEEPSEEK_MODEL = "deepseek-v4"

# Thinking levels Pi can render after the footer's bullet. Any of them (even
# "thinking off") means Pi treats the model as reasoning-capable.
PI_FOOTER_LEVELS: frozenset[str] = frozenset(
    {"thinking off", "minimal", "low", "medium", "high", "xhigh", "max"}
)


def write_fake_home(home: Path, endpoint: str) -> None:
    """Use a translating gateway with a shortlist and synthetic reasoning metadata."""
    from triune.onboarding import providers as catalog_providers

    config_home = home / ".triune"
    config_home.mkdir()
    models = {
        "default": CLAUDE_MODEL,
        "balanced": GPT_MODEL,
        "quality": GEMINI_MODEL,
        "fast": DEEPSEEK_MODEL,
    }
    provider = {
        "kind": "gateway",
        "default": True,
        "openai": {
            "base_url": f"{endpoint}/v1",
            "api_key": "mock-key",
            "wire_api": "chat",
            "models": models,
        },
    }
    (config_home / "config.yaml").write_text(json.dumps({"providers": {"local": provider}}))

    def row(reasoning: bool) -> dict[str, Any]:
        return {
            "mode": "chat",
            "capabilities": {"function_calling": True, "reasoning": reasoning, "vision": True},
            "context_window": {"max_input": 200000, "max_output": 8192},
        }

    root = home / ".cache" / "triune" / "model-catalog"
    root.mkdir(parents=True)
    for name in ("openai", "anthropic", "gemini", "deepseek", "openrouter"):
        catalog = {"schema_version": 1, "models": {model: row(True) for model in models.values()}}
        (root / f"{name}.json").write_text(
            json.dumps(
                {
                    "cache_schema_version": 1,
                    "catalog_schema_version": 1,
                    "source_url": catalog_providers._catalog_source_url(name),
                    "fetched_at": time.time(),
                    "catalog": catalog,
                }
            )
        )


def cli_env(home: Path) -> dict[str, str]:
    """Environment for ``triune pi`` so the spawned runner uses *home*."""
    env = {
        **os.environ,
        "HOME": str(home),
        "TRIUNE_CONFIG_HOME": str(home / ".triune"),
        "TRIUNE_SKIP_ONBOARD": "1",
        "PYTHONPATH": os.pathsep.join(
            str(p)
            for p in (
                _REPO_ROOT,
                _REPO_ROOT / "sdks" / "python-client",
                _REPO_ROOT / "sdks" / "ui",
            )
        ),
        "TERM": "xterm-256color",
        "PROMPT_TOOLKIT_NO_CPR": "1",
        "PI_OFFLINE": "1",
        "TRIUNE_DATA_DIR": str(home / ".triune"),
    }
    # Read the isolated, pre-seeded catalog cache.
    for key in (
        "TRIUNE_CONFIG",
        "TRIUNE_DISABLE_CATALOG_LOOKUP",
        "XDG_CACHE_HOME",
        "ANTHROPIC_API_KEY",
        "OPENAI_API_KEY",
    ):
        env.pop(key, None)
    return env


def triune_bin() -> Path:
    path = Path(sys.executable).parent / "triune"
    assert path.exists(), f"triune CLI not found at {path}"
    return path


def stop_local_server(env: dict[str, str]) -> None:
    """Stop the auto-spawned managed server and the local host daemon."""
    triune = Path(sys.executable).parent / "triune"
    if triune.exists():
        with contextlib.suppress(Exception):
            subprocess.run(
                [str(triune), "server", "stop"], env=env, capture_output=True, timeout=60
            )


class PiTui:
    """Render the ``triune pi`` PTY stream and wait for screen states."""

    def __init__(self, process: Any) -> None:
        self.process = process
        self.screen = pyte.Screen(_SCREEN_COLS, _SCREEN_ROWS)
        # tmux sends private status queries unsupported by pyte; only render output.
        self.screen.report_device_status = lambda *_args, **_kwargs: None
        self.stream = pyte.Stream(self.screen)

    def _pump(self) -> None:
        try:
            chunk = self.process.read_nonblocking(65536, timeout=0.2)
        except pexpect.TIMEOUT:
            return
        self.stream.feed(chunk)

    def text(self) -> str:
        return "\n".join(self.screen.display)

    def wait_for(self, predicate: Callable[[str], bool], *, timeout: float, what: str) -> str:
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            try:
                self._pump()
            except pexpect.EOF:
                pytest.fail(f"triune pi exited before {what}:\n{self.text()}")
            rendered = self.text()
            if predicate(rendered):
                return rendered
        pytest.fail(f"Pi did not show {what} within {timeout:.0f}s:\n{self.text()}")

    def send(self, text: str) -> None:
        self.process.send(text)


def _footer_shows(model: str) -> Callable[[str], bool]:
    pattern = re.compile(r"\(triune(?:-[a-z]+)?\)\s+" + re.escape(model))
    return lambda text: pattern.search(text) is not None


def footer_thinking_level(text: str, model: str) -> str | None:
    """Return the thinking level Pi's footer advertises for *model*, or None.

    Pi renders ``<model> • <level>`` only for reasoning-capable models; a
    non-reasoning model shows ``<model>`` with no bullet, so None means Pi
    believes the model cannot think.
    """
    match = re.search(re.escape(model) + r"[ \t]*•[ \t]*(thinking off|[a-z]+)", text)
    if match and match.group(1) in PI_FOOTER_LEVELS:
        return match.group(1)
    return None


def select_model(tui: PiTui, model: str) -> None:
    """``/model`` -> filter to *model* -> Enter; wait for the footer to switch."""
    tui.send("/model\r")
    tui.wait_for(lambda text: "Enter to select" in text, timeout=30, what="the model picker")
    tui.send(model)
    tui.wait_for(
        lambda text: model in text and DEEPSEEK_MODEL not in text,
        timeout=30,
        what=f"the picker to narrow to {model}",
    )
    tui.send("\r")
    tui.wait_for(_footer_shows(model), timeout=30, what=f"the footer naming {model}")
    time.sleep(1)


def read_footer_thinking(tui: PiTui, model: str, *, settle: float = 8.0) -> str | None:
    """Return the thinking level Pi's footer advertises for *model*.

    Polls briefly so a reasoning-capable model's indicator has time to render,
    then returns None if the footer never shows one (the reported bug).
    """
    deadline = time.monotonic() + settle
    level: str | None = None
    while time.monotonic() < deadline:
        try:
            tui._pump()
        except pexpect.EOF:
            pytest.fail(f"triune pi exited while reading the footer for {model}:\n{tui.text()}")
        level = footer_thinking_level(tui.text(), model)
        if level is not None:
            return level
        time.sleep(0.2)
    return level


@pytest.fixture
def pi_home(tmp_path: Path, isolated_mock_llm_server_url: str) -> Path:
    home = tmp_path / "home"
    home.mkdir()
    write_fake_home(home, isolated_mock_llm_server_url)
    return home


def test_pi_native_gateway_reasoning_models_offer_thinking_levels(pi_home: Path) -> None:
    """GPT and Gemini gateway models must enable thinking like Claude does."""
    env = cli_env(pi_home)
    dump_dir = (
        Path(os.environ.get("TRIUNE_E2E_RECORD_DIR") or pi_home.parent) / "pi-thinking-screens"
    )
    dump_dir.mkdir(parents=True, exist_ok=True)

    child = pexpect.spawn(
        str(triune_bin()),
        ["pi", "--server", ""],  # auto-spawn a local server + runner
        cwd=str(_REPO_ROOT),
        env=env,
        encoding="utf-8",
        codec_errors="replace",
        dimensions=(_SCREEN_ROWS, _SCREEN_COLS),
        timeout=_LAUNCH_TIMEOUT,
    )
    tui = PiTui(child)
    thinking: dict[str, str | None] = {}
    try:
        tui.wait_for(_footer_shows(CLAUDE_MODEL), timeout=_LAUNCH_TIMEOUT, what="the Pi TUI")
        time.sleep(5)  # let the tmux attach settle before reading the footer

        thinking["claude"] = read_footer_thinking(tui, CLAUDE_MODEL)
        (dump_dir / "footer-claude.txt").write_text(tui.text())

        for name, model in (("gpt", GPT_MODEL), ("gemini", GEMINI_MODEL)):
            select_model(tui, model)
            thinking[name] = read_footer_thinking(tui, model)
            (dump_dir / f"footer-{name}.txt").write_text(tui.text())
    finally:
        with contextlib.suppress(Exception):
            child.kill(signal.SIGTERM)
        time.sleep(2)
        with contextlib.suppress(Exception):
            child.kill(signal.SIGKILL)
        stop_local_server(env)

    assert thinking["claude"] is not None, (
        f"control failed: Pi's footer showed no thinking indicator for {CLAUDE_MODEL}; "
        f"thinking looks disabled for every model, not just non-Claude ones. Screens: {dump_dir}"
    )
    disabled = sorted(name for name, level in thinking.items() if level is None)
    assert not disabled, (
        f"Pi shows thinking disabled for reasoning-capable gateway models {disabled}: "
        f"their footers lack the ' • <level>' indicator that {CLAUDE_MODEL} shows "
        f"('• {thinking['claude']}'). Screens: {dump_dir}"
    )
