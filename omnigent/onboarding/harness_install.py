# Modified for Triune.
"""Harness CLI install + auth operations — shared by ``run`` and ``configure``.

A coding harness is "ready" along two independent axes:

- **configured** — a usable model credential serves its family (resolved via
  :func:`omnigent.onboarding.provider_config.default_provider_for_harness`
  over the ambient-merged config). That lives in the provider layer.
- **installed** — the harness's CLI binary is on ``PATH``. This module owns
  that axis, mirroring how ``ucode`` checks (``shutil.which(binary)``) and the
  npm packages it installs.

``omni setup --no-internal-beta`` uses this to mark an uninstalled harness and
offer to ``npm install`` it; the first-run ``omnigent run`` flow uses the
same map so the two surfaces never disagree about what the machine can launch.

This module also owns the per-harness **CLI binary name**, so it is the natural
home for driving each harness's own *subscription login/logout* commands
(:func:`harness_login` / :func:`harness_logout`) — letting ``configure
harnesses`` be the single place a user signs in or out of Claude / Codex rather
than running ``codex login`` / ``claude auth login`` by hand.

The "is the CLI logged in?" verdict (:func:`harness_cli_logged_in`) asks the
CLI itself (``claude auth status`` / ``codex login status`` / ``agy models``)
rather than reading a credential file, because the file location is
**platform-specific**
— Claude Code stores its OAuth tokens in the macOS Keychain (not
``~/.claude/.credentials.json``) on macOS, so a file check would falsely report
"not logged in" right after a successful ``claude auth login``. The CLI's own
status command reads wherever it actually stored the credential, so login
verification is correct on every platform. (Ambient detection in
:mod:`omnigent.onboarding.ambient` is file-based and subprocess-free on
Linux; on macOS it reuses :func:`harness_cli_logged_in` as a Keychain fallback
when the credentials file is absent — see ``ambient._claude_login_detected``.)
"""

# Modified for Triune.

from __future__ import annotations

import json
import os
import re
import shlex
import shutil
import subprocess
import sys
import threading
import time
from functools import lru_cache
from pathlib import Path
from typing import NamedTuple

from packaging.version import InvalidVersion, Version

from omnigent._platform import resolve_cli_binary
from omnigent.acp_cli_harnesses import ACP_CLI_HARNESSES
from omnigent.cli_invocation import cli_invocation
from omnigent.harness_availability import (
    HARNESS_BINARY_MISSING,
    HARNESS_PROBE_FAILED,
    HARNESS_VERSION_TOO_LOW,
    HarnessCliReadiness,
)
from omnigent.harness_install_spec import HarnessInstallSpec, SetupStep
from omnigent.harnesses.opencode_native.client import (
    OPENCODE_MAX_VERSION_EXCLUSIVE,
    OPENCODE_MIN_VERSION,
)
from omnigent.onboarding.provider_config import ANTHROPIC_FAMILY, GEMINI_FAMILY, OPENAI_FAMILY

# Pi is not a configure-menu family (the menu is Claude + Codex), but the
# first-run ``run`` flow falls back to it, so it has install metadata too.
PI_KEY = "pi"

# Qwen Code uses npm installation and an interactive /auth menu.
QWEN_KEY = "qwen"

# Cursor authenticates against its own backend (``cursor-agent login`` /
# ``CURSOR_API_KEY``) with no provider/gateway credential, and ships via a curl
# installer rather than npm — so it carries an ``install_hint``, not a ``package``.
CURSOR_KEY = "cursor"

# Kimi authenticates against Moonshot AI's backend (``kimi login`` OAuth or a
# Moonshot API key). The standalone installer also works without Node.js.
KIMI_KEY = "kimi"

# Kiro authenticates against its own backend.
KIRO_KEY = "kiro"

# Minimum CLI versions for native harnesses where the runtime has a known
# feature floor. These are intentionally conservative: the runtime may
# gracefully degrade on older CLIs, but setup enforces the floor so a user
# isn't surprised by missing behaviour (e.g. policy hooks, non-interactive
# approval, forwarder schema) after launching.
# Sources:
# - codex: native policy hook requires >= 0.129.0
#   (`omnigent/codex_native_app_server.py`).
# - pi: non-interactive ``--approve`` override requires >= 0.79.0
#   (``omnigent/pi_native.py``). Adaptive thinking (thinking.type.adaptive
#   for claude-4+/claude-5) requires >= 0.84.2
#   (``omnigent/pi_native_credentials.py``).
# - qwen: ``--input-file`` / ``--json-file`` bridge verified on v0.18.1
#   (``omnigent/qwen_native_forwarder.py`` / ``docs/QWEN_NATIVE_DESIGN.md``).
# - goose: SQLite forwarder schema verified on Goose 1.38.0
#   (``omnigent/goose_native_forwarder.py``).
# - hermes: parent_session_id schema introduced in v0.17.0
#   (``omnigent/hermes_native_forwarder.py``).
# - kiro: MCP config schema (``{"mcpServers": ...}``) verified on kiro-cli 2.10.0
#   (``omnigent/kiro_native_bridge.py``).
# - claude: `--mcp-config` (required by the native bridge) introduced long
#   before 2026-06-01. The first Claude Code release after the cutoff is
#   2.1.161, so use that as the supported floor.
# - codex: native policy hook requires >= 0.129.0, but that shipped before
#   2026-06-01. The first Codex release after the cutoff is 0.137.0. The
#   subagent-router ``PreToolUse`` hook needs 0.145.0, but that is enforced
#   where the hook is registered
#   (``codex_native_app_server._CODEX_ROUTING_HOOK_MIN_VERSION``) so an older
#   CLI loses only smart-routing spawn gating, not the ability to launch.
# - cursor: Cursor's CLI uses ``YYYY.MM.DD[-build]`` date versions. Default
#   to the day after 2026-06-01 so we don't support stale pre-June builds.
# - kimi: the harness drives Moonshot's ``kimi-code`` CLI (the ``kimi`` binary
#   this spec installs), whose releases are a 0.x series — NOT the separate
#   ``kimi-cli`` project, which numbers from 1.x. Its first release after
#   2026-06-01 is 0.7.0.
# - hermes: parent_session_id schema introduced in v0.17.0. Hermes reports a
#   semver version with the build date alongside it
#   (``Hermes Agent v0.19.1 (2026.7.30)``), so the floor is that semver.
_CODEX_MIN_VERSION = "0.137.0"
_PI_MIN_VERSION = "0.84.2"
_QWEN_MIN_VERSION = "0.18.1"
_GOOSE_MIN_VERSION = "1.38.0"
_HERMES_MIN_VERSION = "0.17.0"
_KIRO_MIN_VERSION = "2.10.0"
_CLAUDE_MIN_VERSION = "2.1.161"
_CURSOR_MIN_VERSION = "2026.06.02"
_KIMI_MIN_VERSION = "0.7.0"
_ANTIGRAVITY_MIN_VERSION = "1.1.13"

# OpenCode native harness CLI (``opencode serve`` / ``opencode attach``),
# installed via the ``opencode-ai`` npm package. No login/logout/status argv
# is wired yet — readiness is binary-only until an auth check exists.
OPENCODE_KEY = "opencode"

# Goose authenticates against its own config (``goose configure`` → keyring /
# ``~/.config/goose/config.yaml``) with no Omnigent-managed credential, and ships
# via Homebrew / a curl installer rather than npm — so it carries an
# ``install_hint``, not a ``package``.
GOOSE_KEY = "goose"

# Copilot runs in-process via the ``github-copilot-sdk`` package, which bundles
# the Copilot CLI binary it drives — so, like cursor, there is no separately
# installed CLI to gate on; readiness is whether a GitHub token resolves (see
# :func:`omnigent.onboarding.harness_readiness.harness_is_configured`). The key
# is kept here purely as the canonical harness id the readiness layer shares.
COPILOT_KEY = "copilot"

# Hermes Agent is installed via a curl installer from Nous Research and
# authenticates through its own ``hermes model`` interactive flow (no
# Omnigent-managed credentials). The ``hermes`` binary must be on PATH.
HERMES_KEY = "hermes"

_HERMES_INSTALL_HINT = "curl -fsSL https://hermes-agent.nousresearch.com/install.sh | bash"

# Devin (Cognition) ships via a curl installer rather than npm and authenticates
# through its own ``devin auth login``, which writes a credential file it reads
# back at spawn — Omnigent stores no Devin credential. ``devin auth status``
# exits 0 only while logged in, giving the same revocation-aware status probe
# Codex gets from ``codex login status``.
DEVIN_KEY = "devin"

_DEVIN_INSTALL_HINT = "curl -fsSL https://cli.devin.ai/install.sh | bash"

# Anthropic recommends its native installer over ``npm install -g``: it writes
# to a user-writable ``~/.local/bin`` and self-updates, so it sidesteps the
# EACCES failure on a root-owned npm global prefix.
# See https://code.claude.com/docs/en/setup#native-install-recommended
_CLAUDE_INSTALL_HINT = "curl -fsSL https://claude.ai/install.sh | bash"


