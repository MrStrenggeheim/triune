"""Sandbox CLI commands: run a Triune host in a remote sandbox.

``triune sandbox …`` bootstraps a Triune host inside a sandbox
from one of the registered providers (``--provider``) so that sessions
on it are reachable from the server-hosted UI, TUI, and ``omnigent
resume``. The CLI registers this group when at least one provider is available.

The provider-agnostic step implementations live in
:mod:`omnigent.onboarding.sandboxes`.
"""

# Modified for Triune.

from __future__ import annotations

from pathlib import Path

import click

from omnigent.cli_invocation import cli_invocation
from omnigent.inner import ui
from omnigent.onboarding.sandboxes import (
    SandboxHostLauncher,
    SandboxLauncher,
    available_providers,
    get_launcher,
)


def _omnigent_repo_root() -> Path:
    """
    Locate the Triune checkout that hosts the three packages
    we build wheels for (``sdks/python-client``, ``sdks/ui``, ``.``).

    Strategy:

    1. Walk up from the current working directory looking for a parent
       that contains both ``sdks/python-client`` and ``omnigent``.
       This succeeds when the user runs ``triune sandbox …`` from
       inside a checkout.
    2. Fall back to ``Path(__file__).resolve().parents[1]`` so an
       editable install (``pip install -e .``) still works when the
       user invokes from outside the checkout.

    :returns: Absolute path to the repo root.
    :raises click.ClickException: If neither strategy finds the expected
        ``sdks/python-client`` directory.
    """
    cwd = Path.cwd().resolve()
    candidates: list[Path] = [cwd, *cwd.parents]
    # ``cli_sandbox.py`` lives at ``<repo>/omnigent/cli_sandbox.py``;
    # parents[1] is the repo root that hosts ``sdks/`` and
    # ``omnigent/``. Editable installs (``pip install -e .``) point
    # ``__file__`` into the checkout, so this branch covers the "invoke
    # from outside cwd" case. Wheel installs land in site-packages where
    # the parent check below will (correctly) miss and we raise.
    candidates.append(Path(__file__).resolve().parents[1])
    for candidate in candidates:
        if (candidate / "sdks" / "python-client").is_dir() and (candidate / "omnigent").is_dir():
            return candidate
    raise click.ClickException(
        "Could not locate the Triune repo root from "
        f"{cwd}. Pass --repo-root explicitly or run from inside a checkout."
    )


def _resolve_repo_root(repo_root: Path | None) -> Path:
    """
    Resolve a ``--repo-root`` option value to an absolute path.

    :param repo_root: User-supplied override, or ``None`` to autodetect.
    :returns: Absolute repo root path.
    :raises click.ClickException: If autodetection fails or the supplied
        path doesn't look like a checkout.
    """
    if repo_root is None:
        return _omnigent_repo_root()
    resolved = repo_root.resolve()
    if not (resolved / "sdks" / "python-client").is_dir():
        raise click.ClickException(
            f"--repo-root {resolved} doesn't contain sdks/python-client; "
            "point it at a Triune checkout."
        )
    return resolved


def _require_cli_bootstrap(launcher: SandboxHostLauncher) -> SandboxLauncher:
    """
    Reject managed-only providers up front with an actionable message.

    Some providers implement only the server-managed launch subset
    (``supports_cli_bootstrap`` is ``False``); reaching their missing
    file-shipping / streaming primitives mid-flow would surface as an
    opaque capability error after real work already ran.

    :param launcher: The resolved provider launcher.
    :returns: The same launcher narrowed to the CLI bootstrap contract.
    :raises click.ClickException: When the provider has no CLI
        bootstrap flow.
    """
    if not launcher.capabilities.cli_bootstrap or not isinstance(launcher, SandboxLauncher):
        raise click.ClickException(
            f"The '{launcher.provider}' provider supports server-managed "
            "sessions only — create one with "
            '`POST /v1/sessions {"host_type": "managed"}` (or the Web '
            "UI's New Sandbox option) against a server configured with "
            f"`sandbox.provider: {launcher.provider}`."
        )
    return launcher


