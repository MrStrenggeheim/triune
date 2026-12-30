"""Background daemon entry point for auto-launched host processes.

Spawned by ``_ensure_host_daemon`` in ``cli.py`` when ``run`` /
``claude`` / ``codex`` register this machine as a host. Runs the same
:class:`HostProcess` loop as ``triune host``.

Two modes:

- ``--server <url>``: connect to an existing (remote or local) Triune server.
- ``--local``: this daemon owns a local Triune server — start (or reuse) a
  persistent background ``triune server`` on loopback and connect to
  it. The CLI discovers the resulting URL via the local-server pidfile.
"""

# Modified for Triune.

from __future__ import annotations

import argparse
import logging
import os
import time


def main() -> None:
    """Parse args and run the host process.

    Exactly one of ``--server <url>`` or ``--local`` must be given. In
    ``--local`` mode the daemon starts/reuses the background local AP
    server itself and connects to that.

    :returns: None.
    :raises SystemExit: If neither / both of ``--server`` and ``--local``
        are provided.
    """
    parser = argparse.ArgumentParser(
        description="Background host daemon",
    )
    parser.add_argument(
        "--server",
        default=None,
        help="AP server URL to connect to (remote or local).",
    )
    parser.add_argument(
        "--local",
        action="store_true",
        help="Start (or reuse) a local Triune server and connect to it.",
    )
    args = parser.parse_args()

    from triune.process_logging import (
        configure_process_logging,
        ensure_stdio_survives_unencodable_output,
    )

    # The daemon's stdio is its log file; on a legacy code page (Windows ANSI)
    # the connect loop's ✓/⚠ glyphs would raise UnicodeEncodeError and drop the tunnel.
    ensure_stdio_survives_unencodable_output()
    log_path = configure_process_logging("host", force=True)

    from triune.host.crash_reporting import install_host_crash_hooks, set_host_exit_context

    install_host_crash_hooks(enable_faulthandler=True)

    if args.local == bool(args.server):
        # Both or neither — the CLI always passes exactly one; fail loud.
        parser.error("exactly one of --server <url> or --local is required")

    from triune.host.daemon_lifecycle import (
        DAEMON_CONFIG_SIG_ENV_VAR,
        DaemonLifecycleLock,
        HostDaemonRecord,
        normalize_daemon_target,
        write_daemon_record,
    )
    from triune.util.server_url import ServerUrl

    server_url = None if args.local else ServerUrl(api_base=args.server).api_base
    daemon_target = normalize_daemon_target(server_url)
    set_host_exit_context(daemon_target=daemon_target)
    lifecycle_lock = DaemonLifecycleLock.for_target(daemon_target)
    claim = lifecycle_lock.try_acquire()
    if claim is False:
        logging.getLogger(__name__).info(
            "Another host daemon already claimed target %s; exiting", daemon_target
        )
        return

    try:
        from triune.host.identity import load_or_create_host_identity

        identity = load_or_create_host_identity()
        mode = "local" if args.local else "server"
        record = HostDaemonRecord(
            pid=os.getpid(),
            target=daemon_target,
            mode=mode,
            server_url=server_url,
            log_path=str(log_path),
            started_at=int(time.time()),
            host_id=identity.host_id,
            config_sig=os.environ.get(DAEMON_CONFIG_SIG_ENV_VAR),
        )
        write_daemon_record(record, update_legacy_pidfile=True)

        if server_url is None:
            # The daemon owns the local server: start/reuse it, then connect.
            from triune.host.local_server import ensure_local_triune_server

            server_url = ensure_local_triune_server().url

        from triune.host.connect import run_host_process

        run_host_process(
            server_url=server_url,
            daemon_target=daemon_target,
            lifecycle_lock=lifecycle_lock,
        )
    finally:
        lifecycle_lock.release()


if __name__ == "__main__":
    main()