# Keyed by harness family (Claude=anthropic, Codex=openai) plus the pi
# fallback. Binaries/packages mirror ucode's ``TOOL_SPECS`` so the two tools
# install the same thing. Login/logout argv use each CLI's first-class auth
# subcommands (``claude auth login --claudeai`` / ``codex login``), so the user
# can sign in to a subscription from ``configure harnesses`` directly.
_HARNESS_INSTALL: dict[str, HarnessInstallSpec] = {
    # Claude ships a vendor installer, so like Hermes it carries an
    # ``install_hint`` + ``install_command`` and no ``package``. ``package is
    # None`` is what routes :func:`harness_setup_hint` and the runner's
    # missing-CLI error to the installer instead of the npm command.
    ANTHROPIC_FAMILY: HarnessInstallSpec(
        "Claude",
        "claude",
        package=None,
        login_args=("auth", "login", "--claudeai"),
        logout_args=("auth", "logout"),
        status_args=("auth", "status"),
        login_status_key="loggedIn",
        install_hint=_CLAUDE_INSTALL_HINT,
        install_command=("bash", "-o", "pipefail", "-c", _CLAUDE_INSTALL_HINT),
        # The native bridge injects Omnigent's MCP relay via `--mcp-config`;
        # that flag first shipped in Claude Code 0.2.75.
        min_version=_CLAUDE_MIN_VERSION,
    ),
    OPENAI_FAMILY: HarnessInstallSpec(
        "Codex",
        "codex",
        "@openai/codex",
        login_args=("login",),
        logout_args=("logout",),
        status_args=("login", "status"),
        # The native Codex policy hook requires ``codex >= 0.129.0``;
        # anything older silently disables tool-call enforcement. Setup
        # enforces the same floor up-front. Smart Routing's spawn hook wants
        # 0.145.0, but it is gated at its own registration site so it degrades
        # to "no spawn gate" instead of blocking every codex launch.
        min_version=_CODEX_MIN_VERSION,
    ),
    PI_KEY: HarnessInstallSpec(
        "Pi",
        "pi",
        "@earendil-works/pi-coding-agent",
        # The ``--approve`` / non-interactive trust override requires
        # ``pi >= 0.79.0``; older CLIs would prompt mid-session.
        min_version=_PI_MIN_VERSION,
    ),
    # Pin the install to the supported 1.18.x range: opencode-ai's npm ``latest``
    # is a ``0.0.0-beta-*`` pre-release, so a bare ``opencode-ai`` would install a
    # version the runtime version-check (``check_opencode_version``,
    # >=1.17.7,<1.19.0) then rejects. ``~1.18.0`` resolves to the latest 1.18.x.
    # The same version bounds are enforced in setup via ``min_version`` /
    # ``max_version_exclusive`` so the install/upgrade prompt fires before
    # the runtime gate does.
    OPENCODE_KEY: HarnessInstallSpec(
        "OpenCode",
        "opencode",
        "opencode-ai@~1.18.0",
        min_version=OPENCODE_MIN_VERSION,
        max_version_exclusive=OPENCODE_MAX_VERSION_EXCLUSIVE,
    ),
    QWEN_KEY: HarnessInstallSpec(
        "Qwen Code",
        "qwen",
        "@qwen-code/qwen-code",
        # NB: deliberately no login/logout/status args. Qwen *removed* its
        # ``auth`` subcommand and has no CLI login — ``qwen login`` doesn't
        # exist and ``qwen auth status`` prints "auth has been removed" and
        # exits 0 (which would make harness_cli_logged_in falsely report a
        # login via its exit-code fallback). Auth is via OpenAI-compatible env
        # vars or the interactive ``/auth`` command; the setup wizard handles
        # that in ``_manage_qwen_harness``. Leaving these None keeps
        # harness_login/logout/cli_logged_in no-ops for qwen.
        min_version=_QWEN_MIN_VERSION,
    ),
    CURSOR_KEY: HarnessInstallSpec(
        "Cursor",
        "cursor-agent",
        package=None,
        login_args=("login",),
        logout_args=("logout",),
        status_args=("status", "--format", "json"),
        install_hint="curl https://cursor.com/install -fsS | bash",
        login_status_key="isAuthenticated",
        # Cursor CLI versions are calendar dates; only support builds from
        # after 2026-06-01 for the native harness path.
        min_version=_CURSOR_MIN_VERSION,
    ),
    # Kimi Code CLI ships a standalone installer and an official npm package.
    # ``kimi login`` is the interactive OAuth device flow (membership);
    # pay-per-use users instead set a Kimi API key in
    # ``~/.kimi-code/config.toml``. ``status_args`` is intentionally ``None``:
    # kimi has no first-class "am I logged in?" exit-code probe — readiness is
    # inspected file-based via ``kimi_auth.kimi_auth_configured`` instead (login
    # credential OR configured API key). With ``None`` the login path runs every
    # time the operator asks for it (interactive, so they can cancel if already
    # authenticated).
    # ``logout_args`` is ``None`` because kimi has no ``kimi logout`` subcommand
    # (verified against kimi CLI v0.29.1 — ``kimi logout`` errors "unknown
    # command"), so ``harness_logout`` is a no-op for it (same as Qwen / agy).
    KIMI_KEY: HarnessInstallSpec(
        "Kimi",
        "kimi",
        package="@moonshot-ai/kimi-code",
        login_args=("login",),
        install_hint="curl -fsSL https://code.kimi.ai/kimi-code/install.sh | bash",
        # First kimi-code release after 2026-06-01. Older builds may lack
        # newer TUI/session wiring needed by the native harness.
        min_version=_KIMI_MIN_VERSION,
    ),
    KIRO_KEY: HarnessInstallSpec(
        "Kiro",
        "kiro-cli",
        package=None,
        status_args=("whoami", "--format", "json"),
        install_hint="curl -fsSL https://cli.kiro.dev/install | bash",
        min_version=_KIRO_MIN_VERSION,
    ),
    # Older agy builds sign in only through the TUI. Keep that CLI fallback
    # separate from private sign-in, which requires a dedicated login command.
    GEMINI_FAMILY: HarnessInstallSpec(
        "Antigravity",
        "agy",
        package=None,
        login_args=(),
        status_args=("models",),
        install_hint="curl -fsSL https://antigravity.google/cli/install.sh | bash",
        auth_hint="run `agy` and complete the browser sign-in",
        # Direct GEMINI_API_KEY authentication first shipped in agy 1.1.13.
        min_version=_ANTIGRAVITY_MIN_VERSION,
    ),
    GOOSE_KEY: HarnessInstallSpec(
        "Goose",
        "goose",
        package=None,
        install_hint="brew install block-goose-cli",
        min_version=_GOOSE_MIN_VERSION,
    ),
    HERMES_KEY: HarnessInstallSpec(
        "Hermes",
        "hermes",
        package=None,
        install_hint=_HERMES_INSTALL_HINT,
        install_command=("bash", "-o", "pipefail", "-c", _HERMES_INSTALL_HINT),
        min_version=_HERMES_MIN_VERSION,
    ),
    DEVIN_KEY: HarnessInstallSpec(
        "Devin",
        "devin",
        package=None,
        login_args=("auth", "login"),
        status_args=("auth", "status"),
        install_hint=_DEVIN_INSTALL_HINT,
        install_command=("bash", "-o", "pipefail", "-c", _DEVIN_INSTALL_HINT),
        auth_hint="run `devin auth login` (Triune stores no Devin credential)",
    ),
}


# Maps an executor *harness identifier* (the value the runtime resolves from a
# spec's ``executor.config["harness"]`` / ``executor.type``) to its
# :data:`_HARNESS_INSTALL` family key. Only the CLI-backed harnesses appear
# here — the ones that cannot launch without a binary on ``PATH``:
# ``claude-native`` wraps the ``claude`` CLI, ``codex-native`` the ``codex``
# CLI, ``pi`` / ``pi-native`` the ``pi`` CLI, ``opencode-native`` the
# ``opencode`` CLI, ``qwen`` / ``qwen-code`` the ``qwen`` CLI,
# ``cursor-native`` / ``native-cursor`` the ``cursor-agent`` CLI, and
# ``kiro-native`` / ``native-kiro`` the ``kiro-cli`` CLI.
# SDK-based harnesses run in-process and are deliberately absent, so they
# resolve to "no CLI required": ``claude-sdk``, ``codex``, ``openai-agents-sdk``,
# the in-process ``antigravity`` Gemini SDK harness, and the SDK ``cursor``
# harness (which drives the ``cursor-sdk`` Python package over its own bundled
# bridge, NOT the ``cursor-agent`` CLI).
_HARNESS_NAME_TO_KEY: dict[str, str] = {
    "claude-native": ANTHROPIC_FAMILY,
    "codex-native": OPENAI_FAMILY,
    PI_KEY: PI_KEY,
    "pi-native": PI_KEY,
    # Kimi is multi-provider but binary-gated: cannot launch without the
    # ``kimi`` CLI on PATH. Listed here so ``required_cli_for_harness``
    # returns its install spec and ``missing_harness_cli`` fails loud
    # before a subagent spawn.
    KIMI_KEY: KIMI_KEY,
    "cursor-native": CURSOR_KEY,
    "native-cursor": CURSOR_KEY,
    "kiro-native": KIRO_KEY,
    "native-kiro": KIRO_KEY,
    # The native agy TUI bridge wraps the ``agy`` CLI. The in-process
    # ``antigravity`` SDK harness is deliberately absent because it needs no
    # CLI binary.
    "antigravity-native": GEMINI_FAMILY,
    "native-antigravity": GEMINI_FAMILY,
    "agy-native": GEMINI_FAMILY,
    "native-agy": GEMINI_FAMILY,
    "goose-native": GOOSE_KEY,
    "native-goose": GOOSE_KEY,
    # Headless Goose (``harness: goose``, drives ``goose acp``) wraps the same
    # ``goose`` CLI as the native TUI, so it gates on the same binary.
    GOOSE_KEY: GOOSE_KEY,
    # Native Kimi TUI harness — same binary gate as the bare ``kimi`` surface.
    "kimi-native": KIMI_KEY,
    "native-kimi": KIMI_KEY,
    QWEN_KEY: QWEN_KEY,
    "qwen-code": QWEN_KEY,
    # Native qwen TUI (``qwen-native``) wraps the same ``qwen`` CLI as the ACP
    # harness; the ``native-qwen`` reversed spelling gates on the same binary.
    "qwen-native": QWEN_KEY,
    "native-qwen": QWEN_KEY,
    # Native OpenCode (``opencode-native``) wraps the ``opencode`` CLI; its
    # ``native-opencode`` reversed spelling gates on the same binary.
    "opencode-native": OPENCODE_KEY,
    "native-opencode": OPENCODE_KEY,
    # Hermes Agent (``harness: hermes``) wraps the ``hermes`` CLI.
    HERMES_KEY: HERMES_KEY,
    # Native Hermes TUI (``hermes-native``, via ``omni hermes``) wraps the same
    # ``hermes`` CLI as the headless harness; ``native-hermes`` reversed spelling
    # gates on the same binary.
    "hermes-native": HERMES_KEY,
    "native-hermes": HERMES_KEY,
    # Native Devin TUI (``devin-native``, via ``omni devin``) wraps the ``devin``
    # CLI; ``native-devin`` gates on the same binary. The bare ``devin`` spelling
    # canonicalizes to ``devin-native``, so it lands here too, and the ACP row
    # gates on the same binary through the catalog.
    "devin-native": DEVIN_KEY,
    "native-devin": DEVIN_KEY,
}