def _normalize_server_url(server_url: str) -> str:
    """
    Validate and normalize a ``--server`` value.

    Validation runs at the CLI boundary so a malformed URL fails
    BEFORE any sandbox work — without it, a scheme-less value (e.g.
    ``//myapp.databricksapps.com``, a paste artifact) sails through
    provisioning, wheel build, and ship, and only explodes at the
    final in-sandbox ``triune login`` step.

    :param server_url: Raw ``--server`` value, e.g.
        ``"https://myapp-123.aws.databricksapps.com/"``.
    :returns: The URL without its trailing slash (a trailing slash
        breaks server-side URL joins).
    :raises click.ClickException: If the value does not start with
        ``http://`` or ``https://``.
    """
    normalized = server_url.rstrip("/")
    if not normalized.startswith(("http://", "https://")):
        raise click.ClickException(
            f"--server must be a full URL including the scheme, e.g. "
            f"https://{normalized.lstrip('/')} — got {server_url!r}."
        )
    return normalized


def _print_ready_banner(provider: str, sandbox_id: str, server_url: str) -> None:
    """
    Print the final "sandbox ready" instructions after a create.

    :param provider: The provider the sandbox was created with.
    :param sandbox_id: The sandbox the host is running in.
    :param server_url: Server URL for the connect hint (``--server``
        is required on create, so it is always known here).
    """
    ui.console.print()
    ui.success("Sandbox ready.")
    ui.console.print()
    from omnigent.util.server_url import display_server_url

    ui.kv("Sandbox", f"{sandbox_id}  (provider: {provider})")
    # Display form (workspace /omnigent URL); the suggested command below
    # keeps the wire URL — both round-trip, but the command is what runs.
    ui.kv("Server", display_server_url(server_url))
    ui.console.print()
    click.echo("To register the sandbox as a host with your server:")
    click.echo(
        f"  omnigent sandbox connect --provider {provider} --sandbox-id {sandbox_id} "
        f"--server {server_url}\n"
    )


@click.group("sandbox")
def sandbox() -> None:
    """
    Run a Triune host inside a remote sandbox.

    \b
    Subcommands:
      create   Provision a sandbox + bootstrap Triune into it.
      connect  Register the sandbox as a host with your server (runs
               `triune host` in the sandbox).

    \b
    Provider notes:
      modal    Sandboxes live at most 24 hours (platform cap). Needs
               `pip install 'omnigent[modal]'` + `modal token new`.
      daytona  No lifetime cap (idle auto-stop is disabled). Needs
               `pip install 'omnigent[daytona]'` + DAYTONA_API_KEY.
               Free-tier (Tier 1/2) orgs only reach allowlisted
               domains, so `connect` needs an allowlisted --server
               (see deploy/daytona/README.md).
      islo     Uses the built-in HTTP client. Needs ISLO_API_KEY
               (and optionally ISLO_BASE_URL for non-default API
               endpoints).

    For provider-side sandbox lifecycle (list / status / delete /
    start / stop), use the provider's own CLI or dashboard directly
    (e.g. `modal sandbox list`).
    """


@sandbox.command("create")
@click.option(
    "--provider",
    type=click.Choice(available_providers()),
    required=True,
    help="Sandbox provider to use.",
)
@click.option(
    "--sandbox-id",
    "sandbox_id",
    default=None,
    hidden=True,
    help="Attach to an existing sandbox by id (skip provisioning).",
)
@click.option(
    "--name",
    "sandbox_name",
    default=None,
    help="Label for the new sandbox.",
)
@click.option(
    "--server",
    "server_url",
    required=True,
    help="Server URL the sandbox will register with.",
)
@click.option(
    "--repo-root",
    "repo_root",
    type=click.Path(file_okay=False, path_type=Path),
    default=None,
    help="Path to the Triune checkout.",
)
@click.option(
    "--no-auth",
    "skip_auth",
    is_flag=True,
    default=False,
    # Databricks-flow option — hidden from --help pending removal.
    hidden=True,
    help=(
        "Skip the in-sandbox server login. Providers that can't "
        "forward the callback port (e.g. modal) skip it automatically."
    ),
)
def sandbox_create(
    provider: str,
    sandbox_id: str | None,
    sandbox_name: str | None,
    server_url: str,
    repo_root: Path | None,
    skip_auth: bool,
) -> None:
    """
    Provision a sandbox and ship Triune into it.

    Builds wheels from your local checkout and installs them in the sandbox.
    Providers with local port forwarding also run ``triune login`` inside
    the sandbox, with the browser step on this machine.

    After this finishes, run ``triune sandbox connect`` to register
    the sandbox as a host with your server.
    """
    from omnigent.onboarding.sandboxes import (
        DEFAULT_SANDBOX_NAME,
        bootstrap_sandbox_host,
        derive_workspace,
    )

    app_url = _normalize_server_url(server_url)
    launcher = _require_cli_bootstrap(get_launcher(provider, server_url=app_url))
    # The in-sandbox login only exists for providers that can forward
    # the browser's callback port — others skip it automatically, no
    # --no-auth acknowledgement required.
    if not launcher.capabilities.local_port_forward:
        skip_auth = True
    sandbox_id = bootstrap_sandbox_host(
        launcher,
        sandbox_id=sandbox_id,
        sandbox_name=sandbox_name or DEFAULT_SANDBOX_NAME,
        server_url=app_url,
        workspace=derive_workspace(app_url) if not skip_auth else None,
        repo_root=_resolve_repo_root(repo_root),
        skip_auth=skip_auth,
    )
    _print_ready_banner(provider, sandbox_id, app_url)


