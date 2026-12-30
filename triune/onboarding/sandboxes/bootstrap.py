"""
Provider-agnostic sandbox bootstrap for Triune hosts.

Install the local Triune wheels in a new or existing sandbox.
Sign in there when required, then register the host with the explicit server URL.
Managed hosts use a separate launch path with host-scoped tokens.
"""

# Modified for Triune.

from __future__ import annotations

import os
import shlex
import shutil
import subprocess
import tarfile
import tempfile
from pathlib import Path
from typing import TYPE_CHECKING

import click

from triune.cli_invocation import cli_invocation
from triune.util.server_url import ServerUrl

if TYPE_CHECKING:
    from triune.onboarding.sandboxes.base import SandboxLauncher


# ── Constants ──────────────────────────────────────────

WHEEL_PACKAGE_PATHS: tuple[str, ...] = ("sdks/python-client", "sdks/ui", ".")
"""Repo-relative paths of the three packages we bundle for sandbox
install: the python client SDK, the UI SDK, and the triune package
itself (which path-depends on the first two)."""

DEFAULT_WHEELS_TGZ: str = "/tmp/oa-wheels.tgz"
"""Local staging path for the packed wheel tarball. Rebuilt fresh on
every bootstrap so the sandbox always gets exactly the current
checkout's code."""

DEFAULT_BUILD_LOG: str = "/tmp/triune-sandbox-build.log"
"""Default ``uv build`` log location."""

DEFAULT_SANDBOX_NAME: str = "triune-host"
"""Default label used when ``triune sandbox create`` provisions a
new sandbox."""

_REMOTE_WHEELS_TGZ: str = "/tmp/oa-wheels.tgz"
"""Where :func:`ship_wheels` places the wheel tarball inside the
sandbox before unpacking it."""

# ── Wheel build ────────────────────────────────────────


def build_wheels(
    repo_root: Path,
    *,
    tgz_path: Path = Path(DEFAULT_WHEELS_TGZ),
    build_log: Path = Path(DEFAULT_BUILD_LOG),
    pypi_proxy: str | None = None,
) -> None:
    """
    Build the Triune wheels and pack them into a single tarball.

    Builds the three packages in :data:`WHEEL_PACKAGE_PATHS` via
    ``uv build --wheel`` into a staging directory, then tars the staging
    directory into *tgz_path*. The python-client and ui SDKs are
    path-deps of the root package, so all three must be built fresh in
    the same pass.

    Always builds fresh: the sandbox must end up running exactly the
    code in *repo_root*. (An earlier existence-based tarball cache made
    users reason about staleness via a --rebuild-wheels flag, with
    silently shipping old code as the failure mode.)

    :param repo_root: Path to the triune repo checkout, e.g.
        ``Path("/home/me/triune")``.
    :param tgz_path: Output path for the packed tarball.
    :param build_log: Path to write the combined ``uv build`` log to.
    :param pypi_proxy: ``UV_INDEX_URL`` override, or ``None`` to use
        ambient uv configuration. Launchers supply this via
        ``SandboxLauncher.wheel_build_index_url`` when the build machine
        sits on a network that can't reach public PyPI.
    :raises click.ClickException: If ``uv`` is not on PATH or any
        package's ``uv build`` exits non-zero.
    """
    if shutil.which("uv") is None:
        raise click.ClickException(
            "`uv` is required to build wheels. Install via "
            "`curl -LsSf https://astral.sh/uv/install.sh | sh` and retry."
        )

    click.echo(f"▸ Building Triune wheels → {tgz_path}")
    env = os.environ.copy()
    if pypi_proxy is not None:
        env.setdefault("UV_INDEX_URL", pypi_proxy)

    build_log.write_text("", encoding="utf-8")
    with tempfile.TemporaryDirectory(prefix="oa-wheels-") as stage_str:
        stage = Path(stage_str)
        for pkg in WHEEL_PACKAGE_PATHS:
            click.echo(f"  → {pkg}")
            _uv_build_wheel(repo_root / pkg, pkg, stage=stage, build_log=build_log, env=env)
        wheel_count = _pack_wheels(stage, tgz_path)

    click.echo(f"  → packed {wheel_count} wheels at {tgz_path}")


