# Isolated Vault browser for the private preview

The preview opens a disposable Chromium process for one explicit sign-in.
The [owner flow](../../../feature-map/preferences.md#website-sign-in) uses only standard HTTPS on port 443.
The worker supports same-origin HTML sign-in forms with a native POST.
JavaScript-dependent flows, one-time code fields and repeated password forms require manual sign-in.

## Trust boundary

The Vault stays encrypted at rest.
After confirmation, the relay sends the selected username and password through the private worker socket.
The preview server, the worker and the approved website therefore handle those values in memory.
Protect the API account, the private HTTPS gateway and the host as trusted components.
Keep HTTP body logging, WebSocket frame tracing, Playwright traces, recordings and browser debugging disabled.

The worker accepts one request stream on standard input and returns fixed status messages or checked JPEG frames on standard output.
The browser UI has no reconnect token, chat transport, shared profile or browser debugging endpoint.
Only one worker connection runs at a time.
The relay expires after five minutes or one minute without interaction.
The service enforces a separate 330-second lifetime.

## Provision on Ubuntu

Use an administrator account for installation.
Keep the socket disabled during initial setup and updates.

1. Create a dedicated system user and group named `triune-vault-browser` with no login, no other memberships and no writable home.
2. Create root-owned `/opt/triune-vault-browser` and install a Python virtual environment at `venv` using the checkout's pinned Playwright version.
   Install the matching full Chrome for Testing distribution and its Linux dependencies.
   The executable must be `/opt/triune-vault-browser/chromium/chrome`.
   Keep the executable and all parent directories inaccessible for modification by either service account.
3. Install `worker.py` and `protected-login.js` together under `/opt/triune-vault-browser`.
   Install `apparmor-profile` as `/etc/apparmor.d/triune-vault-browser` and load that profile with `apparmor_parser -r`.
   The exception for user namespaces applies only to the installed Chromium path.
   Keep Chromium sandboxing enabled.
4. Confirm the local resolver uses `127.0.0.53` and `/run/systemd/resolve/stub-resolv.conf`.
   Check the installed user and run `nft -c -f triune-vault-browser.nft` before copying that file to `/etc/triune-vault-browser.nft`.
   Review the positive UID jump and the public TCP/443 and DNS exceptions.
   The table manages only this worker's traffic.
5. Install both service units and the socket unit under `/etc/systemd/system`.
   Check `SocketUser=agent` matches the preview API user.
   Reload systemd, start `triune-vault-browser-network.service` and inspect `nft list table inet triune_vault_browser`.
   Restart this network service after any firewall reload that removes the table.
   Keep the socket stopped until the rules are present.

## Test before enabling

Temporarily put `test_worker.py` beside the installed worker.
Install `verify.conf` only at `/run/systemd/system/triune-vault-browser@verification.service.d/verify.conf`.
This overrides the command and standard streams for that test instance while preserving the worker's confinement.
Run `systemctl daemon-reload`, then `systemctl start triune-vault-browser@verification.service`.
Check the result after exit with `systemctl show triune-vault-browser@verification.service -p Result -p ExecMainStatus`.
Require a successful result and exit status zero.
Remove the temporary test file and drop-in and reload systemd again.

Enable `triune-vault-browser.socket` only after successful checks.
Confirm `/run/triune-browser/preview.sock` belongs to the API user with mode 0600.
Configure only the private preview API with `TRIUNE_VAULT_BROWSER_SOCKET=/run/triune-browser/preview.sock` and its exact HTTPS `PREVIEW_ORIGIN`.
Include that origin in `OMNIGENT_WS_ALLOWED_ORIGINS`.
Restart the preview API.
Check that the authenticated GET on `/v1/vault/browser` reports availability.
The WebSocket at the same path requires the exact origin, a matching host or the local API authority rewritten by Vite, and a current Vault binding and revision.

## Disable

Remove `TRIUNE_VAULT_BROWSER_SOCKET` from the preview API environment and restart the API.
Disable and stop the socket, then wait for remaining instances to exit.
Leave the restricted firewall rules in place while the worker account or any worker process remains.
Without an enabled service, the Vault still offers manual copy.