# Only built-in packages and explicitly reviewed vendor installers. Never
# promote a display hint or a plugin's install command to a host operation.
VENDOR_INSTALL_KEYS = frozenset({HERMES_KEY, DEVIN_KEY, KIMI_KEY})
MANAGED_CLI_KEYS = frozenset({CURSOR_KEY, KIRO_KEY, GEMINI_FAMILY, GOOSE_KEY, "grok", "jcode"})
_UI_INSTALLABLE_HARNESS_TO_KEY: dict[str, str] = {
    "claude": ANTHROPIC_FAMILY,
    "codex": OPENAI_FAMILY,
    PI_KEY: PI_KEY,
    OPENCODE_KEY: OPENCODE_KEY,
    QWEN_KEY: QWEN_KEY,
    **{key: key for key in VENDOR_INSTALL_KEYS},
}

# Only built-in ACP rows can use a reviewed host installer.
for _acp_name, _acp_row in ACP_CLI_HARNESSES.items():
    if _acp_row.install.package is not None or _acp_name in MANAGED_CLI_KEYS:
        for _acp_spelling in (_acp_name, *_acp_row.aliases):
            _UI_INSTALLABLE_HARNESS_TO_KEY[_acp_spelling] = _acp_name


# Cursor and Antigravity have separate SDKs. Only their native spellings
# may request installation, so the family keys are not UI ids.
_UI_INSTALLABLE_KEYS = frozenset(_UI_INSTALLABLE_HARNESS_TO_KEY.values()) | MANAGED_CLI_KEYS


def ui_install_key(harness: str) -> str | None:
    """Resolve a harness identifier to its UI-installable install-spec key.

    Accepts both the bare install ids (``"claude"``, ``"codex"``, ``"pi"``,
    ``"opencode"``, ``"qwen"``) and the executor spellings a session actually
    carries — the native TUI wrappers (``"codex-native"``, ``"qwen-native"``,
    …) resolve through the shared :data:`_HARNESS_NAME_TO_KEY` map to the same
    family key. SDK and manual-only installations return ``None``.

    :param harness: A harness identifier from the web UI, e.g. ``"claude"`` or
        ``"codex-native"``.
    :returns: The :data:`_HARNESS_INSTALL` key (e.g. ``"anthropic"``) when the
        harness is UI-installable; ``None`` otherwise (caller rejects it).
    """
    direct = _UI_INSTALLABLE_HARNESS_TO_KEY.get(harness)
    if direct is not None:
        return direct
    key = _HARNESS_NAME_TO_KEY.get(harness)
    if key is not None and key in _UI_INSTALLABLE_KEYS:
        return key
    return None


def ui_installable_harnesses() -> frozenset[str]:
    """Return every harness identifier the web UI may install.

    Includes the bare install ids and all executor spellings that resolve to a
    UI-installable family (e.g. ``"codex-native"``, ``"qwen-native"``), so the
    New Chat dialog can offer setup for the harness a session actually declares
    — not just the bare ids.

    :returns: The full set of accepted harness identifiers, e.g.
        ``{"claude", "claude-native", "codex", "codex-native", "pi", ...}``.
    """
    resolvable = set(_UI_INSTALLABLE_HARNESS_TO_KEY)
    for name, mapped in _HARNESS_NAME_TO_KEY.items():
        if mapped in _UI_INSTALLABLE_KEYS:
            resolvable.add(name)
    return frozenset(resolvable)


# The families whose credential the UI can WRITE. A strict
# subset of the installable families: opencode/qwen are installable but env-auth
# (omnigent stores no key for them), so they are NOT credential-configurable.
# ``pi`` consumes anthropic/openai and is handled by the host store-secret
# handler, so it's included via its own key.
_UI_CREDENTIAL_FAMILIES: frozenset[str] = frozenset(
    {ANTHROPIC_FAMILY, OPENAI_FAMILY, PI_KEY, "deepseek-harness"}
)


def ui_credential_configurable_harnesses() -> frozenset[str]:
    """Return every harness identifier the web UI may write a credential for.

    A strict subset of :func:`ui_installable_harnesses`: only harnesses whose
    provider credential Triune owns (Claude / Codex / Pi / DeepSeek). The
    env-auth harnesses (opencode, qwen) are installable but excluded — the host
    store-secret handler can't configure them — so the credential route can
    reject them with a clean 400 rather than forwarding a frame the host fails.

    :returns: The set of harness identifiers accepted by the credential route,
        e.g. ``{"claude", "claude-native", "codex", "codex-native", "pi", ...}``.
    """
    resolvable = {
        h for h, key in _UI_INSTALLABLE_HARNESS_TO_KEY.items() if key in _UI_CREDENTIAL_FAMILIES
    }
    for name, mapped in _HARNESS_NAME_TO_KEY.items():
        if mapped in _UI_CREDENTIAL_FAMILIES:
            resolvable.add(name)
    return frozenset(resolvable)


# Only dedicated login and provider configuration commands belong here.
# The terminal takes a slug, never an executable, argv or a setup-step string.
class LoginCommand(NamedTuple):
    key: str
    args: tuple[str, ...]


def _builtin_spec(key: str) -> HarnessInstallSpec:
    return _HARNESS_INSTALL[key] if key in _HARNESS_INSTALL else ACP_CLI_HARNESSES[key].install


MANAGED_HARNESS_BINARIES = {
    name: _builtin_spec(key).binary
    for name, key in sorted((_HARNESS_NAME_TO_KEY | _UI_INSTALLABLE_HARNESS_TO_KEY).items())
    if key in MANAGED_CLI_KEYS
}


def _dedicated_login(key: str) -> LoginCommand:
    args = _builtin_spec(key).login_args
    if not args:
        raise ValueError(f"{key} lacks a dedicated login command")
    return LoginCommand(key, args)


UI_LOGIN_COMMANDS = {
    "antigravity": LoginCommand(GEMINI_FAMILY, ("login", "--no-browser")),
    "claude": _dedicated_login(ANTHROPIC_FAMILY),
    "codex": LoginCommand(OPENAI_FAMILY, ("login", "--device-auth")),
    "cursor": _dedicated_login(CURSOR_KEY),
    "devin": _dedicated_login(DEVIN_KEY),
    "goose": LoginCommand(GOOSE_KEY, ("configure",)),
    "grok": _dedicated_login("grok"),
    "hermes": LoginCommand(HERMES_KEY, ("model",)),
    "jcode": _dedicated_login("jcode"),
    "kimi": _dedicated_login(KIMI_KEY),
    "kiro": LoginCommand(KIRO_KEY, ("login", "--use-device-flow")),
    "opencode": LoginCommand(OPENCODE_KEY, ("auth", "login")),
}

_MANUAL_UPDATES = {
    ANTHROPIC_FAMILY: "claude update",
    GEMINI_FAMILY: "agy update",
    HERMES_KEY: "hermes update",
    "grok": "grok update",
    "jcode": "jcode update",
    KIMI_KEY: "kimi upgrade",
    KIRO_KEY: "kiro-cli update",
    GOOSE_KEY: "brew upgrade block-goose-cli",
}


def _login_step(slug: str, detail: str, *, tracked: bool = False) -> SetupStep:
    key, args = UI_LOGIN_COMMANDS[slug]
    spec = _builtin_spec(key)
    form = key in _UI_CREDENTIAL_FAMILIES
    return SetupStep(
        kind="auth",
        title="Set up authentication" if form else f"Connect {spec.display}",
        detail=detail,
        action="auth" if form else "command",
        command=shlex.join([spec.binary, *args]),
        status_key="authed" if tracked or form else None,
        login_harness=slug,
    )


_UI_AUTH_STEP_BY_KEY: dict[str, SetupStep] = {
    ANTHROPIC_FAMILY: _login_step(
        "claude", "Sign in with your Claude subscription, an API key, or a gateway."
    ),
    OPENAI_FAMILY: _login_step(
        "codex", "Sign in with a ChatGPT device code, an API key, or a gateway."
    ),
    OPENCODE_KEY: _login_step("opencode", "Choose a provider and sign in.", tracked=True),
    CURSOR_KEY: _login_step("cursor", "Follow the browser link to sign in.", tracked=True),
    DEVIN_KEY: _login_step("devin", "Follow the Devin CLI sign-in prompt."),
    HERMES_KEY: _login_step("hermes", "Choose a provider, sign in and select a model."),
    KIRO_KEY: _login_step(
        "kiro", "Open the verification link and enter the device code.", tracked=True
    ),
    KIMI_KEY: _login_step(
        "kimi",
        "Sign in with a membership or configure an API key in ~/.kimi-code/config.toml.",
        tracked=True,
    ),
    "grok": _login_step("grok", "Use a device code or set XAI_API_KEY on the host."),
    "jcode": _login_step("jcode", "Choose a provider and follow its sign-in instructions."),
    PI_KEY: SetupStep(
        kind="auth",
        title="Set up authentication",
        detail="Add an API key or a gateway so Pi can run.",
        action="auth",
        status_key="authed",
    ),
    "deepseek-harness": SetupStep(
        kind="auth",
        title="Add a DeepSeek API key",
        detail="Save the key on the selected host.",
        action="auth",
        status_key="authed",
    ),
    QWEN_KEY: SetupStep(
        kind="auth",
        title="Connect Qwen Code",
        detail="Start Qwen Code on the host and enter /auth to select a provider.",
        action="command",
        command="qwen",
    ),
    GEMINI_FAMILY: _login_step(
        "antigravity",
        "Open the link and paste the browser code into the terminal. "
        "On older versions, run agy on the host and follow the sign-in prompt.",
        tracked=True,
    ),
    GOOSE_KEY: _login_step(
        "goose",
        "Choose Configure Providers, select a provider and model, then exit configuration.",
    ),
}