def _uv_build_wheel(
    pkg_dir: Path,
    pkg: str,
    *,
    stage: Path,
    build_log: Path,
    env: dict[str, str],
) -> None:
    """
    Run ``uv build --wheel`` for one package into the staging directory.

    :param pkg_dir: Absolute package directory to build from.
    :param pkg: Repo-relative package label for log/error messages,
        e.g. ``"sdks/python-client"``.
    :param stage: Staging directory uv writes the wheel into.
    :param build_log: Combined build log to append uv's output to.
    :param env: Environment for the uv subprocess (carries the
        ``UV_INDEX_URL`` override when set).
    :raises click.ClickException: If ``uv build`` exits non-zero.
    """
    with build_log.open("a", encoding="utf-8") as log:
        log.write(f"\n=== uv build {pkg} ===\n")
        log.flush()
        result = subprocess.run(
            ["uv", "build", "--wheel", "--out-dir", str(stage)],
            cwd=pkg_dir,
            stdout=log,
            stderr=subprocess.STDOUT,
            env=env,
            check=False,
        )
    if result.returncode != 0:
        raise click.ClickException(f"`uv build` for {pkg} failed — see {build_log}")


def _pack_wheels(stage: Path, tgz_path: Path) -> int:
    """
    Tar every wheel in the staging directory into *tgz_path*.

    :param stage: Directory holding the freshly-built ``*.whl`` files.
    :param tgz_path: Output path for the packed tarball.
    :returns: Number of wheels packed.
    """
    wheels = sorted(stage.glob("*.whl"))
    with tarfile.open(tgz_path, "w:gz") as tar:
        for wheel in wheels:
            tar.add(wheel, arcname=wheel.name)
    return len(wheels)


# ── Wheel install ──────────────────────────────────────


def ship_wheels(
    launcher: SandboxLauncher,
    sandbox_id: str,
    *,
    wheels_tgz: Path,
) -> None:
    """
    Install Triune wheels into a sandbox.

    Performs three remote operations, in order: ship wheels.tgz →
    pip install (the launcher supplies the image-appropriate flags) →
    PATH-export persistence. No credentials are shipped.

    :param launcher: The provider's launcher.
    :param sandbox_id: Target sandbox, e.g. ``"lovable-wattlebird-1530"``.
    :param wheels_tgz: Local path to the packed wheel tarball.
    :raises click.ClickException: If any of the three steps fail.
    """
    click.echo("▸ Shipping wheels into the sandbox")

    click.echo("  → wheels")
    launcher.put(sandbox_id, wheels_tgz, _REMOTE_WHEELS_TGZ)

    click.echo("  → pip install")
    launcher.run(sandbox_id, launcher.wheel_install_command(_REMOTE_WHEELS_TGZ))

    click.echo("  → PATH persistence in sandbox")
    launcher.run(
        sandbox_id,
        "for f in ~/.bashrc ~/.bash_profile; do "
        'grep -q ".local/bin" "$f" 2>/dev/null || '
        'echo "export PATH=\\$HOME/.local/bin:\\$PATH" >> "$f"; '
        "done",
    )


# ── Host registration ──────────────────────────────────


