# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
# Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
"""Choose how to reach a personal Triune workspace on first startup."""

from __future__ import annotations

import os
import re
import sys
from dataclasses import dataclass
from ipaddress import IPv6Address
from typing import TYPE_CHECKING
from urllib.parse import urlsplit

import click

if TYPE_CHECKING:
    from triune.host.tailscale_serve import ServePlan


@dataclass(frozen=True)
class StartupAccess:
    """A choice for this launch only, with an optional confirmed private route."""

    ssh: bool
    destination: str = ""
    share: ServePlan | None = None


def in_ssh_session() -> bool:
    return any(os.environ.get(key) for key in ("SSH_CONNECTION", "SSH_CLIENT", "SSH_TTY"))


def _ssh_choice(interactive: bool) -> StartupAccess:
    if not interactive:
        return StartupAccess(ssh=True)
    # A server cannot infer the alias or jump hosts configured on the laptop.
    alias = click.prompt(
        "SSH destination you use on your computer (optional)",
        default="",
        show_default=False,
    ).strip()
    if not alias:
        return StartupAccess(ssh=True)
    user, separator, host = alias.rpartition("@")
    if separator and not re.fullmatch(r"[\w.][\w.-]*", user):
        raise click.UsageError("Enter an SSH username without options or a password.")
    if not re.fullmatch(r"\w[\w.-]*", host):
        # ssh expects bare IPv6 addresses. Brackets would also invoke shell globbing.
        if host.startswith("[") and host.endswith("]"):
            host = host[1:-1]
        try:
            if "%" in host:
                raise ValueError("scoped address")
            host = str(IPv6Address(host))
        except ValueError as exc:
            raise click.UsageError(
                "Enter an SSH host or alias without options or a password."
            ) from exc
    return StartupAccess(ssh=True, destination=user + separator + host)


def choose_access(method: str, *, non_interactive: bool) -> StartupAccess:
    """Keep local access private unless an interactive user approves a specific route."""
    interactive = not non_interactive and sys.stdin.isatty() and sys.stdout.isatty()
    remote = in_ssh_session()
    if method in {"ask", "tailscale"} and not interactive:
        raise click.UsageError(
            "Use an interactive terminal to choose or share access, or use --access local."
        )
    if method == "ask":
        method = click.prompt(
            "Connect using",
            type=click.Choice(["local", "ssh", "tailscale"], case_sensitive=False),
            default="ssh" if remote else "local",
        )
    if method == "ssh":
        return _ssh_choice(interactive)
    if method == "local":
        return StartupAccess(ssh=remote)
    if method != "tailscale":
        raise click.UsageError("Choose local, ssh or tailscale.")

    from triune.host.local_server import (
        LocalServerStartupError,
        local_server_status,
        managed_server_auth,
    )
    from triune.host.tailscale_serve import ServeError, plan_share

    if not managed_server_auth()[1] or os.environ.get("TRIUNE_WEB_BASE_PATH", "").strip("/"):
        raise click.UsageError(
            "Guided Tailscale access requires a personal server at the root path. "
            "Keep your existing deployment settings and use SSH instead."
        )
    if local_server_status().running:
        raise LocalServerStartupError(
            "Triune is already running. Stop it with triune stop before changing access."
        )
    try:
        plan = plan_share()
    except ServeError as exc:
        click.echo(f"Tailscale is unavailable. {exc}")
        if click.confirm("Use SSH instead?", default=False):
            return _ssh_choice(interactive)
        raise LocalServerStartupError(
            "Nothing was shared. Retry when Tailscale is ready."
        ) from exc

    click.echo(f"Private address  {plan.origin}")
    click.echo("Anyone with access can use your files and terminal without a Triune login.")
    click.echo("Public certificate logs include the device name. Stop sharing with triune stop.")
    if click.confirm("Share on Tailscale while Triune runs?", default=False):
        return StartupAccess(ssh=False, share=plan)
    click.echo("Sharing declined. Checking local access.")
    return StartupAccess(ssh=remote)


def show_ssh_tunnel(web_url: str, destination: str) -> None:
    """Give the laptop a complete local-only forwarding command and matching address."""
    parts = urlsplit(web_url)
    port = parts.port or (443 if parts.scheme == "https" else 80)
    click.echo("Run on your computer and leave the connection open")
    forward = f"127.0.0.1:8767:127.0.0.1:{port}"
    click.echo(f"  ssh -N -o ExitOnForwardFailure=yes -L {forward} {destination}")
    click.echo(f"Then open http://127.0.0.1:8767{parts.path}")