# In-process harnesses do not need a native binary or its updater.
_SDK_SETUP = {
    "cursor": "Configure CURSOR_API_KEY for the host or save a Cursor API key in setup.",
    "copilot": "Sign in with gh auth login or save a GitHub Copilot token in setup.",
    "antigravity": "Configure a Gemini API key or Vertex AI credentials on the host.",
    "claude-sdk": "Configure an Anthropic provider or sign in with Claude Code on the host.",
    "openai-agents": "Configure an OpenAI provider on the host.",
    "open-responses": "Configure the endpoint and credentials in the agent settings.",
}


def ui_setup_steps(harness: str) -> list[SetupStep]:
    """Describe managed and manual actions separately from execution permissions."""
    managed_key = ui_install_key(harness)
    key = managed_key or _HARNESS_NAME_TO_KEY.get(harness)
    if key is None:
        key = next(
            (name for name, row in ACP_CLI_HARNESSES.items() if harness in (name, *row.aliases)),
            None,
        )
    if key is None:
        return [
            SetupStep(
                kind="auth",
                title="Configure on the host",
                detail=_SDK_SETUP.get(harness, "Configure this agent on the selected host."),
                action="setup",
                command="triune setup",
            )
        ]

    spec = _builtin_spec(key)
    detail = f"Install {spec.display} on the selected host."
    if key == "deepseek-harness":
        detail = "Install Node.js 24.9 or later on the host before installing DeepSeek Harness."
    elif key == KIMI_KEY:
        detail = "Managed installation requires npm and Node.js 22.19 or later on the host."
    steps = [
        SetupStep(
            kind="install",
            title=f"Install {spec.display}",
            detail=detail,
            action="install" if managed_key else "command",
            command=harness_install_display(key),
            update_command=_MANUAL_UPDATES.get(key),
            status_key="installed",
        )
    ]
    auth = _UI_AUTH_STEP_BY_KEY.get(key)
    if auth is not None:
        steps.append(auth)
    elif key in ACP_CLI_HARNESSES:
        row = ACP_CLI_HARNESSES[key]
        if row.login_command or spec.auth_hint:
            steps.append(
                SetupStep(
                    kind="auth",
                    title=f"Connect {spec.display}",
                    detail=spec.auth_hint or f"Sign in to {spec.display} on the host.",
                    action="command",
                    command=row.login_command,
                )
            )
    return steps


def _all_harness_install() -> dict[str, HarnessInstallSpec]:
    from omnigent.harness_plugins import install_specs

    # Community install keys must never replace a built-in installer or login binary.
    return {**install_specs(), **_HARNESS_INSTALL}


def _all_harness_name_to_key() -> dict[str, str]:
    from omnigent.harness_plugins import harness_install_keys

    return {**harness_install_keys(), **_HARNESS_NAME_TO_KEY}


def _selected_harness_binary(
    harness: str, spec: HarnessInstallSpec, *, login: bool = False
) -> str | None:
    """Resolve the selected host executable for version probes and updates."""
    from omnigent.config import load_global_config
    from omnigent.harness_aliases import canonicalize_harness
    from omnigent.harness_startup_config import resolve_harness_args, resolve_harness_command
    from omnigent.host.harness_startup import SUPPORTED_HARNESSES, describe_harness_startup

    harness = canonicalize_harness(harness) or harness
    if harness in SUPPORTED_HARNESSES:
        startup = describe_harness_startup(harness)
        binary = startup.resolved_path
        args = startup.args
        if startup.environment is None:
            return None
        if login and (
            not startup.environment.inherit
            or startup.environment.variables
            or startup.environment.unset
        ):
            return None
    else:
        config = load_global_config()
        command = resolve_harness_command(harness, default=spec.binary, cfg=config)
        args = resolve_harness_args(harness, (), cfg=config)
        binary = resolve_cli_binary(command)
    if login and args:
        # A profile flag can redirect sign-in to a different credential store.
        return None
    if not binary or (args and Path(binary).name != spec.binary):
        # A wrapper taking another program as an argument may report its own version.
        return None
    return binary


def ui_login_binary(slug: str) -> str | None:
    """Only sign in when the selected launchers agree with the trusted CLI."""
    spec = _builtin_spec(UI_LOGIN_COMMANDS[slug].key)
    binary = resolve_cli_binary(spec.binary)
    if not binary or not os.path.isabs(binary):
        return None
    # A single sign-in can serve both native and headless variants.
    harnesses = [slug] if slug in ACP_CLI_HARNESSES else [f"{slug}-native"]
    if slug in {"codex", "hermes", "kimi", "goose"}:
        harnesses.append(slug)
    for harness in harnesses:
        if _selected_harness_binary(harness, spec, login=True) != binary:
            raise ValueError("Custom launcher detected. Sign in with that launcher on the host.")
    if slug == "antigravity" and not agy_supports_login(binary):
        raise ValueError("This version needs interactive sign-in. Run agy on the host.")
    return binary


def install_managed_harness(harness: str, *, update: bool) -> str:
    """Install a reviewed user-local CLI and verify the actual launch path."""
    from omnigent.config import load_global_config
    from omnigent.harness_aliases import canonicalize_harness
    from omnigent.harness_startup_config import resolve_harness_args, resolve_harness_command
    from omnigent.onboarding.managed_cli import install_managed_cli, supports_managed_cli

    key = ui_install_key(harness)
    if key is None or key not in MANAGED_CLI_KEYS:
        raise ValueError("Unsupported managed harness.")
    spec = _builtin_spec(key)
    if not supports_managed_cli(spec.binary):
        raise RuntimeError(f"Use the manual {spec.display} instructions on this host.")

    expected = Path.home() / ".local" / "bin" / spec.binary
    canonical = canonicalize_harness(harness) or harness
    if key == CURSOR_KEY:
        canonical = "cursor-native"
    config = load_global_config()
    command = resolve_harness_command(canonical, default=spec.binary, cfg=config)
    if command not in {spec.binary, str(expected)} or resolve_harness_args(
        canonical, (), cfg=config
    ):
        raise RuntimeError(f"Use the configured {spec.display} launcher on the host.")
    current = resolve_cli_binary(spec.binary)
    if current and Path(current) != expected:
        raise RuntimeError(f"Use the installer that owns {current} on the host.")
    if update and not current:
        raise RuntimeError(f"Cannot identify the selected {spec.display} executable to update.")

    # Only the installer can establish ownership of an existing destination.
    # No command, URL, path or package argument comes from the caller.
    try:
        installed = install_managed_cli(spec.binary, update=update)
    finally:
        invalidate_harness_probe_caches()
    if (
        installed != expected
        or not installed.is_absolute()
        or not installed.is_file()
        or not os.access(installed, os.X_OK)
        or resolve_cli_binary(spec.binary) != str(installed)
        or _selected_harness_binary(canonical, spec) != str(installed)
    ):
        raise RuntimeError(f"Check the host PATH and launcher. Expected {expected}.")
    version = _harness_cli_version_string(spec, str(installed), READINESS_CLI_PROBE_TIMEOUT_S)
    if not version or not _harness_cli_version_satisfies(
        spec, str(installed), READINESS_CLI_PROBE_TIMEOUT_S
    ):
        raise RuntimeError(
            f"Could not verify a supported version of {spec.display} at {installed}."
        )
    return version


def installed_harness_version(harness: str) -> str | None:
    """Read the version of the selected native executable on this host."""
    from omnigent.harness_aliases import canonicalize_harness

    harness = canonicalize_harness(harness) or harness
    spec = required_cli_for_harness(harness)
    if spec is None:
        return None
    binary = _selected_harness_binary(harness, spec)
    return _harness_cli_version_string(spec, binary) if binary else None


def required_cli_for_harness(harness: str) -> HarnessInstallSpec | None:
    """Return the CLI a harness needs on ``PATH`` to launch, or ``None``.

    :param harness: An executor harness identifier, e.g. ``"pi"``,
        ``"claude-native"``, ``"codex-native"``, or an SDK harness like
        ``"claude-sdk"``.
    :returns: The :class:`HarnessInstallSpec` whose ``binary`` must be on
        ``PATH`` for *harness* to start; ``None`` for SDK-based / unknown
        harnesses that need no CLI binary.
    """
    key = _all_harness_name_to_key().get(harness)
    return _all_harness_install().get(key) if key is not None else None


def missing_harness_cli(harness: str) -> HarnessInstallSpec | None:
    """Return a harness's required CLI spec when that CLI can't be used.

    Combines :func:`required_cli_for_harness` with the same probe
    :func:`harness_cli_installed` uses, so the verdict matches what the
    harness's own launch will see (both check ``PATH`` plus the common global
    install dirs the host daemon's frozen ``PATH`` may omit, and now also the
    declared version range). Used by sub-agent dispatch to fail loud *before*
    spawning a worker whose harness can never boot here, instead of letting
    the missing or incompatible binary surface as a lazy, generic turn failure.

    :param harness: An executor harness identifier, e.g. ``"pi"`` or
        ``"claude-native"``.
    :returns: The :class:`HarnessInstallSpec` for a CLI-backed harness whose
        ``binary`` is not on ``PATH`` or is outside its supported version range;
        ``None`` when the harness needs no CLI (SDK-based / unknown) or the
        required binary is present and version-compatible.
    """
    spec = required_cli_for_harness(harness)
    if spec is None:
        return None
    install_key = _all_harness_name_to_key().get(harness)
    if install_key is not None and harness_cli_installed(install_key):
        return None
    return spec