def set_sandbox_host_name(launcher: SandboxLauncher, sandbox_id: str, host_name: str) -> None:
    """
    Update the sandbox's ``~/.triune/config.yaml`` to use a
    specific host name.

    The host's ``host_id`` is preserved across the edit — only the
    ``name`` field is rewritten. If config.yaml doesn't exist yet,
    a minimal one is created with a fresh host_id; the next
    ``triune host`` will load that file as-is.

    Implementation note: the edit runs as a Python one-liner inside
    the sandbox (instead of ``sed``) so it survives YAML quirks
    (quoting, multi-doc, etc.) and produces well-formed output.

    :param launcher: The provider's launcher.
    :param sandbox_id: Target sandbox.
    :param host_name: New host name to write into config.yaml.
    :raises click.ClickException: If the remote command fails.
    """
    click.echo(f"  → setting host name to '{host_name}' in ~/.triune/config.yaml")
    # Quote the host name in single quotes for the python literal,
    # then escape any single quotes the user passed in.
    safe_name = host_name.replace("'", "\\'")
    py = (
        "import os, uuid, yaml; "
        "p=os.path.expanduser('~/.triune/config.yaml'); "
        "os.makedirs(os.path.dirname(p), exist_ok=True); "
        "cfg=yaml.safe_load(open(p)) if os.path.exists(p) else {}; "
        "cfg=cfg or {}; "
        f"h=cfg.get('host') or {{}}; h['name']='{safe_name}'; "
        "h.setdefault('host_id', uuid.uuid4().hex); "
        "cfg['host']=h; "
        "yaml.safe_dump(cfg, open(p,'w'), default_flow_style=False, sort_keys=True)"
    )
    launcher.run(sandbox_id, f'python3 -c "{py}"')


def connect_sandbox_host(
    launcher: SandboxLauncher,
    sandbox_id: str,
    *,
    server_url: str,
    host_name: str | None = None,
) -> None:
    """
    Register the sandbox as a host by running ``triune host`` in it.

    The remote command holds a WebSocket open until interrupted —
    Ctrl-C tears down the foreground transport and the remote process.

    Run ``triune login`` in the sandbox first if sign-in is required.

    When *host_name* is set, the sandbox's
    ``~/.triune/config.yaml`` is updated so the host registers
    with that name instead of the default ``socket.gethostname()``.
    Choose a unique name for sandboxes sharing a hostname because the
    server keys host registrations by ``(owner, name)``.

    :param launcher: The provider's launcher.
    :param sandbox_id: Target sandbox.
    :param server_url: Triune server URL, including any reverse proxy path.
    :param host_name: Optional override for the host's registered
        name. ``None`` keeps whatever's already in the sandbox's
        config.yaml (usually ``socket.gethostname()``).
    :raises click.ClickException: If the remote command exits non-zero.
    """
    server = ServerUrl(api_base=server_url)
    click.echo(f"▸ Registering sandbox '{sandbox_id}' as a host with {server.display}")
    if host_name is not None:
        set_sandbox_host_name(launcher, sandbox_id, host_name)
    click.echo(f"  → running `{cli_invocation()} host` in the sandbox (Ctrl-C to detach)")
    returncode = launcher.exec_foreground(
        sandbox_id, f"triune host --server {shlex.quote(server.api_base)}"
    )
    if returncode != 0:
        raise click.ClickException(
            f"`{cli_invocation()} host` on sandbox '{sandbox_id}' exited with code {returncode}."
        )


# ── High-level orchestrator ────────────────────────────


def bootstrap_sandbox_host(
    launcher: SandboxLauncher,
    *,
    sandbox_id: str | None,
    sandbox_name: str,
    server_url: str,
    repo_root: Path,
) -> str:
    """
    Prepare the sandbox and install the wheels without changing authentication.

    :param launcher: The provider's launcher.
    :param sandbox_id: Existing sandbox id to attach to, or ``None`` to
        provision a new one.
    :param sandbox_name: Label for a new sandbox (ignored when
        *sandbox_id* is set).
    :param server_url: Target server address, validated before provisioning.
    :param repo_root: Path to the triune repo checkout.
    :returns: The sandbox id (the one we created or attached to).
    :raises click.ClickException: Propagated from any failing step.
    """
    ServerUrl(api_base=server_url)
    launcher.prepare()
    if sandbox_id is None:
        sandbox_id = launcher.provision(sandbox_name)
    else:
        launcher.attach(sandbox_id)
    click.echo(f"  → sandbox_id={sandbox_id}")
    launcher.keep_alive(sandbox_id)
    wheels_tgz = Path(DEFAULT_WHEELS_TGZ)
    build_wheels(
        repo_root,
        tgz_path=wheels_tgz,
        pypi_proxy=launcher.wheel_build_index_url,
    )
    ship_wheels(launcher, sandbox_id, wheels_tgz=wheels_tgz)
    return sandbox_id