@sandbox.command("auth", hidden=True)
@click.option(
    "--provider",
    type=click.Choice(available_providers()),
    required=True,
    help="Sandbox provider to use.",
)
@click.option(
    "--sandbox-id", "sandbox_id", required=True, help="Sandbox to re-authenticate inside."
)
@click.option(
    "--server",
    "server_url",
    required=True,
    help=(
        "Server URL to log the sandbox in to. The in-sandbox "
        f"`{cli_invocation()} login` infers the fronting Databricks workspace "
        "from it automatically."
    ),
)
def sandbox_auth(
    provider: str,
    sandbox_id: str,
    server_url: str,
) -> None:
    """
    Run the server login inside the sandbox (``triune login``).

    Use this when the runner inside the sandbox starts failing because
    its cached OAuth grant expired (~90 days). Strictly faster than
    ``triune sandbox create --sandbox-id`` because it skips wheel
    build / ship / pip install — it only re-authenticates.
    """
    from omnigent.onboarding.sandboxes import derive_workspace, login_app_oauth_in_sandbox

    app_url = _normalize_server_url(server_url)
    workspace = derive_workspace(app_url)
    launcher = _require_cli_bootstrap(get_launcher(provider, server_url=app_url))
    login_app_oauth_in_sandbox(
        launcher,
        sandbox_id,
        server_url=app_url,
        workspace=workspace,
    )
    ui.console.print()
    ui.success("Sandbox logged in.")
    ui.console.print()


@sandbox.command("connect")
@click.option(
    "--provider",
    type=click.Choice(available_providers()),
    required=True,
    help="Sandbox provider to use.",
)
@click.option("--sandbox-id", "sandbox_id", required=True, help="Sandbox to register as a host.")
@click.option(
    "--server",
    "server_url",
    required=True,
    help="Server URL the sandbox will register with.",
)
@click.option(
    "--host-name",
    "host_name",
    default=None,
    help=(
        "Name to register the sandbox as. Defaults to the sandbox's hostname. "
        "The server's hosts table is keyed on (owner, name), so sandboxes "
        "sharing a hostname collide; pass a unique value per sandbox."
    ),
)
def sandbox_connect(
    provider: str,
    sandbox_id: str,
    server_url: str,
    host_name: str | None,
) -> None:
    """
    Register the sandbox as a host with your server.

    Runs ``triune host --server <url>`` inside the sandbox — the
    host resolves its own credentials (a stored ``triune login``
    token or ambient Databricks credentials). The remote command holds a
    WebSocket open until interrupted — Ctrl-C tears down the
    foreground transport and the remote process.

    Pass ``--host-name <label>`` when registering multiple sandboxes —
    sandboxes that share a hostname collide on the server's
    (owner, name) primary key.
    """
    from omnigent.onboarding.sandboxes import connect_sandbox_host

    app_url = _normalize_server_url(server_url)
    launcher = _require_cli_bootstrap(get_launcher(provider, server_url=app_url))
    connect_sandbox_host(
        launcher,
        sandbox_id,
        server_url=app_url,
        host_name=host_name,
    )