def harness_setup_hint(harness: str | None) -> str:
    """Return actionable remediation when *harness* can't launch on a machine.

    Most CLI harnesses (``claude``/``codex``/``pi``) install via npm and a
    model credential, both of which ``omni setup`` handles — so they route
    there. But a harness whose CLI ships out-of-band (``cursor-agent``, via
    Cursor's own curl installer rather than npm — it carries an ``install_hint``
    and no ``package``) is **not** installed by ``omni setup``: pointing a
    native-Cursor user there is a dead end, since setup only configures the
    SDK-based ``cursor`` harness (``cursor-sdk`` + ``CURSOR_API_KEY``). For
    those, name the vendor installer and the CLI's own login instead.

    :param harness: An executor harness identifier, e.g. ``"cursor-native"``,
        ``"claude-native"``, or ``"codex"``; ``None`` falls back to the
        ``omni setup`` hint.
    :returns: A remediation clause for the "harness not configured" message,
        e.g. ``"install the cursor-agent CLI on that machine with `curl
        https://cursor.com/install -fsS | bash`, then run `cursor-agent
        login`"`` for native Cursor, or the ``omni setup`` hint otherwise.
    """
    spec = required_cli_for_harness(harness or "")
    if spec is not None and spec.binary == "agy":
        from omnigent.errors import ErrorCode, OmnigentError
        from omnigent.harnesses.antigravity_native.credentials import (
            resolve_antigravity_credentials,
        )

        try:
            resolve_antigravity_credentials()
        except OmnigentError as exc:
            if exc.code == ErrorCode.INVALID_INPUT:
                return (
                    exc.message + " Run omni setup on the host to repair the Gemini configuration."
                )
        except (OSError, ValueError):
            pass
    if spec is not None and spec.install_hint:
        login = ""
        if spec.login_args:
            login = f", then run `{spec.binary} {' '.join(spec.login_args)}`"
        elif spec.auth_hint:
            login = f", then {spec.auth_hint}"
        return f"install the {spec.binary} CLI on that machine with `{spec.install_hint}`{login}"
    return (
        f"run `{cli_invocation(name='omni')} setup` on that machine to install "
        "the CLI and set a default credential"
    )


_VERSION_RE = re.compile(r"(\d+\.\d+\.\d+(?:[-.][0-9A-Za-z]+)*)")


def _normalize_date_version(version: str) -> str:
    """Trim date-shaped versions (``YYYY.MM.DD[-build]``) to their date part.

    Cursor's CLI reports versions like ``2026.07.01-777f564`` or
    ``2026.06.19-20-24-33-653a7fb`` on Windows. ``packaging`` rejects those
    as PEP 440, but the leading ``YYYY.MM.DD`` is enough to compare chronology.
    Normalizing keeps semver versions intact so existing parsing is unaffected.
    """
    parts = re.split(r"[.-]", version.replace("_", "-"))
    if len(parts) < 3:
        return version
    try:
        year = int(parts[0])
        month = int(parts[1])
        day = int(parts[2])
    except ValueError:
        return version
    # Treat plausible calendar dates (year 2000-2199) as date versions.
    if 2000 <= year <= 2199 and 1 <= month <= 12 and 1 <= day <= 31:
        return f"{year}.{month:02d}.{day:02d}"
    return version


def _parse_harness_cli_version(text: str) -> str | None:
    """Extract a semver-ish string from ``<binary> --version`` output.

    Mirrors the OpenCode-specific parser in
    :func:`omnigent.harnesses.opencode_native.app_server.parse_opencode_version` but is
    kept generic so any harness can declare a version range in its install spec.
    Date-shaped versions (e.g. Cursor's ``2026.06.22`` or
    ``2026.06.19-20-24-33-653a7fb``) are normalized to ``YYYY.MM.DD``.
    """
    match = _VERSION_RE.search(text or "")
    if match is None:
        return None
    return _normalize_date_version(match.group(1))


# Wall-clock cap on a harness CLI probe subprocess (``--version`` /
# ``auth status``). The default stays lenient for setup and launch gating; the
# throttled readiness refresh passes ``READINESS_CLI_PROBE_TIMEOUT_S`` so a hung
# CLI can't stall the refresh — and, through it, the host tunnel's keepalive.
# The readiness cap matches goose's status-probe budget (``_INFO_TIMEOUT_S``):
# enough for a healthy ``auth status`` keychain read / token refresh, short
# enough that a wedged CLI fails fast.
_DEFAULT_CLI_PROBE_TIMEOUT_S = 30.0
READINESS_CLI_PROBE_TIMEOUT_S = 10.0

# Cache successful probes to limit subprocess churn during readiness checks.
# Launchers can delegate to an updated executable without changing themselves.
_VERSION_PROBE_CACHE: dict[tuple[str, int, int], tuple[str, float]] = {}
_LOGIN_PROBE_CACHE: dict[tuple[str, str], float] = {}
_login_probe_generation = 0
_PROBE_CACHE_LOCK = threading.Lock()
# ponytail: a 60s TTL bounds staleness without tracking launcher dependencies.
_VERSION_PROBE_CACHE_TTL_S = 60.0
_LOGIN_PROBE_CACHE_TTL_S = 120.0
_PROBE_CACHE_MAX_ENTRIES = 64


def _cli_probe_cwd() -> str | None:
    """Return a stable cwd for a harness CLI probe, or ``None`` to inherit it.

    A long-lived daemon can outlive the directory it was started from (a temp
    checkout or a removed git worktree). A probe subprocess inherits that
    deleted cwd, where ``claude`` exits non-zero, so a present CLI reads as
    unavailable. Return ``None`` while the cwd is intact; once it is gone, fall
    back to the home directory, else the filesystem root.
    """
    try:
        os.getcwd()
        return None
    except OSError:
        pass
    try:
        # Path.home() raises RuntimeError, not OSError, when HOME is unset.
        home = Path.home()
        if home.is_dir():
            return str(home)
    except (OSError, RuntimeError):
        pass
    return os.path.abspath(os.sep)


def invalidate_harness_probe_caches() -> None:
    """Force fresh CLI version and login probes after refresh or installation."""
    global _login_probe_generation
    with _PROBE_CACHE_LOCK:
        _login_probe_generation += 1
        _VERSION_PROBE_CACHE.clear()
        _LOGIN_PROBE_CACHE.clear()
        _agy_login_help.cache_clear()


def _binary_signature(binary: str) -> tuple[str, int, int] | None:
    """Return *binary*'s identity signature for the version cache.

    :param binary: Absolute path of the CLI binary, e.g. ``"/usr/bin/claude"``.
    :returns: ``(path, mtime_ns, size)``, or ``None`` when it cannot be
        stat'ed (caller probes uncached).
    """
    try:
        stat = os.stat(binary)
    except OSError:
        return None
    return (binary, stat.st_mtime_ns, stat.st_size)


@lru_cache(maxsize=8)
def _agy_login_help(signature: tuple[str, int, int]) -> bool:
    """Only request login help after the top-level CLI advertises a subcommand."""
    binary = signature[0]

    def help_text(*args: str) -> str:
        result = subprocess.run(
            [binary, *args, "--help"],
            stdin=subprocess.DEVNULL,
            capture_output=True,
            text=True,
            timeout=4,
            check=True,
            cwd=_cli_probe_cwd(),
        )
        return result.stdout + "\n" + result.stderr

    if not re.search(r"(?m)^\s*(?:agy\s+)?login(?:\s|$)", help_text()):
        return False
    command_help = help_text("login")
    return "--no-browser" in command_help and "--status" in command_help


def agy_supports_login(binary: str) -> bool:
    """Older versions interpret a positional argument as an agent prompt."""
    signature = _binary_signature(binary)
    if signature is None or not os.path.isabs(binary):
        return False
    try:
        return _agy_login_help(signature)
    except (OSError, UnicodeError, subprocess.SubprocessError):
        return False


def _harness_cli_version_satisfies(
    spec: HarnessInstallSpec,
    binary: str,
    timeout: float = _DEFAULT_CLI_PROBE_TIMEOUT_S,
) -> bool:
    """Check *binary*'s ``--version`` against *spec*'s declared range.

    A missing/unparseable version or a subprocess error is treated as not
    satisfying the range, so an installed but incompatible CLI is reported
    as not ready and the setup flow prompts for an upgrade before the
    runtime gate rejects it.

    :param timeout: Seconds to wait for the ``--version`` subprocess before
        giving up, e.g. ``10.0`` on the readiness path.
    """
    return _harness_cli_version_verdict(spec, binary, timeout) is True


def _harness_cli_version_verdict(
    spec: HarnessInstallSpec, binary: str, timeout: float
) -> bool | None:
    """Distinguish an incompatible version from a failed version probe."""
    if spec.min_version is None and spec.max_version_exclusive is None:
        return True
    version = _harness_cli_version_string(spec, binary, timeout)
    if version is None:
        return None
    try:
        parsed = Version(version)
    except InvalidVersion:
        # Fall back to the leading X.Y.Z segment for pre-release version
        # strings that packaging rejects (e.g. ``0.146.0-alpha.9.2``).
        # This avoids mis-classifying a newer pre-release as too old.
        m = re.match(r"^(\d+\.\d+\.\d+)", version)
        if not m:
            return None
        try:
            parsed = Version(m.group(1))
        except InvalidVersion:
            return None
    if spec.min_version is not None:
        try:
            if parsed < Version(spec.min_version):
                return False
        except InvalidVersion:
            return False
    if spec.max_version_exclusive is not None:
        try:
            if parsed >= Version(spec.max_version_exclusive):
                return False
        except InvalidVersion:
            return False
    return True


def harness_install_spec(key: str) -> HarnessInstallSpec | None:
    """Return the install spec for a family/harness key, or ``None``.

    :param key: A harness family (``"anthropic"`` / ``"openai"``) or
        :data:`PI_KEY` (``"pi"``).
    :returns: The :class:`HarnessInstallSpec`, or ``None`` for an unknown key
        (e.g. a gateway-only family with no dedicated CLI).
    """
    return _all_harness_install().get(key)


