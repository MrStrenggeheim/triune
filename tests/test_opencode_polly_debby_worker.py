# Modified for Triune; inherited notices remain applicable.
"""Guards the OpenCode worker's presence in the shipped example agents.

Older clients can load polly by pruning sub-agents whose harness they do not recognize.
Keep the OpenCode worker in polly and leave debby free of that dependency.
"""

from __future__ import annotations

from pathlib import Path

from triune.spec import load

_REPO_ROOT = Path(__file__).resolve().parents[1]


def _sub_agents(bundle: str) -> dict[str, object]:
    spec = load(_REPO_ROOT / "examples" / bundle)
    return {sa.name: sa for sa in (getattr(spec, "sub_agents", None) or [])}


def _config(sub_agent: object) -> dict[str, object]:
    executor = getattr(sub_agent, "executor", None)
    config = getattr(executor, "config", None)
    if isinstance(config, dict):
        return config
    return {}


def test_polly_declares_opencode_worker() -> None:
    """polly declares its ``opencode`` worker on the ``opencode-native`` harness.

    Safe to re-add because #1145's graceful pruning drops the worker (rather than
    failing the whole agent) on any client too old to recognize the harness, and
    ``opencode-native`` is a recognized harness on current clients. If this ever
    regresses to failing old clients, prune-on-load is the contract to check.
    """
    subs = _sub_agents("polly")
    assert "opencode" in subs
    assert _config(subs["opencode"]).get("harness") == "opencode-native"


def test_debby_does_not_declare_opencode_head() -> None:
    """debby stays opencode-free, so an older client can load it without skew.

    debby is reverted to its two-head roster (claude + gpt). Re-adding an
    ``opencode`` head (or any ``opencode-native`` harness override) would
    reintroduce the harness that broke old clients on spec validation.
    """
    subs = _sub_agents("debby")
    assert "opencode" not in subs
    assert {"claude", "gpt"} <= set(subs)
    config_text = (_REPO_ROOT / "examples" / "debby" / "config.yaml").read_text(encoding="utf-8")
    assert "opencode" not in config_text.lower()
    # No head re-introduces opencode-native via a harness override either.
    for sub in subs.values():
        assert "opencode-native" not in (_config(sub).get("allowed_harnesses") or [])
