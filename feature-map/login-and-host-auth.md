# Login and host authentication
<!-- Modified for Triune. -->

Use `triune login <server-url>` to sign in, then `triune host <server-url>` to register the execution machine.
Keep the reverse proxy path in both commands, for example `https://chat.example.org/team`.
The [server URL parser](../triune/util/server_url.py) uses the API base, without a query selector.

| [Server mode](../triune/server/auth.py) | How the user signs in |
| --- | --- |
| `accounts` | Enter a Triune username and password. |
| `oidc` | Sign in through the browser and approve the CLI ticket. |
| `header` | The trusted upstream proxy supplies the authenticated identity. |

See [OIDC configuration](../deploy/README.md#single-sign-on-oidc) for issuer, client, callback and cookie settings.
The proxy must strip client-supplied identity headers and prevent direct access to the header-authenticated backend.
Keep unauthenticated single-user servers confined to a trusted local machine.

## Sub-features

- `login-auto-detect`: `triune login <url>` detects the server's sign-in mode.
- `server-url-validation` rejects unsupported selectors before changing the saved login.
- `cli-browser-ticket-consent`: an OIDC sign-in opens a ticket-specific browser
  login and then an **Authorize sign-in** page. Compare its code with the CLI,
  choose **Approve** to complete sign-in, or **Deny** to stop it. Signing in
  without approving leaves the CLI waiting. Older clients open an upgrade page
  and cannot start a new session until updated.
- `expired-credential` requires a new login when renewal is unavailable or refused.
  When a newly launched runner explicitly reports a
  pending host sign-in, its first message waits on that same runner until the
  sign-in finishes or its bounded wait expires.
- `proxy-env`: login detects the right mode even with HTTP proxy variables set.
- `host-lifecycle`: register in the foreground or background, run as a per-user
  system service, and check status, stop, stop a session, or reset the host ID.
- `personal-setup` offers a local URL, an SSH forward or an explicitly confirmed [Tailscale link](../docs/custom-fork.md#guided-personal-setup).
- `daemon-isolation` keeps host records and locks specific to the normalized server URL.
  A different base path is a separate target.
- `bearer-renewal` uses [load_token and refresh_stored_token](../triune/cli_auth.py) for the selected server.
  Clients that can renew use the login-issued grant at `/oauth/token` and persist the replacement token.
- `host-routing` sends `X-Triune-Slice-Key` only with `TRIUNE_HOST_SLICE_KEY_ENABLED=1` and an available host ID.
  The key selects a replica and conveys no identity or permission.
  The [machine telemetry header](../triune/telemetry/request_headers.py) respects `TRIUNE_DISABLE_TELEMETRY=true` and `DO_NOT_TRACK=1` independently of host routing.
- `embedded-resource-write`: an identity from a custom `AuthProvider` can
  create, rename, and reorder its own projects; unauthenticated and other users
  remain restricted.
- `embedded-auth-context`: HTTP, WebSocket, and background writes use the
  app's account mode; an embedded app must not weaken a separate accounts app.
- `desktop-oidc-browser-sign-in`: the desktop app signs in to an OIDC server in
  the system browser and never shows the identity provider inside its window.
  States: Connect with no session, Connect with a still-valid session (no
  browser), cancel mid sign-in, a refused sign-in (disallowed domain), relaunch
  (silent), session expiry while open (silent), an expired or revoked sign-in
  (back to the connect screen with the reason), and sign-out.
- `ios-oidc-browser-sign-in`: the iOS app signs in to an OIDC server in Apple's
  sign-in sheet and never shows the identity provider inside its web view.
  States: Connect with no session (sheet), Connect with a still-valid session
  (no sheet), cancel mid sign-in, a refused sign-in (disallowed domain; relaunch
  then shows the connect screen, prefilled), relaunch or a deep link (silent, or the sheet directly when nothing can renew), session
  expiry while open (silent), an expired or revoked sign-in ("Sign in again?"
  with the reason), and sign-out.
- `android-oidc-browser-sign-in`: the Android app signs in to an OIDC server in
  Auth Tab and never shows the identity provider inside its WebView. States:
  Connect with no session (Auth Tab), Connect with a still-valid session (no
  browser), cancel mid sign-in, a refused sign-in (disallowed domain), relaunch
  (silent, or "Sign in to <host> to continue." when nothing can renew), Android
  stopping the app while the browser is open, session expiry while open
  (silent), an expired or revoked sign-in ("Sign in again" with the reason), and
  sign-out.

## How to get to it (user POV)

**CLI sign-in:** `triune login <server-url>`.

**Host:** `triune host <server-url>` (or `--server`), `triune host ""` for a
local server, `--background`, `--no-open`, `--non-interactive`, and the
management commands `status`, `stop`, `stop-session`, `reset-id`, `enable`,
and `disable`.

**Web:** a harness that needs sign-in is marked in the harness picker, and a
session whose host went offline offers reconnect (see [sessions](./sessions.md)).

**Desktop:** Connect on the setup screen (or the server selector) to an OIDC
server; relaunching the app, New Window, deep links, and switching servers on a
signed-in server; the app's sign-out in Settings, **Server → Sign Out of Server**
in the native menu, and **Sign out of <server>** in the sidebar server picker.
For OIDC, the next Connect opens the system browser.

**iOS:** Connect on the connect screen to an OIDC server; a server picked in the
native server menu or the sidebar server picker; relaunching the app, deep links,
and notification taps on a signed-in server; **Sign In** in the "Sign in again?"
prompt; and sign-out from the app's settings, **Sign Out** in the native server
menu, and **Sign out of <server>** in the sidebar server picker.

**Android:** Connect on the connect screen to an OIDC server; a server picked in
the native server menu or the sidebar server picker; relaunching the app and
notification taps on a signed-in server; **Sign In** on the "Sign in to <host>"
prompt; and sign-out from the app's settings, **Sign Out** in the native server
menu, and **Sign out of <server>** in the sidebar server picker.

**Embedded API:** construct `create_app(auth_provider=...)` with the embedding
application's provider and stores, then use its authenticated REST client to
create a project, rename it, reorder projects, and read the result back.
This entry point has no CLI login step.

## Driving it with the repro environment

Preconditions: the verification instance runs a header-mode server with no
sign-in and no host daemon, so most of this feature cannot be driven there.
Use only temporary homes, synthetic users and isolated servers.

- **Isolated CLI loop:** use [cli-setup-verify](../.claude/skills/cli-setup-verify/SKILL.md),
  which drives the real `triune` binary in a PTY with a throwaway config and
  data directory, for sign-in prompts and host commands.
- **`cli-browser-ticket-consent`:** run
  `tests/e2e_ui/auth/test_oidc_login_flow.py::test_oidc_cli_ticket_completes_through_browser`
  against its isolated OIDC test server. Start `triune login <server-url>`
  with throwaway configuration, sign in in the browser, compare the code, and
  approve to complete the waiting CLI. Start a separate login and deny it to
  confirm polling stops; closing the page without deciding must leave it pending.
  Older clients should see upgrade instructions and stop polling.
- **`proxy-env`:**
  `tests/e2e/test_login_accounts_proxy_env.py::test_login_detects_accounts_auth_despite_proxy_env`
  (starts its own accounts server; run with plain `uv run pytest`).
- **Login and renewal** — run [login tests](../tests/cli/test_login.py) and [token tests](../tests/cli/test_cli_auth.py).
  Check successful login, refused renewal and preservation of the old session after a malformed response.
- **Pending host sign-in:**
  `tests/server/integration/test_session_host_launch.py::test_host_session_message_waits_for_bound_runner_before_relaunch`
  checks that the original message is forwarded once after the sign-in wait,
  without replacing the runner. The `sign_in_pending` parameter covers the
  explicit pending state; ordinary startup retains its shorter grace.
  `tests/server/routes/test_runner_connect_wait.py::test_explicit_sign_in_wait_is_bounded_and_owned`
  covers cancellation, stop, replacement, process exit and expiry. The isolated
  header-mode environment has no interactive credential source, so it cannot
  drive an actual browser reauthorization.
- **Personal setup** — run [installer](../tests/scripts/test_install_oss.py), [host](../tests/host/test_cli_host.py), [server](../tests/host/test_local_server.py), [route](../tests/host/test_tailscale_serve.py) and [lifetime](../tests/host/test_tailscale_session.py) tests.
  Verify the printed link or SSH command uses the selected port and path.
  Check decline, unavailable Serve, changed routes, certificate failure and cleanup without modifying a live tailnet.
- **Host lifecycle** — run [daemon tests](../tests/host/test_daemon_lifecycle.py).
  For a manual check, start a host against an isolated server and verify it appears for the signed-in user.
  Restart with the same home and server URL and check that its host ID is stable.
- **`embedded-resource-write` (in-process app and real stores):**
  `tests/server/test_external_account_authority.py::test_custom_auth_project_routes_without_users`.
  Run with plain `uv run pytest`; it constructs `create_app` with a custom
  provider and no local users table. It checks project writes and readback,
  missing identity (401), and another user's denied writes.
- **`embedded-auth-context` (middleware and store integration):**
  `tests/server/test_external_account_authority.py::test_external_auth_lifespan_and_websocket_writes`,
  `tests/server/test_external_account_authority.py::test_account_mode_is_isolated_between_apps`.
  These use small ASGI apps, not the full server lifecycle: they cover custom,
  header, OIDC, and no-provider contexts, plus concurrent app isolation.
  Run the existing `tests/db/test_account_authority.py` and
  `tests/server/test_account_revocation.py` alongside changes to shared account
  handling; revocation and saved-identity restrictions must still hold. Report backend
  skips separately. These are not browser or live identity-provider checks.

- **`desktop-oidc-browser-sign-in` (desktop shell, own environment):** drive the
  desktop app per `web/electron/README.md` ("OIDC sign-in through the system
  browser", Manual verification) against an OIDC server. The verification
  instance is header mode, so it can't show this. Component tests:
  `web/electron/test/oidc-auth.test.js`, `oidc-credentials.test.js`, and the
  "OIDC system-browser sign-in wiring" suite in `main.test.js`; server flow:
  `tests/server/integration/test_oidc_native_login.py`.
- **`ios-oidc-browser-sign-in` (iOS app, own environment):** drive the iOS app
  in the simulator per `web/ios/README.md` ("OIDC sign-in", Manual verification)
  against an OIDC server whose manifest lists the app's redirect. The
  verification instance is header mode, so it can't show this. Component tests:
  `web/ios/TriuneTests/OidcWebSessionTests.swift`, `OidcCredentialsTests.swift`,
  and `ServerManifestTests.swift`; server flow:
  `tests/server/integration/test_oidc_native_login.py`.
- **`android-oidc-browser-sign-in` (Android app, own environment):** drive the
  Android app on an emulator per `web/android/README.md` ("OIDC sign-in", Manual
  verification) against an OIDC server whose manifest lists the app's redirect.
  The verification instance is header mode, so it can't show this. Component
  tests: `OidcSessionControllerTest.kt`, `OidcCredentialsTest.kt`, and
  `ServerManifestTest.kt` in `web/android/app/src/test/java/io/github/mrstrenggeheim/triune/android/`;
  server flow: `tests/server/integration/test_oidc_native_login.py`.
- **Desktop sign-out (Server menu and sidebar picker):** connect the desktop to an
  OIDC server, choose **Server → Sign Out of Server**,
  and confirm every window on it returns to the server selector without a message
  and the next Connect opens the browser. An incomplete sign-out still shows an error.
  The sidebar picker's **Sign out of <server>** needs a
  server serving this checkout's web build. Component tests: the
  sign-out and connection cases in `web/electron/test/main.test.js`,
  and `web/src/shell/SidebarServerPicker.test.tsx`.

## Gotchas

- Background hosts capture their environment when started; restart the host after
  changing forwarded credentials. `host enable` saves explicitly forwarded values
  in plaintext in the per-user service definition, readable only by its owner
  (0600), so the service can retain them across logins.
- Check which server URL and account own the daemon before diagnosing a failed token renewal.
- Proxy variables in the environment can change which sign-in mode is detected.
  Reproduce with the reporter's proxy settings, including `NO_PROXY`.
- Header-mode servers, including the verification instance, never show a
  sign-in prompt. A missing prompt there proves nothing about other modes.
- An embedded app's explicitly supplied provider decides its account mode;
  the environment's default provider may differ. Test a real resource write
  through `create_app`, not only identity extraction or a standalone store.
- External authentication does not grant access to another user's resources.
  Keep the ownership checks in the journey. Project coverage alone does not
  establish every resource endpoint or a real host-registration flow.
- `--non-interactive` prevents browser launch for `host` and `start`.
  Sign in separately before running unattended.
- The iOS app also needs the server to list `io.github.mrstrenggeheim.triune.ios:/oauth/callback`
  in its manifest; an OIDC server without it keeps the ticket sign-in in Safari.
- The Android app also needs the server to list
  `io.github.mrstrenggeheim.triune.android:/oauth/callback` in its manifest; an OIDC server without
  it keeps the ticket sign-in in the browser. Browsers without Auth Tab hand the
  redirect to the app through a Custom Tab intent instead, so check both when a
  sign-in never returns to the app.
- The desktop decides OIDC from the server's manifest, so a server reached
  through a subpath proxy (manifest not at the origin root) keeps the in-window
  sign-in. Reproduce with the reporter's exact server URL.