def harness_cli_binary(key: str) -> str | None:
    """Resolve the CLI selected for an install key, including Pi's path override."""
    spec = harness_install_spec(key)
    if spec is None:
        return None
    command = spec.binary
    if key == PI_KEY:
        from omnigent.harness_startup_config import resolve_harness_path

        command = resolve_harness_path("pi") or command
    return resolve_cli_binary(command)


def harness_cli_version_satisfies(key: str) -> bool:
    """Return whether the installed CLI for *key* satisfies its version range.

    Only harnesses that declare ``min_version`` / ``max_version_exclusive`` in
    their install spec are probed. A missing binary, an unparsable version, or
    a subprocess error is treated as not satisfying the range — the setup flow
    will then prompt for an upgrade before the runtime gate rejects it.

    :param key: A harness family key, e.g. :data:`OPENCODE_KEY`.
    :returns: ``True`` when the binary is present and its version falls inside
        the declared range, or when the spec has no version bounds.
    """
    spec = harness_install_spec(key)
    if spec is None:
        return False
    binary = harness_cli_binary(key)
    if binary is None:
        return False
    return _harness_cli_version_satisfies(spec, binary)


def harness_cli_installed(key: str, timeout: float = _DEFAULT_CLI_PROBE_TIMEOUT_S) -> bool:
    """Return whether the harness's CLI is present and meets its version range.

    "Installed" now means the CLI binary (:func:`resolve_cli_binary`) is
    resolvable **and**, when the harness declares ``min_version`` /
    ``max_version_exclusive`` in its install spec, the binary's
    ``--version`` output satisfies that range. This prevents an outdated
    native CLI (e.g. an OpenCode release outside the supported 1.17.x band)
    from being treated as ready during setup.

    :param key: A harness family (``"anthropic"`` / ``"openai"``) or
        :data:`PI_KEY` / :data:`KIMI_KEY`.
    :param timeout: Seconds to wait for the ``--version`` probe subprocess,
        e.g. ``10.0`` on the readiness path where a hung CLI must not stall
        the refresh.
    :returns: ``True`` when the CLI resolves and is version-compatible;
        ``False`` when it doesn't resolve, the key has no associated CLI,
        or its version falls outside the declared range.
    """
    return harness_cli_readiness(key, timeout=timeout) is True


def harness_cli_readiness(
    key: str, *, timeout: float = _DEFAULT_CLI_PROBE_TIMEOUT_S
) -> HarnessCliReadiness:
    """Return the CLI's launch verdict with a single bounded version probe."""
    if key == "deepseek-harness" and not deepseek_node_supported():
        return HARNESS_VERSION_TOO_LOW
    spec = harness_install_spec(key)
    binary = harness_cli_binary(key)
    if spec is None or binary is None:
        return HARNESS_BINARY_MISSING
    checked = _harness_cli_version_verdict(spec, binary, timeout)
    if checked is None:
        return HARNESS_PROBE_FAILED
    return True if checked else HARNESS_VERSION_TOO_LOW


def required_cli_readiness(harness: str) -> HarnessCliReadiness:
    """Probe the CLI needed for launch when an explicit provider binding is supplied."""
    key = _all_harness_name_to_key().get(harness)
    return (
        True if key is None else harness_cli_readiness(key, timeout=READINESS_CLI_PROBE_TIMEOUT_S)
    )


def harness_probe_failure_hint(harness: str) -> str:
    """Describe a failed launch probe without suggesting reinstallation."""
    spec = required_cli_for_harness(harness)
    command = f"`{spec.binary} --version`" if spec is not None else "The CLI version command"
    return (
        f"{command} failed or did not respond within {READINESS_CLI_PROBE_TIMEOUT_S:g} seconds. "
        "The host may be busy; retry the readiness check."
    )


def harness_cli_version(key: str) -> tuple[str | None, str | None]:
    """Return the installed CLI's version string plus the declared range.

    Useful for human-readable status messages when the CLI is present but
    outside its supported range, so the UI can say "installed vX, required >=Y"
    instead of just "not installed".

    :param key: A harness family key, e.g. :data:`OPENCODE_KEY`.
    :returns: ``(version, range_str)``. ``version`` is ``None`` when the binary
        is missing or its ``--version`` output is unparseable. ``range_str``
        is a human-readable summary of the declared ``min_version`` /
        ``max_version_exclusive`` range, or ``None`` when the spec has no
        version bounds.
    """
    spec = harness_install_spec(key)
    if spec is None:
        return None, None
    binary = harness_cli_binary(key)
    if binary is None:
        return None, None
    version = _harness_cli_version_string(spec, binary)
    if version is None:
        return None, _version_range_str(spec)
    return version, _version_range_str(spec)


def _version_range_str(spec: HarnessInstallSpec) -> str | None:
    """Human-readable rendering of a spec's version range, or ``None``."""
    if spec.min_version is None and spec.max_version_exclusive is None:
        return None
    if spec.min_version is not None and spec.max_version_exclusive is None:
        return f">={spec.min_version}"
    if spec.min_version is None and spec.max_version_exclusive is not None:
        return f"<{spec.max_version_exclusive}"
    return f">={spec.min_version}, <{spec.max_version_exclusive}"


def _harness_cli_version_string(
    spec: HarnessInstallSpec,
    binary: str,
    timeout: float = _DEFAULT_CLI_PROBE_TIMEOUT_S,
) -> str | None:
    """Return the parsed, normalized version string from *binary* ``--version``.

    Successful parses are cached briefly against ``(path, mtime_ns, size)``.
    Expiration catches updates behind an unchanged launcher. Failed probes
    (missing/hung binary, unparseable output) are never cached.

    :param timeout: Seconds to wait for the ``--version`` subprocess, e.g.
        :data:`READINESS_CLI_PROBE_TIMEOUT_S` on the readiness path.
    """
    probe_cwd = _cli_probe_cwd()
    if probe_cwd is not None and not os.path.isabs(binary):
        # The daemon's starting cwd is gone, so the probe would run under a
        # fallback dir; a relative discovered path re-resolves there to a
        # different executable, so report unverifiable instead of probing it.
        return None
    sig = _binary_signature(binary)
    if sig is not None:
        with _PROBE_CACHE_LOCK:
            cached = _VERSION_PROBE_CACHE.get(sig)
        if cached is not None and time.monotonic() < cached[1]:
            return cached[0]
    try:
        completed = subprocess.run(
            [binary, "--version"],
            stdin=subprocess.DEVNULL,
            capture_output=True,
            text=True,
            timeout=timeout,
            check=False,
            cwd=probe_cwd,
        )
    except (OSError, subprocess.SubprocessError):
        return None
    # Failed launchers can print a runtime version, not the CLI's version.
    if completed.returncode != 0:
        return None
    version = _parse_harness_cli_version(
        (completed.stdout or "") + "\n" + (completed.stderr or "")
    )
    if version is not None and sig is not None:
        with _PROBE_CACHE_LOCK:
            if len(_VERSION_PROBE_CACHE) >= _PROBE_CACHE_MAX_ENTRIES:
                _VERSION_PROBE_CACHE.clear()
            _VERSION_PROBE_CACHE[sig] = (version, time.monotonic() + _VERSION_PROBE_CACHE_TTL_S)
    return version


def harness_install_command(key: str) -> list[str]:
    """Return the argv that installs the harness CLI.

    :param key: A harness family or :data:`PI_KEY`.
    :returns: The install command, e.g. ``["npm", "install", "-g",
        "@openai/codex"]`` or an explicitly configured vendor installer command,
        run with Bash pipeline failure propagation. For the form to show a user,
        see :func:`harness_install_display`.
    :raises KeyError: If *key* has no install spec (caller should gate on
        :func:`harness_install_spec`).
    :raises ValueError: If *key* has a spec but no npm ``package`` (a CLI
        installed out-of-band, e.g. cursor-agent); show its ``install_hint``.
    """
    spec = harness_install_spec(key)
    if spec is None:
        raise KeyError(key)
    if spec.install_command is not None:
        return list(spec.install_command)
    package = spec.package
    if package is None:
        raise ValueError(f"{key!r} has no npm package; show its install_hint instead")
    return ["npm", "install", "-g", package]


def harness_install_display(key: str) -> str:
    """Return the install command in the form to show a user.

    A vendor installer publishes the runnable one-liner in ``install_hint``,
    while :func:`harness_install_command` wraps it as ``bash -c <script>`` for
    ``subprocess``; showing that joined argv would print the wrapper for the
    user to strip by hand. npm harnesses render from the argv as before.

    :param key: A harness family or :data:`PI_KEY`.
    :returns: e.g. ``"curl -fsSL https://claude.ai/install.sh | bash"``.
    :raises KeyError: If *key* has no install spec.
    :raises ValueError: If *key* has neither an ``install_hint`` nor a
        ``package``.
    """
    spec = harness_install_spec(key)
    if spec is not None and spec.install_hint:
        return spec.install_hint
    return " ".join(harness_install_command(key))


class HarnessInstallResult(NamedTuple):
    """Outcome of :func:`try_install_harness_cli`.

    :param installed: Whether the CLI resolves after the attempt, via the same
        :func:`resolve_cli_binary` ladder readiness uses (``PATH`` plus the
        common global install dirs), not bare ``PATH`` alone.
    :param reason: Human-readable failure reason when ``installed`` is False;
        ``None`` on success.
    """

    installed: bool
    reason: str | None


_DSH_NODE = HarnessInstallSpec("Node.js", "node", None, min_version="24.9.0")
_KIMI_NODE = HarnessInstallSpec("Node.js", "node", None, min_version="22.19.0")


def deepseek_node_supported() -> bool:
    """Probe the Node executable that npm and the dsh shebang will use."""
    node = shutil.which("node")
    return bool(
        node and _harness_cli_version_satisfies(_DSH_NODE, node, READINESS_CLI_PROBE_TIMEOUT_S)
    )


