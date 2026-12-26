# Hosts in Settings

Hosts shows the connection status of the user's own non-sandbox machines.
Offline machines show when the server last saw them.
See the [Hosts design decision](../.holz/records/hosts-settings-lightweight-management.json).

## How to get to it

- Open **Settings → Hosts**, immediately above **Harnesses**, or open `/settings/hosts` directly.
- In the command palette, choose **Settings: Hosts**.
- Select a machine to see its details and system information, edit its name, or open **Harnesses** for that machine.
- Where available, open **Update instructions** next to the version for copyable commands to run on the machine.
- Use **Add** to open the existing connection wizard for the current server.
  When a new machine connects, check that it appears in Hosts.
- Open an offline machine to see **Reconnect** guidance or explicitly confirm removal.

## Verify it

Use the [browser scenario](../tests/browser_ui/chat/test_hosts_settings.py) against a matching built SPA.
It uses synthetic host records and connection events in Chromium on desktop light and touch phone dark.
Use only a disposable machine and server for a separate end-to-end CLI connection check.

```sh
heavy-job -- .venv/bin/python -m pytest -q tests/browser_ui/chat/test_hosts_settings.py \
  --browser chromium --browser-ui-skip-build --output artifacts/hosts-dec21/browser
```

1. Open Hosts from Settings and check the direct route after reload.
   Check for status dots and last-seen time on offline rows.
   Open a long host name on the phone and check that it wraps within the page.
2. Rename a host, recover after a failed save, and reload to verify persistence.
   Open the version's update instructions and check the local command and reconnect guidance.
   Open Harnesses and confirm that the machine you opened is the selected tab.
3. Use Add, verify that the command names the current server, and simulate a new connection.
   Check that the new machine becomes available without a page reload.
4. Open Reconnect on an offline host and check the instructions.
   Cancel removal and verify the host remains, then confirm removal and check the updated list.
   If a machine reconnects during removal, check that it remains and that confirmation becomes disabled.
5. Open a Harnesses link to an offline or missing host.
   Check that adding a harness is unavailable until you explicitly pick an online machine’s tab.

See [Login and host authentication](login-and-host-auth.md) for CLI sign-in and daemon lifecycle checks.
