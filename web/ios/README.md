# Triune iOS

<!-- Modified for Triune. -->

Triune is a free SwiftUI and WKWebView companion for iPhone and iPad.
Sign in with an existing account on your own Triune server.
Agents run on the connected host.

## Development

Open `Triune.xcodeproj` in Xcode 26 or newer and run the `Triune` scheme on an iPhone or iPad simulator running version 26 or later.

Debug permits HTTP development and servers without a mobile companion profile.
Remote servers must advertise a recognized authentication mode in a valid Triune manifest even in Debug.
Only local Debug fixtures on loopback can load when discovery fails.
See [Release](RELEASE.md) for signing, App Store metadata, test commands and device checks.

## Native workspace

Serve the web client from the same checkout as the app.
In **Connect to Triune**, select a saved server or enter its full address including any mount path.
Complete sign-in and any required permission prompts.
The [native controls](../../feature-map/mobile-workspace.md#native-iphone-and-ipad-workspace) activate automatically where supported.
There is no separate server switch for them.

1. [WebKit](Triune/TriuneWebView.swift) advertises `window.triuneNative.workspaceVersion` 1 with `postWorkspace` and `onWorkspaceCommand`.
   This version is independent of the [server manifest](#store-connections).
2. The [web session](../src/mobile/IOSWorkspaceSession.tsx) starts inside the companion gate with a known viewer and no login redirect pending.
   Login, registration, setup and standalone approval routes stay outside the workspace.
3. The [web bridge](../src/lib/nativeWorkspace.ts) and [Swift coordinator](Triune/NativeWorkspace.swift) exchange `ready` messages for a fresh session identifier.
   Each web component offers its state separately and hides its controls only after Swift accepts that offer.
   The composer and transcript also supply their visible bounds so neighboring panes stay usable.
4. Actions return to the current web handler with the session identifier, offer token and increasing command number.
   Stale or repeated commands are rejected.
   Acceptance means the handler took the action for processing.
   Check the chat for delivery confirmation.

An older app or page without a compatible bridge keeps the web interface.
Competing components, an unsupported state or an oversized offer leave the affected controls in the web view.
Web dialogs can suspend native controls until they close.
The same web workspace keeps the draft, queue and active turn throughout the change.

### Workspace device checks

Use an isolated test server with synthetic chats, a disposable file and a mock agent.
Repeat with light and dark appearance, larger text, VoiceOver, increased contrast and Reduce Motion.

1. On iPhone, search Chats, open a conversation and type a draft with the software keyboard.
   Go back to Chats and reopen it.
   Check for one title, one editor and the same draft.
2. Tap the title, open a file beside chat and choose a vertical split when offered.
   Type a draft, tap the file and verify that the chat remains visible without taking keyboard focus.
   Show and hide the keyboard, rotate the phone and check that both panes return when space permits.
   Cancel closing an edited file and verify the edit remains.
3. On iPad, hide and restore Chats, resize the window to compact width and widen it again.
   Check the selected chat, file, draft and keyboard focus with a hardware keyboard attached.
4. On both devices, cancel a model change, then apply a supported pair.
   Open **Full composer** with a plain draft and return with **Use iOS composer**.
   Pick a test file, verify it appears in the web composer and send once.
   Paste a single sample image into the native editor and check that it attaches without replacing selected text or sending.
   Cancel the transfer or switch conversations during import and verify the image stays out of the new draft.
   Interrupt connectivity and inspect the queue and receipt before retrying.
5. Scroll away from a streaming reply and load older messages.
   Verify the visible message stays in place, select text for **Reply**, then use **Jump to latest**.
   Open rich content and return with **Back to native chat**.
6. Dismiss **Review request** and verify the request remains pending.
   Reopen it and decline once.
   Check for the confirmed decision on the original request and in Notifications.
   If delivery is unconfirmed, check Approvals in that chat before acting again.
7. Open **Settings**, change density and visit **Open full settings**.
   Switch test servers and verify the old chat and its actions disappear.
   Connect to a compatible server serving an older web client and check that web navigation and sending still work.

## Store connections

Release requires HTTPS for all server connections, including saved addresses, deep links and managed servers.
Enter a host and optional mount path without credentials, queries or fragments.
The app uses the address you choose without probing for or adding a mount.
A saved address with a query stays on the device but cannot open automatically.
Enter the full address of a supported server to connect.
Before loading the web app or opening the sign-in sheet, the client requests `/.well-known/triune.json` at that origin without following redirects.
Release requires a successful `application/json` response with a positive integer `manifest_version` and the following fields.

- `auth.mode` must be `accounts` or `oidc`.
  OIDC requires the [iOS redirect and a recognized session cookie](#oidc-sign-in).
- `mobile_companion.version` must be the number 1.
  Supply a nonblank operator and 1–24 recipients, each at most 100 Unicode code points.
  Control and format characters, private or unassigned characters and line or paragraph separators invalidate the disclosure.
- `privacy_url` must identify a public HTTPS page without credentials, query or fragment.
  `revision` must contain 64 lowercase hexadecimal characters.
  Release rejects demo profiles.

An invalid manifest returns the user to setup before sign-in or page loading.
These checks validate [server configuration](../../docs/mobile-distribution.md#qualify-a-server) without verifying the operator’s identity or claims.

Release sets `window.triuneNative.storeRelease` to true.
Only the Debug simulator screenshot lane accepts an anonymous, revision-free demo in the store interface.
That demo must set `privacy_url` to the literal path `/privacy/`.
It requires `-FASTLANE_SNAPSHOT` and the exact `http://127.0.0.1:<port>` in `TRIUNE_SCREENSHOT_APP_URL`, excluding port 6767.
It captures the demo permission prompt and scripted conversation under `build/preview-screenshots`.
Only Release captures belong in the listing directory.
The server web app owns the sign-in-only interface, consent, privacy and reporting controls.
Only the active main frame on the pinned origin may call the native bridge or request camera and microphone permission.
Release also restricts main-frame pages to the selected mount.
Links to other HTTPS pages open externally when tapped.
Badge updates never ask for permission.
The first notification request can trigger the system prompt.

Use the native server menu to switch servers or return to setup.
The bridge cannot enumerate managed or recent URLs or select a different server by address.
Each origin has a separate persistent WebKit data store.
An alert tap routes only to its originating server.
The app uses local notifications and does not implement APNs or background polling.

## Reverse proxy

For a server at `https://server.example.test/triune/`, configure `TRIUNE_WEB_BASE_PATH=/triune` and enter the full HTTPS URL.
Use one trusted Triune deployment per origin because discovery, credentials and WebKit storage are scoped by origin.

| Public route                                     | Proxy requirement                                                                         |
| ------------------------------------------------ | ----------------------------------------------------------------------------------------- |
| `/.well-known/triune.json`                       | Forward to the same Triune server at the origin root without authentication or redirects. |
| `/triune/` and `/triune/c/<id>`                  | Serve the mounted app and conversation routes.                                            |
| `/triune/assets/`, `/triune/v1/`, `/triune/api/` | Forward assets, API calls, streaming responses and WebSocket upgrades.                    |
| `/triune/auth/` and `/triune/oauth/`             | Preserve sign-in, session exchange, renewal and revocation routes.                        |

Preserve the public HTTPS scheme and host.
The [server middleware](../../triune/server/app.py) accepts a forwarded prefix or a prefix stripped once at the proxy.
A manifest served only under `/triune/.well-known/` cannot satisfy the native check.
For OIDC, advertise the exact iOS redirect and cookie in the root manifest.
Connect to the full address once before using `triune://server.example.test/c/demo`.
The link identifies the host alone, so the app needs the saved mount to open `/triune/c/demo`.

## OIDC sign-in

Triune servers that sign in with OIDC (`TRIUNE_AUTH_PROVIDER=oidc`) open
their identity provider in Apple's sign-in sheet (`ASWebAuthenticationSession`),
never inside the web view. The sheet shares Safari's cookies, so an existing IdP
session, passkeys, and saved passwords work there.

Before loading a self-hosted server, the app reads its
unauthenticated `/.well-known/triune.json` manifest. Native sign-in applies
only when `auth.mode` is `"oidc"`, `auth.native_redirect_uris` lists
`io.github.mrstrenggeheim.triune.ios:/oauth/callback`, and `auth.session_cookie` is `ap_session` or `__Host-ap_session` (HTTPS only for the latter).

| Server                        | Release after discovery | Debug                           |
| ----------------------------- | ----------------------- | ------------------------------- |
| OIDC with redirect and cookie | Sign-in sheet           | Sign-in sheet                   |
| OIDC without either field     | Rejected                | Legacy ticket sign-in in Safari |
| Accounts                      | Server form in web view | Server form in web view         |
| Header, custom or no auth     | Rejected                | Existing server flow            |
| Missing manifest              | Rejected                | Loopback development only       |
| Unknown auth mode             | Rejected                | Rejected                        |

- **Connect, server switches, relaunch, deep links, and notification taps**
  reuse the session cookie if `GET <mount>/v1/me` accepts it, else renew it
  silently from the stored refresh grant (`POST <mount>/oauth/token`). Only when
  neither works does the sheet open at `<mount>/auth/login` with a PKCE challenge.
  The server redirects the sheet to `io.github.mrstrenggeheim.triune.ios:/oauth/callback` with a
  one-time code, the sheet closes itself, and the app exchanges the code and its
  verifier at `POST <mount>/auth/native-token`. The callback scheme is not in
  `Info.plist`: only the sheet receives it.
- The app installs the session as the server's own cookie (HttpOnly, SameSite=Lax,
  Secure on https, expiring with the session) in the web view's cookie store,
  confirms `/v1/me` accepts it, then loads the page. **Signing in…** with
  **Cancel** shows while renewing or signing in; Cancel, or closing the sheet,
  returns to the connect screen with the URL kept. If the sheet opened because the
  saved sign-in had expired or been ended, closing it keeps that reason on the
  connect screen. A refused sign-in (for example a disallowed email domain) shows
  the server's reason there; the next launch shows the connect screen with that
  server prefilled instead of reopening it. A failure after the sheet returns
  (exchanging its code) just asks to try again. While the next server's manifest is read, the
  previous server's page is covered.
- **While connected,** the app renews the cookie before it expires and when it
  returns to the foreground with the session due. The web app's own navigation to
  `<mount>/auth/login`, or a redirect to the IdP, is stopped: the app renews and
  reloads the page you were on. If the page asks again within 15 seconds, or the
  renewal fails, **Sign in again?** names the cause (expired, ended by the server,
  sign-in required) and only **Sign In** opens the sheet. An unreachable server
  shows the connection error instead.
- **Sign out** (the web app's `<mount>/auth/logout`, **Sign Out** in the native
  server menu) forgets the
  grant, clears the session cookie, stops reopening that server on launch, and
  shows "You're signed out of <host>." The grant is revoked at
  `POST <mount>/oauth/revoke` as a best effort. Safari stays signed in to the
  IdP, so the next sign-in may finish without a prompt.

The refresh grant is stored per server origin in the Keychain (service
`io.github.mrstrenggeheim.triune.ios.oidc`, this device only, never synced). Debug builds add a
floating **Debug** menu on these connections with **Clear Session Cookie** and
**Clear Refresh Token**.

### Manual verification

Run an OIDC server whose manifest lists the app's redirect (for example
`deploy/docker` with Keycloak, or Google), then `just run-ios`. Debug builds
allow `http://` servers.

1. Connect: a system alert asks to use the host to sign in, then the sheet shows
   the IdP and closes itself after sign-in, signed in. The IdP never appears in
   the web view.
2. Select **Cancel** during **Signing in…**, or close the sheet: the connect
   screen returns with the URL. Retry works.
3. Sign in with a disallowed account: the connect screen shows the server's
   reason, and relaunch shows the connect screen with the URL prefilled instead
   of the sheet.
4. Relaunch: signed in with no sheet. Revoke the grant first (or **Debug → Clear
   Refresh Token** and **Clear Session Cookie**), then relaunch: the sheet opens
   directly.
5. **Debug → Clear Session Cookie**, then leave and reopen the app (or wait past
   the cookie's expiry): the session renews silently.
6. **Debug → Clear Refresh Token**, then **Clear Session Cookie**, then reload:
   **Sign in again?** says "Sign in to <host> to continue."
7. Sign out from the web app’s settings or the native menu and check for
   "You're signed out of <host>.", and relaunch doesn't reconnect.
8. An accounts-mode server, `http://localhost:6767` (header mode), and an older OIDC
   server (ticket sign-in) remain available in Debug.

## Managed app configuration

An administrator can preset the server URLs the app offers via a managed app
configuration, so managed users pick their organization's server from the connect
screen instead of typing a URL. See
[`docs/managed-app-configuration.md`](docs/managed-app-configuration.md) for the
published specification (keys, error codes, sample payload) — that document is
what administrators read, so keep it in sync with `ManagedConfiguration.swift`.

Two delivery channels are supported: a `com.apple.configuration.app.managed`
declaration (preferred — validated, with errors reported back to the admin) and
the classic `com.apple.configuration.managed` defaults key (any MDM, no error
reporting).
A nonempty declarative list takes precedence over the classic list.

Preset servers appear alongside manual entry.
Selecting one can save it as the last server and add it to recents.
Withdrawing a preset leaves previously selected addresses intact.

The real payload arrives over declarative device management, which the Simulator
cannot do at all — it has no MDM enrollment and `simctl` has no profile-install
command. To exercise the UI, pass the DEBUG-only launch argument:

```
--triune-managed-servers https://one.example.com,https://two.example.com
```

Set it in the scheme's arguments (Product › Scheme › Edit Scheme › Run ›
Arguments) for a manual run; `ManagedServersUITests` uses the same seam. To drive
it from the command line, ask `xcodebuild` where the app is rather than guessing
a DerivedData path — there are usually several, and installing a stale one looks
exactly like the feature not working:

```sh
cd web/ios
DEVICE='platform=iOS Simulator,name=iPhone 17'
xcodebuild build -project Triune.xcodeproj -scheme Triune -destination "$DEVICE" -quiet
APP="$(xcodebuild -project Triune.xcodeproj -scheme Triune -destination "$DEVICE" \
  -showBuildSettings | awk -F' = ' '/ BUILT_PRODUCTS_DIR/{print $2; exit}')/Triune.app"

xcrun simctl boot 'iPhone 17' 2>/dev/null
xcrun simctl install booted "$APP"
xcrun simctl launch booted io.github.mrstrenggeheim.triune.ios --triune-reset-state \
  --triune-managed-servers 'https://triune.corp.example.com,https://second.example.test/triune'
```

To exercise the real configuration plumbing instead of a test seam, push a classic
configuration into the app's own defaults — this is the same key an MDM writes, so
nothing about the app's code path is faked:

```sh
xcrun simctl spawn booted defaults write io.github.mrstrenggeheim.triune.ios com.apple.configuration.managed \
  '{ serverUrls = ("https://triune.corp.example.com", "https://second.example.test/triune"); }'
xcrun simctl terminate booted io.github.mrstrenggeheim.triune.ios
xcrun simctl launch booted io.github.mrstrenggeheim.triune.ios

# Simulate an administrator changing it later: rewrite the key, then leave and
# re-enter the app. Out-of-process writes don't notify the app, so the list is
# re-read when it next becomes active.
xcrun simctl spawn booted defaults delete io.github.mrstrenggeheim.triune.ios com.apple.configuration.managed
```

The declarative channel cannot be exercised this way; only a real enrolled device
can deliver a declaration. Decoding and validation are covered without any device management
by `ManagedConfigurationTests`. Verifying that a real configuration is delivered,
and that a bad value reports back to the admin console, requires a supervised
device enrolled in an MDM that supports declarative app configuration.

## Deep links

A `triune://<hostname>/c/<session_id>` link opens a conversation on the named server.

`triune://server.example.test/c/conv_abc` opens `https://server.example.test/c/conv_abc`.

Only Debug infers HTTP for loopback.
The link carries the host, optional port and `/c/<session_id>`.
A known server supplies its saved mount.
Release opens unknown hosts at the origin root after consent.

**Handling** (single window, unlike the desktop's multi-window):

- If the app is already on the link's server, the SPA router navigates
  **in-place** (no reload) — the path is deferred until the page finishes
  loading, so a cold-start link to the saved server isn't lost.
- A **known** server (in recents or the saved default) the app isn't currently
  on is switched to, loading the conversation directly; no prompt.
- A **never-connected** server prompts with a native confirmation — pinning a
  new origin is a privilege grant (notifications, badge, mic), so a clicked
  link must not silently connect to an attacker-chosen server.
  The app requests the manifest only after consent.

The conversation path never enters the saved server URL or recents (only the
load URL carries it), so a later deep link resolves against a clean server
identity. The scheme is registered via `CFBundleURLSchemes` in both Info plists;
test from the simulator with `xcrun simctl openurl booted 'triune://...'`.
The web UI must be rebuilt (`pnpm --filter web run build`) for the SPA's `onOpenPath`
subscriber to be present in the served bundle.
