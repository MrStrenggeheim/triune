"""Process entry point used by launchd and systemd host services."""

# Modified for Triune.

from __future__ import annotations

import argparse
import time

import click

from triune.host import HOST_FATAL_EXIT_CODE

# How often a service host waiting behind another daemon checks whether it still runs.
_STANDBY_POLL_S = 60.0


def _wait_while_server_is_served(server: str) -> None:
    """Wait for a live daemon serving this exact URL to stop."""
    from triune.cli import _daemon_owner_is_live, _find_daemon_record, _resolve_host_server
    from triune.host.daemon_lifecycle import normalize_daemon_target

    target = normalize_daemon_target(_resolve_host_server(server))
    announced = False
    while (sibling := _find_daemon_record(target)) is not None and _daemon_owner_is_live(sibling):
        if not announced:
            click.echo(
                f"Host daemon pid {sibling.pid} already serves {target}; waiting until it stops.",
                err=True,
            )
            announced = True
        time.sleep(_STANDBY_POLL_S)


def main() -> int:
    """Run the foreground host command and normalize permanent failures."""
    parser = argparse.ArgumentParser(description="Triune host service")
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("--server", help="Remote Triune server URL.")
    mode.add_argument("--local", action="store_true", help="Run a local Triune server.")
    args = parser.parse_args()

    from triune.cli import cli

    server = "" if args.local else args.server
    try:
        if server:
            _wait_while_server_is_served(server)
        cli.main(
            args=["host", "--server", server, "--non-interactive"],
            prog_name="triune",
            standalone_mode=False,
        )
    except click.ClickException as exc:
        exc.show()
        return exc.exit_code
    except click.Abort:
        click.echo("Aborted!", err=True)
        return 1
    except SystemExit as exc:
        code = exc.code if isinstance(exc.code, int) else 1
        # A permanent auth/config failure should leave the service enabled but
        # stopped instead of entering a supervisor restart loop.
        return 0 if code == HOST_FATAL_EXIT_CODE else code
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
