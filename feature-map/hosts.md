# Hosts in Settings

Hosts shows the connection status of the user's own non-sandbox machines.
Offline machines show when the server last saw them if a timestamp is available.
See the [Hosts design decision](../.holz/records/hosts-settings-lightweight-management.json).

## Sub-features

- `inventory` lists personal machines, connection state and harness counts, with loading, empty and retry states.
- `details` shows system information, update instructions and the selected machine’s harnesses.
- `rename` saves a display name and supports retry after a failed save.
- `connect` guides a new connection or reconnection to the current server.
- `remove` requires confirmation and blocks removal if the machine reconnects.

## How to get to it (user POV)

- Open **Settings → Hosts**, immediately above **Harnesses**, or open `/settings/hosts` directly.
- In the command palette, choose **Settings: Hosts**.
- In **Settings → Harnesses**, choose **Open Hosts** or **Open in Hosts** for the selected machine.
- Select a machine to see its details and system information, edit its name, or open **Harnesses** for that machine.
- Where available, open **Update instructions** next to the version for copyable commands to run on the machine.
- Use **Add** to open the existing connection wizard for the current server.
  When a new machine connects, check that it appears in Hosts.
- Open an offline machine to see **Reconnect** guidance or explicitly confirm removal.

## Driving it with the repro environment

Preconditions: use the [browser scenario](../tests/browser_ui/chat/test_hosts_settings.py) against a matching built SPA.
It uses synthetic host records and connection events in Chromium on desktop light and touch phone dark.
Use only a disposable machine and server for a separate end-to-end CLI connection check.

```sh
heavy-job -- .venv/bin/python -m pytest -q tests/browser_ui/chat/test_hosts_settings.py \
  --browser chromium --browser-ui-skip-build --output artifacts/hosts/browser
```

1. Open Hosts from Settings and check the direct route after reload.
   Check for status dots and last-seen time on offline rows.
   Check that a long name truncates in the phone list and wraps on the detail page.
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
6. With synthetic records, delay the host list, return an error and retry with an empty list.
   Check that loading gives way to **Retry**, then **No hosts connected yet**.

## Gotchas

- A machine without a last-seen timestamp shows **Offline** without a date.
- The list omits other users’ machines and existing managed sandboxes.
- Removing a machine detaches its chats and retires its host ID.
  Use a disposable fixture for removal.
- The browser fixture simulates connections.
  See [Login and host authentication](login-and-host-auth.md) for CLI sign-in and daemon lifecycle checks.