def _npm_package_name(package: str) -> str:
    """Strip the version selector while keeping a leading npm scope."""
    return package[:1] + package[1:].partition("@")[0]


def _installed_npm_prefix(package: str, binary: str) -> Path | None:
    package_dir = Path("lib", "node_modules", _npm_package_name(package))
    target = Path(binary).resolve()
    for prefix in target.parents:
        if target.is_relative_to(prefix / package_dir):
            return prefix
    return None


def _npm_prefix_writable(prefix: Path, package_name: str) -> bool:
    # npm links the executable in bin and renames packages in their parent.
    for directory in (prefix / "bin", (prefix / "lib/node_modules" / package_name).parent):
        while not directory.exists() and directory != directory.parent:
            directory = directory.parent
        if not directory.is_dir() or not os.access(directory, os.W_OK | os.X_OK):
            return False
    return True


def _npm_install_prefix(package: str, binary: str | None) -> Path:
    name = _npm_package_name(package)
    if binary:
        prefix = _installed_npm_prefix(package, binary)
        if prefix is None:
            raise ValueError(f"Update {binary} using the installer that owns this executable.")
        if not _npm_prefix_writable(prefix, name):
            raise ValueError(
                f"The host user cannot update {binary} in {prefix}. "
                "Ask the owner of that installation to update it."
            )
        return prefix

    configured = subprocess.run(
        ["npm", "prefix", "-g"], check=False, capture_output=True, text=True, timeout=15
    )
    if configured.returncode == 0 and configured.stdout:
        prefix = Path(configured.stdout.strip())
        if prefix.is_absolute() and _npm_prefix_writable(prefix, name):
            return prefix
    return Path.home() / ".local"


def _installed_npm_package(prefix: Path, package: str) -> str | None:
    """Return the exact registry package to restore if an update breaks its launcher."""
    name = _npm_package_name(package)
    manifest = prefix / "lib/node_modules" / name / "package.json"
    try:
        version = json.loads(manifest.read_text())["version"]
    except (OSError, ValueError, KeyError, TypeError):
        return None
    if isinstance(version, str) and re.fullmatch(r"\d+\.\d+\.\d+([-+][\w.-]+)*", version):
        return f"{name}@{version}"
    return None


def _run_harness_installer(cmd: list[str], prefix: Path | None) -> str | None:
    try:
        result = subprocess.run(cmd, check=False, timeout=300)
    except subprocess.TimeoutExpired:
        return "install timed out after 300s"
    except OSError as exc:
        return f"install command failed to run: {exc}"
    finally:
        invalidate_harness_probe_caches()
    if result.returncode == 0:
        return None
    if prefix is not None and result.returncode == 243:
        return f"npm exited with code 243. Check write permissions for {prefix} and the npm log."
    return f"installer exited with code {result.returncode}"


def try_install_harness_cli(
    key: str, *, update_harness: str | None = None, managed: bool = False
) -> HarnessInstallResult:
    """Install the harness CLI, returning whether it landed and why not.

    Same behavior and side effects as :func:`install_harness_cli` (the
    installer's output streams to this process, uncaptured, so failures stay
    visible in the setup terminal / host log), but returns a human-readable
    reason so a UI-driven install can surface "npm is not available on the
    host" instead of a silent boolean failure.

    :param key: A harness family or :data:`PI_KEY`.
    :param update_harness: The host's selected harness for an explicit update.
    :param managed: Use noninteractive vendor options for a host request.
    :returns: A :class:`HarnessInstallResult` — ``(True, None)`` once the CLI
        resolves via :func:`resolve_cli_binary` (including the no-op where it
        was already present), otherwise ``(False, reason)`` naming the failure
        (manual-only spec, missing installer, timeout, OS error, non-zero exit,
        or a post-install binary-not-found).
    :raises KeyError: If *key* has no install spec.
    """
    spec = harness_install_spec(key)
    if spec is not None and spec.package is None and spec.install_command is None:
        # Manual-only CLI (e.g. cursor-agent): caller shows install_hint.
        return HarnessInstallResult(False, f"{spec.binary!r} is not installable automatically")
    if key == "deepseek-harness" and not deepseek_node_supported():
        return HarnessInstallResult(False, "Install Node.js 24.9 or later on the host first.")
    if key == KIMI_KEY:
        node = shutil.which("node")
        if not node or not _harness_cli_version_satisfies(
            _KIMI_NODE, node, READINESS_CLI_PROBE_TIMEOUT_S
        ):
            return HarnessInstallResult(
                False, "Use Node.js 22.19 or later for npm, or use the standalone Kimi installer."
            )
    cmd = harness_install_command(key)
    assert spec is not None
    active = _selected_harness_binary(update_harness, spec) if update_harness else None
    if update_harness and not active:
        return HarnessInstallResult(False, "Cannot identify the selected executable to update.")
    expected = None
    if managed and key in {HERMES_KEY, DEVIN_KEY}:
        # Only update the user installation owned by this vendor installer.
        # A wrapper, system package or alternate path needs its own updater.
        expected = Path.home() / ".local" / "bin" / spec.binary
        existing = active or harness_cli_binary(key)
        if existing and (
            Path(existing) != expected or not os.access(expected.parent, os.W_OK | os.X_OK)
        ):
            return HarnessInstallResult(
                False, f"Update {existing} using the installer that owns this executable."
            )
        if key == HERMES_KEY:
            if existing:
                cmd = [existing, "update"]
            else:
                # The vendor script otherwise runs setup and offers extra services.
                cmd[-1] += (
                    " -s -- --non-interactive --skip-browser --skip-computer-use"
                    " --no-gateway-service"
                )
    if active and key == ANTHROPIC_FAMILY:
        if not Path(active).is_absolute() or Path(active).name != spec.binary:
            return HarnessInstallResult(False, "Update the custom Claude launcher on the host.")
        cmd = [active, "update"]
    if shutil.which(cmd[0]) is None:
        return HarnessInstallResult(False, f"{cmd[0]!r} is not available on the host")
    prefix = None
    previous_package = None
    previous_version = None
    try:
        if os.name == "posix" and spec.package and spec.install_command is None:
            prefix = _npm_install_prefix(spec.package, active or harness_cli_binary(key))
            cmd[-1:-1] = ["--prefix", str(prefix)]
            if active:
                previous_version = _harness_cli_version_string(spec, active)
                if previous_version:
                    previous_package = _installed_npm_package(prefix, spec.package)
    except ValueError as exc:
        return HarnessInstallResult(False, str(exc))
    except subprocess.TimeoutExpired as exc:
        return HarnessInstallResult(False, f"install timed out after {exc.timeout}s")
    except OSError as exc:
        return HarnessInstallResult(False, f"install command failed to run: {exc}")
    failure = _run_harness_installer(cmd, prefix)
    if failure and not previous_package:
        return HarnessInstallResult(False, failure)
    # Resolve the freshly-installed binary via the SAME ladder readiness uses
    # (:func:`resolve_cli_binary` — ``PATH`` plus the nvm/npm-global/homebrew
    # fallback dirs), so the install verdict and the readiness badge can never
    # disagree. A bare ``shutil.which`` here would report "not found" for a
    # binary the host daemon's frozen ``PATH`` omits but readiness still resolves
    # via the ladder — the spurious "failed" toast next to a green "ready" tick.
    resolved = (
        _selected_harness_binary(update_harness, spec)
        if update_harness
        else harness_cli_binary(key)
    )
    if expected is not None:
        if not resolved or Path(resolved) != expected:
            return HarnessInstallResult(
                False, f"Check the host PATH. Expected the vendor installation at {expected}."
            )
        if not _harness_cli_version_string(spec, resolved) or not _harness_cli_version_satisfies(
            spec, resolved
        ):
            return HarnessInstallResult(
                False, f"Could not verify a supported version of {spec.display} at {resolved}."
            )
    if prefix is not None and spec.package:
        if not resolved and not update_harness:
            resolved = shutil.which(spec.binary, path=str(prefix / "bin"))
        if resolved and _installed_npm_prefix(spec.package, resolved) != prefix.resolve():
            return HarnessInstallResult(
                False,
                f"npm installed in {prefix}, but the host resolves "
                f"{spec.binary} to {resolved}. Check the host's PATH.",
            )
    if update_harness and (not resolved or not _harness_cli_version_string(spec, resolved)):
        failure = failure or f"The updated {spec.display} executable did not report a version."
        if previous_package and active:
            rollback = _run_harness_installer([*cmd[:-1], previous_package], prefix)
            restored = _selected_harness_binary(update_harness, spec)
            if (
                not rollback
                and restored == active
                and _harness_cli_version_string(spec, active) == previous_version
            ):
                failure += f" Restored {previous_package}."
            else:
                failure += f" Could not restore {previous_package}. Check the host install log."
    if failure:
        return HarnessInstallResult(False, failure)
    if resolved is not None:
        # Put the resolving dir on ``PATH`` for this process so the setup
        # wizard's *later* steps — harness_login / harness_cli_logged_in /
        # harness_logout — which shell out with the bare binary name and only
        # bare ``shutil.which``, can find it too. Without this, an install that
        # succeeded via a fallback dir (nvm/homebrew/…) would be followed by a
        # login step that can't locate the very binary just installed.
        resolved_dir = str(Path(resolved).absolute().parent)
        path_entries = os.environ.get("PATH", "").split(os.pathsep)
        if resolved_dir not in path_entries:
            os.environ["PATH"] = os.pathsep.join([resolved_dir, *path_entries])
        return HarnessInstallResult(True, None)
    return HarnessInstallResult(
        False, f"installer completed but {spec.binary!r} could not be found"
    )


def install_harness_cli(key: str) -> bool:
    """Install the harness CLI; return whether it landed on ``PATH``.

    Thin wrapper over :func:`try_install_harness_cli` that discards the failure
    reason, preserving the boolean contract the setup wizard relies on.

    :param key: A harness family or :data:`PI_KEY`.
    :returns: ``True`` when the CLI is on ``PATH`` after the install attempt,
        ``False`` if the installer is missing or the install failed.
    :raises KeyError: If *key* has no install spec.
    """
    return try_install_harness_cli(key).installed


class LoginProbeFailed(Exception):
    """The CLI did not provide a reliable sign-in verdict."""


def claude_login_status(returncode: int, output: str | bytes) -> bool:
    """Accept only Claude's explicit status verdict and expected exit codes."""
    try:
        payload = json.loads(output)
    except (ValueError, TypeError, RecursionError):
        raise LoginProbeFailed from None
    if isinstance(payload, dict) and not payload.get("error"):
        if returncode == 0 and payload.get("loggedIn") is True:
            return True
        if returncode in (0, 1) and payload.get("loggedIn") is False:
            return False
    raise LoginProbeFailed


def check_default_claude_login(env: dict[str, str]) -> bool:
    """Check the selected Claude CLI independently of provider readiness."""
    global _login_probe_generation
    with _PROBE_CACHE_LOCK:
        _login_probe_generation += 1
        for key in list(_LOGIN_PROBE_CACHE):
            if key[0] == ANTHROPIC_FAMILY:
                del _LOGIN_PROBE_CACHE[key]
    binary = ui_login_binary("claude")
    if not binary:
        raise LoginProbeFailed
    return _probe_cli_login(
        ANTHROPIC_FAMILY, READINESS_CLI_PROBE_TIMEOUT_S, binary=binary, env=env
    )


def harness_cli_logged_in(
    key: str, timeout: float = _DEFAULT_CLI_PROBE_TIMEOUT_S, *, strict: bool = False
) -> bool:
    """Return whether the harness CLI itself reports a usable login.

    Asks the CLI's own status command (``claude auth status`` /
    ``codex login status`` / ``agy models``) instead of reading a credential
    file, because the file location is platform-specific — Claude Code stores
    its tokens in the macOS Keychain rather than ``~/.claude/.credentials.json``
    on macOS, so a file check would falsely report "not logged in" right after a
    successful ``claude auth login``. The status command reads wherever the CLI
    actually stored the credential, so this is correct on every platform.

    Claude and Cursor publish a JSON boolean. Kiro reports a JSON identity
    on success. Other commands use the exit code, including modern agy's
    dedicated ``login --status`` and the older ``models`` fallback.

    Positive verdicts are cached for :data:`_LOGIN_PROBE_CACHE_TTL_S`
    seconds per ``(key, binary)`` so readiness refreshes don't exec the
    vendor CLI on every pass; negative verdicts are never cached, and
    :func:`harness_logout` invalidates the key's entries.

    :param key: A harness family, e.g. ``"anthropic"`` (Claude),
        ``"openai"`` (Codex), or ``"gemini"`` (Antigravity, via ``agy models``).
    :param timeout: Seconds to wait for the status subprocess, e.g. ``10.0`` on
        the readiness path where a hung CLI must not stall the refresh.
    :param strict: Raise LoginProbeFailed for an inconclusive Claude status check.
    :returns: ``True`` when the CLI reports a usable login; ``False`` when the
        key has no status command, the CLI binary is missing, the status
        process failed to spawn, or the CLI reports no login.
    """
    try:
        return _probe_cli_login(key, timeout)
    except LoginProbeFailed:
        if strict and key == ANTHROPIC_FAMILY:
            raise
        return False


def _probe_cli_login(
    key: str, timeout: float, *, binary: str | None = None, env: dict[str, str] | None = None
) -> bool:
    spec = harness_install_spec(key)
    if spec is None or spec.status_args is None:
        raise LoginProbeFailed
    binary = binary or harness_cli_binary(key)
    if binary is None:
        raise LoginProbeFailed
    probe_cwd = _cli_probe_cwd()
    if probe_cwd is not None and not os.path.isabs(binary):
        # The daemon's starting cwd is gone, so the probe would run under a
        # fallback dir; a relative discovered path re-resolves there to a
        # different executable, so skip the probe.
        raise LoginProbeFailed
    # Positive verdicts are TTL-cached (see the cache block above): logins
    # are sticky, and the readiness loop re-probing a logged-in CLI every
    # refresh is the ambient storm. Negatives always re-probe so a login
    # made a moment ago is seen immediately.
    cache_key = (key, binary)
    with _PROBE_CACHE_LOCK:
        generation = _login_probe_generation
        if env is None and time.monotonic() < _LOGIN_PROBE_CACHE.get(cache_key, 0.0):
            return True
    status_args = spec.status_args
    if key == GEMINI_FAMILY and agy_supports_login(binary):
        status_args = ("login", "--status")
    try:
        result = subprocess.run(
            [binary, *status_args],
            env=env,
            check=False,
            timeout=timeout,
            # Concurrent probes must not change or restore a shared terminal's input mode.
            stdin=subprocess.DEVNULL,
            capture_output=True,
            text=True,
            cwd=probe_cwd,
        )
    except (OSError, subprocess.TimeoutExpired, UnicodeError):
        raise LoginProbeFailed from None
    # Only parse commands with a documented JSON result.
    status_key = spec.login_status_key
    logged_in = result.returncode == 0
    if key == ANTHROPIC_FAMILY:
        logged_in = claude_login_status(result.returncode, result.stdout)
    elif status_key is not None or key == KIRO_KEY:
        try:
            payload = json.loads(result.stdout)
        except (json.JSONDecodeError, ValueError):
            payload = None
        if key == KIRO_KEY:
            # whoami returns an identity on success. Never retain or log it.
            logged_in = (
                logged_in
                and isinstance(payload, dict)
                and bool(payload)
                and not payload.get("error")
            )
        else:
            logged_in = isinstance(payload, dict) and payload.get(status_key) is True
    if logged_in:
        with _PROBE_CACHE_LOCK:
            if generation != _login_probe_generation:
                return True
            if len(_LOGIN_PROBE_CACHE) >= _PROBE_CACHE_MAX_ENTRIES:
                _LOGIN_PROBE_CACHE.clear()
            _LOGIN_PROBE_CACHE[cache_key] = time.monotonic() + _LOGIN_PROBE_CACHE_TTL_S
    return logged_in


def harness_login(key: str) -> bool:
    """Run the harness CLI's interactive subscription login; return logged-in state.

    Lets ``configure harnesses`` be the single place to sign in: when the user
    picks a subscription or Antigravity sign-in, we drive the harness's own
    auth entrypoint (``claude auth login --claudeai`` / ``codex login`` / bare
    ``agy``) **in the foreground** (inheriting stdio so OAuth / device-code
    prompts and browser URLs reach the user), then confirm via
    :func:`harness_cli_logged_in`.
    If the CLI is already logged in this is a no-op that returns ``True``
    immediately (no redundant re-auth).

    :param key: A harness family, ``"anthropic"`` (Claude), ``"openai"``
        (Codex), or ``"gemini"`` (Antigravity).
    :returns: ``True`` when the harness CLI is logged in after the attempt
        (including the already-logged-in short-circuit); ``False`` when the key
        has no login command, the CLI binary is missing, the login process
        failed to spawn, or the user did not complete the login.
    """
    spec = harness_install_spec(key)
    if spec is None or spec.login_args is None:
        return False
    binary = resolve_cli_binary(spec.binary) if key == GEMINI_FAMILY else shutil.which(spec.binary)
    if binary is None:
        return False
    argv_binary = binary if key == GEMINI_FAMILY else spec.binary
    if harness_cli_logged_in(key):
        return True
    try:
        # Open /dev/tty explicitly so the child process sees a real TTY even
        # when the parent's stdio is piped (e.g. launched via `uv tool run` or
        # another wrapper). The Claude CLI checks isatty() and skips opening the
        # browser when it returns false, which strands the login until it times
        # out. Fall back to inherited stdio when /dev/tty can't be opened (a
        # headless run with no controlling terminal).
        tty_fd: int | None = None
        if not sys.stdin.isatty():
            try:
                tty_fd = os.open("/dev/tty", os.O_RDWR)
            except OSError:
                tty_fd = None
        argv = [argv_binary, *spec.login_args]
        try:
            if tty_fd is not None:
                subprocess.run(
                    argv, check=False, timeout=600, stdin=tty_fd, stdout=tty_fd, stderr=tty_fd
                )
            else:
                subprocess.run(argv, check=False, timeout=600)
        finally:
            if tty_fd is not None:
                os.close(tty_fd)
    except (OSError, subprocess.TimeoutExpired):
        return False
    return harness_cli_logged_in(key)


def harness_logout(key: str) -> bool:
    """Run the harness CLI's logout; return whether it is now logged out.

    Drives the harness's own logout command (``claude auth logout`` /
    ``codex logout``) so removing a subscription from ``configure harnesses``
    actually signs the user out of the standalone CLI — otherwise the
    credential persists and ambient detection re-adopts the subscription on the
    next ``configure`` open.

    :param key: A harness family, ``"anthropic"`` (Claude) or ``"openai"``
        (Codex).
    :returns: ``True`` when the harness CLI is logged out after the attempt;
        ``False`` when the key has no logout command, the binary is missing, the
        process failed to spawn, or a login still resolves afterward.
    """
    spec = harness_install_spec(key)
    if spec is None or spec.logout_args is None:
        return False
    if shutil.which(spec.binary) is None:
        return False
    try:
        subprocess.run([spec.binary, *spec.logout_args], check=False, timeout=60)
    except (OSError, subprocess.TimeoutExpired):
        return False
    # Drop cached logged-in verdicts so the confirmation below re-probes —
    # a cached positive would report this successful logout as failed.
    with _PROBE_CACHE_LOCK:
        for cache_key in [k for k in _LOGIN_PROBE_CACHE if k[0] == key]:
            del _LOGIN_PROBE_CACHE[cache_key]
    return not harness_cli_logged_in(key)
