# Triune Android

<!-- Modified for Triune. -->

Triune for Android is a free companion for existing accounts on a self-hosted Triune server.
The native Kotlin app handles setup, sign-in, notifications and files.
The selected server supplies the web interface.

## Store review build

The provisional Android application ID is `io.github.mrstrenggeheim.triune.android`, version 0.2.0, build 1.
Gradle accepts `-PversionCode` values from 1 through 2,100,000,000 inclusive.
Confirm package ownership before signing.
This ID has separate app storage and requires a fresh connection.
The client does not import prior settings, accounts or credentials.

| Requirement         | Release                        | Debug                                    |
| ------------------- | ------------------------------ | ---------------------------------------- |
| Server              | Self-hosted HTTPS              | HTTPS or local development HTTP          |
| Server manifest     | Mobile companion version 1     | Optional                                 |
| Server picker       | Native setup and recovery menu | Also available in the web picker         |
| Workspace OAuth     | Disabled                       | Optional with a registered public client |
| Privacy and support | Setup → About when configured  | Web interface                            |

Before loading the web app or starting sign-in, Release checks `/.well-known/triune.json` on the selected HTTPS origin.
These checks validate the server’s configuration.
They cannot establish who operates the server or verify its claims.

- Return a successful JSON response (`application/json` or an application subtype ending in `+json`) with an integer `manifest_version` of at least 1.
- Set `auth.mode` to `accounts` or `oidc`.
  OIDC requires the exact Android callback below and either `__Host-ap_session` or `ap_session`.
- Supply a [live disclosure](../../docs/mobile-distribution.md#qualify-a-server) with numeric `mobile_companion.version` 1 and a 64-character lowercase hexadecimal `revision`.
  Omit `demo` or set it to `false`.
- Include a nonblank `operator` and 1–24 nonblank `recipients`.
  Each name may contain up to 100 Unicode code points and must exclude control, format, private-use, surrogate, unassigned and line or paragraph separator characters.
- Use a public HTTPS DNS name for `privacy_url`, without credentials, query or fragment.

A missing, invalid or unreachable manifest returns the user to setup.
The SPA handles existing-account access, consent, reporting, and server-specific privacy information.
Review requires a compatible server with synthetic data.

Setup → About always shows the installed version and build.
Release adds Privacy and Support only when the bundled [publisher site](../platform-assets/mobile-site.json) is configured.
The links open `/privacy/` and `/support/` under that site's `/triune` mount in the system browser.
The selected server's `privacy_url` is separate and cannot change these links.

Release exposes `window.triuneNative.kind === "android"` and `storeRelease === true`.
The origin-pinned message listener accepts main-frame messages only.
`getServerPicker()` returns the current origin, empty `managedServers` and `recentServers` arrays, and `canSignOut`.
`openServerSetup()` opens native selection and `signOutOfServer()` requests native sign-out.
Release ignores page requests to switch directly to a URL, including guesses of saved addresses.
Android keeps its native recovery menu when the page cannot show the picker.
Release requires Android System WebView support for origin-pinned messages and document-start scripts so the store flag is present before the page runs.

### Reverse proxies and base paths

For `https://studio.example.test:8443/triune/`, preserve the external scheme, host, port and mount.
Expose `https://studio.example.test:8443/.well-known/triune.json` without authentication or redirects.
Return a JSON response from the same Triune deployment as the app.
The Android client requests this manifest at the origin root even when the app has a base path.

Serve the SPA and its assets under `/triune/`.
Route `/triune/auth/login`, `/triune/auth/native-token`, `/triune/v1/me`, `/triune/oauth/token` and `/triune/oauth/revoke` to that server.
For OIDC, advertise the exact application callback below and a supported session cookie.
The deprecated Debug ticket flow uses origin-root routes and requires a root deployment.
Dedicate one origin to each independent server because session grants, cookies and the bridge use the origin as their trust boundary.

## Development

Use JDK 21 and the checked-in Gradle wrapper.
Building the app requires Android SDK 37, and device tasks require the SDK's `adb`.
The app targets API 36, supports API 28 and later, and emits Java 17 bytecode.
Debug allows cleartext to localhost, 127.0.0.1 and the emulator host at 10.0.2.2.
Run the verification commands below from `web/android`.

### Synthetic Debug previews

Use a fresh, unlocked Android Studio emulator with no accounts, private data, managed servers or Triune packages.
Keep outbound access blocked and discard the emulator after the run.
Use a trusted compiled SPA from the pinned checkout at `triune/server/static/web-ui` and the synced root `.venv` with aiohttp.
The [mobile review checks](../../deploy/mobile-review/README.md) cover the scripted conversation.
The task never builds the SPA or starts a model.

Run `./gradlew :app:listDevices`, then replace the placeholder below with the disposable emulator's serial.

```sh
./gradlew :app:recordScreenshots -PscreenshotEmulator='emulator-<number>'
```

The task starts its own [synthetic demo](../../deploy/mobile-review/review.py) on an ephemeral loopback port.
It maps that port only to the selected emulator with `adb reverse --no-rebind` and checks the demo manifest there before connecting.
It removes the mapping and its temporary app and test installs on exit.
If interrupted, discard the emulator before retrying.

Check the new directory under `app/build/preview-screenshots/` for `01-setup.png` and `02-chat.png`.
Expect Triune setup and the scripted paper plane chat, with no prompt sent.
These Debug previews omit the Release consent flow.
The screenshot test checks the simulator's relative `/privacy/` path on loopback.
Release still requires an absolute public HTTPS policy URL and rejects demo profiles.
Keep them out of Play metadata.
Capture and review store images separately on Release against an isolated HTTPS server with synthetic data.

## Native features

Provides native setup chrome (server entry + recent servers via
`ConnectActivity`), `WebView` loading, foreground local notifications with tap
routing back into the SPA, a best-effort app badge, edge-to-edge inset plumbing
(measured insets injected as `--triune-android-safe-area-*`, consumed by the
web inset system), correct system-back / predictive-back handling, file
downloads — including `blob:` / `data:` exports via a fetch→base64→MediaStore
bridge —
file **uploads** (`<input type=file>` via `WebChromeClient.onShowFileChooser`),
and **microphone** capture for voice input (`onPermissionRequest`, granted to
the pinned origin only, with a runtime `RECORD_AUDIO` request).

### Deliberately deferred to the web in-page fallbacks

These are iOS-only native chrome; the SPA already renders its own equivalents
when the bridge methods are absent, so the Android shell omits them for now:

- **Interactive sidebar edge-swipe drawer.** Not portable: on Android 10+ the
  system back gesture owns both screen edges, and
  `View.setSystemGestureExclusionRects()` does not apply to it. The sidebar
  opens from the in-page hamburger, exactly as in a browser tab.
- **Chat/Terminal bar.** The server renders this control.

## Databricks workspaces

This optional development integration is unavailable without an operator-supplied registration.
Workspace connections authenticate natively before the WebView loads: Android
opens public-client OAuth in the system browser, keeps the grant in Keystore-backed
encrypted storage, exchanges it for a `DBAUTH` web session, and installs that
session into a persistent AndroidX WebKit profile scoped to the workspace origin,
optional `o`, and client ID. Databricks Apps keep their existing inline platform
SSO. In Debug, other OIDC servers sign in natively when their manifest lists the app's
redirect (see [OIDC sign-in](#oidc-sign-in)), and otherwise keep the ticket/poll
flow.

The system WebView must support AndroidX WebKit's multi-profile feature; the app
fails closed rather than putting workspace cookies in the process-wide default
profile. Expired web sessions recover from the retained native grant, and local
workspace sign-out clears both that grant and its profile before reconnecting.
Build/redirect setup and the security model are documented in
[`docs/databricks-oauth.md`](docs/databricks-oauth.md).

A Databricks workspace serves its own landing page at the root and mounts the
Triune SPA at `/triune`, so the shell rewrites a **bare** workspace root to
that mount (`Origins.databricksWorkspaceUiUrl`):

- `https://example-workspace.cloud.databricks.com` →
  `https://example-workspace.cloud.databricks.com/triune`
- `?o=<org>` and any fragment are preserved; a URL that already carries a path
  (a deep link, or `/triune` itself) is left alone.

The rewrite happens when the pinned server URL is read
(`ServerStore.currentServerUrl`), and in all three `TriuneWebViewClient`
callbacks that can observe the WebView reaching the root, because no single one
sees every case:

- `shouldOverrideUrlLoading` — link/redirect navigations. Not called for loads
  the shell starts itself, nor for POST-driven ones.
- `onPageStarted` — every committed main-frame load, including the login chain's
  POST hand-back.
- `doUpdateVisitedHistory` — in-page routing (`pushState`/`replaceState`,
  back/forward), which loads nothing and so fires neither of the above.

Bounces are budgeted at one per app-page load (`MAX_ROOT_BOUNCES`): if a
workspace answers `/triune` with a redirect back to the root, the user stays
on the root instead of looping, and a successful app page load re-arms the
budget. They're also posted to the main looper — a `loadUrl` issued while
WebView is committing a navigation can be dropped.

Host matching is by domain (`*.databricks.com`, `*.azuredatabricks.net`) — no
probe request. `*.databricksapps.com` is excluded: Apps serve their own app at
the root and have no workspace mount. All three native shells redirect a bare
workspace root to `/triune`.

## OIDC sign-in

Triune servers that sign in with OIDC (`TRIUNE_AUTH_PROVIDER=oidc`) open
their identity provider in Auth Tab, never inside the WebView. Before loading a
server that isn't a Databricks host, the app reads its unauthenticated
`/.well-known/triune.json`. Native sign-in applies only when `auth.mode` is
`"oidc"`, `auth.native_redirect_uris` lists `io.github.mrstrenggeheim.triune.android:/oauth/callback`,
and `auth.session_cookie` is set:

| Server                                    | Release with a valid disclosure | Debug                                  |
| ----------------------------------------- | ------------------------------- | -------------------------------------- |
| OIDC with Android redirect and cookie     | Auth Tab                        | Auth Tab                               |
| OIDC without Android redirect or cookie   | Return to setup                 | Browser ticket flow (deprecated 0.3.0) |
| Accounts                                  | Hosted login                    | Hosted login                           |
| Header, custom, anonymous or missing auth | Return to setup                 | Existing web flow                      |
| Databricks workspaces and Apps            | Unavailable                     | Detected by URL                        |

- **Connect** reuses the session cookie if `GET <mount>/v1/me` accepts it, else
  renews it from the stored refresh grant (`POST <mount>/oauth/token`). Only when
  neither works does it sign in at `<mount>/auth/login` with a PKCE challenge.
  Auth Tab returns the server's redirect to `io.github.mrstrenggeheim.triune.android:/oauth/callback`
  with a one-time code, and the app exchanges it with its verifier at
  `POST <mount>/auth/native-token`. Browsers without Auth Tab open a Custom Tab,
  whose redirect reaches the app's callback receiver instead.
- The session is checked with `/v1/me`, installed as the server's own cookie
  (HttpOnly, SameSite=Lax, Secure on https, expiring with the session), and read
  back before the page loads. **Signing in…** with **Cancel** covers the page
  meanwhile, including the previous server's page during a switch.
- Only an explicit connect (Connect, a server switch, or **Sign In**) opens the
  browser by itself. A relaunch with nothing to renew shows "Sign in to <host> to
  continue." with **Sign In**. Closing the browser returns to the connect screen,
  with the reason when the saved sign-in had expired or been ended. A refused
  sign-in shows the server's reason, and an unreachable server shows the
  connection error.
- **While connected,** the app renews the cookie shortly before it expires, and
  on return to the foreground when the cookie is missing or due. A renewal that
  can't reach the server retries after 30 seconds, and none runs while the app
  is in the background. The page's own navigation to `<mount>/auth/login`, or a
  redirect to the identity provider, renews silently and reloads the page you
  were on. If the page asks again within 15 seconds, or the renewal fails, the
  app asks to sign in again and names the cause.
- **Sign out** (the web app's `<mount>/auth/logout`, **Sign Out** in the native
  server menu, or **Sign out of <server>** in the sidebar picker) forgets the
  grant, clears the session cookie, stops reopening that server on launch, and
  shows "You're signed out of <host>." The grant is revoked at
  `POST <mount>/oauth/revoke` as a best effort. The browser stays signed in to
  the identity provider, so the next sign-in may finish without a prompt. The
  sidebar picker offers the same sign-out for Databricks workspaces.

The refresh grant is stored per server origin, and the sign-in in progress is
stored so it survives Android stopping the app while the browser is open. Both
are encrypted with an Android Keystore key and never leave the device. Debug
builds add **Debug Authentication** to the native server menu on these
connections, with **Clear Session Cookie** and **Clear Refresh Token**.

### Manual verification

Run an OIDC server whose manifest lists the app's redirect, for example a local
server with `TRIUNE_AUTH_PROVIDER=oidc` against the e2e fake identity provider
(`tests/e2e_ui/auth/_fake_idp.py`). On an emulator, `adb reverse` the server's
and the identity provider's ports so Chrome and the server agree on
`http://localhost:<port>` (debug builds allow cleartext to localhost). Then
`just run-android`. Check steps 1 and 5 on a Chrome with Auth Tab and on one
that falls back to a Custom Tab.

1. Connect: the browser shows the identity provider, closes after sign-in, and
   the app is signed in. The identity provider never appears in the WebView.
2. Select **Cancel** during **Signing in…**, or close the browser: the connect
   screen returns with the URL, and retrying works.
3. Sign in with a disallowed account: the connect screen shows the server's
   reason.
4. Relaunch: signed in without the browser. The server logs one `GET /v1/me` and
   no `POST /oauth/token`.
5. Start a sign-in, run `adb shell am kill io.github.mrstrenggeheim.triune.android` while the browser
   is in front, then finish signing in: the app reopens signed in.
6. **Debug Authentication → Clear Session Cookie**: the session renews silently
   as soon as the page next calls the server. Clear it again and leave the app
   at once: reopening it renews silently too.
7. **Debug Authentication → Clear Refresh Token**, then **Clear Session Cookie**,
   then reload: "Sign in to <host> to continue." with **Sign In**.
8. Sign out from the web app's settings, the sidebar picker, and the native
   menu: "You're signed out of <host>.", and a relaunch stays on the connect
   screen.
9. In debug, also check an accounts server and a server without a manifest.
   Check the optional workspace flow only with a registered test client.

## Managed configuration (org-preset servers)

Organizations can preconfigure server URLs so users don't type one. The app
publishes an [Android managed
configuration](https://developer.android.com/work/managed-configurations)
(`app/src/main/res/xml/app_restrictions.xml`) with a single key, which any EMM
(Intune, Jamf, Workspace ONE, Google Workspace, Android Management API) can push
to enrolled devices:

| Key          | Type   | Value                                                           |
| ------------ | ------ | --------------------------------------------------------------- |
| `serverUrls` | string | Server URLs, comma- or newline-separated, most preferred first. |

```json
{ "serverUrls": "https://triune.corp.example.com" }
```

Behaviour (`ManagedConfig` + `ServerStore`):

- The URLs are **offered**, listed ahead of the user's recent servers on the
  connect screen and in the server switcher. The user still taps one to connect —
  this is true for a single URL as much as for several.
- The app never auto-connects to a preset and never skips the connect screen, so
  a policy can't silently move someone onto a different server.
- Presets are not a lock either: a user can still type any other server, and the
  one they picked stays current.
- Presets refresh when the list opens.
  Connecting to a preset saves the chosen address in the same way as manual entry.
- Unparseable entries are dropped; an entry without a scheme gets `https://`;
  same-origin duplicates collapse; the list is capped at 8.

To test without an EMM, use Google's **Test DPC** on an emulator with no
accounts (a wiped AVD):

```bash
adb install -r TestDPC_<ver>.apk      # github.com/googlesamples/android-testdpc releases
adb shell dpm set-device-owner com.afwsamples.testdpc/.DeviceAdminReceiver
```

Then Test DPC → _Managed configurations_ → pick Triune → **Load manifest
restrictions** (this renders our schema, confirming the manifest wiring) → set
`serverUrls` → **Save**. Verify the policy actually landed with:

```bash
adb shell dumpsys device_policy | grep serverUrls
```

A physical device that already has a corporate work profile can't be used for
this: Test DPC can't take over an existing managed profile, and device-owner
mode requires a device with no accounts.

### Known parity gaps

- **App badge count.** Android has no universal numeric badge API. We set
  `NotificationCompat.setNumber()` (shown by some launchers; AOSP/Pixel shows
  only a dot) and treat the notification dot as the guaranteed surface.
  `setBadgeCount(0)` is a no-op — we do not cancel notifications to clear a
  badge.

## Distribution

Release signing is off by default, even with a keystore present.
The shared `web/platform-assets/mobile-site.json` contains only `baseURL`, initially `null`.
After owner confirmation, use an HTTPS public ASCII DNS name with the exact path `/triune`, without credentials, port, trailing slash, query or fragment.
Missing, unset or invalid settings hide both links and block explicit signing.
Debug and unsigned Release remain available.

Gradle checks the setting offline before reading any signing material.
Run the [public preflight](../../docs/mobile-distribution.md) with `scripts/mobile_release_check.py --require-live-site` after publication and before distribution.
Enter its verified privacy and support URLs manually in Play Console as the privacy policy and contact website.
Only an explicitly authorized release build should use `-PtriuneSignRelease=true` with its own upload key.
See `keystore.properties.example` for the four required settings.
Upload approved bundles through Play Console.
The [draft English listing](app/src/main/play/listings/en-US/) is for review only.
Confirm review access, screenshots, permissions, Data safety and content ratings before any submission.

`stageDistributionLicenses` copies `LICENSE`, `NOTICE`, `LICENSING.md`, `MODIFICATIONS.md` and the entire `LICENSES/` directory into `app/build/generated/triuneAssets/legal/`.
It copies `mobile-site.json` unchanged into the parent assets directory when present.
With the Gradle distribution and plugins cached, you can check configuration and compare the staged files with the repository offline without an Android SDK.
Run from `web/android` with the project's Python environment available.

```sh
./gradlew --offline -Pandroid.builder.sdkDownload=false help :app:preDebugBuild :app:preReleaseBuild :app:mergeReleaseAssets
cmp ../platform-assets/mobile-site.json app/build/intermediates/assets/release/mergeReleaseAssets/mobile-site.json
(cd ../.. && .venv/bin/python -B scripts/attribution.py --check-package web/android/app/build/generated/triuneAssets/legal)
```

With the SDK installed, build the unsigned bundle and compare each packaged file with its source.

```sh
./gradlew :app:testDebugUnitTest :app:testReleaseUnitTest :app:lintRelease :app:bundleRelease
bundle=app/build/outputs/bundle/release/app-release.aab
unzip -p "$bundle" base/assets/mobile-site.json | cmp - ../platform-assets/mobile-site.json || exit 1
for source in ../../LICENSE ../../NOTICE ../../LICENSING.md ../../MODIFICATIONS.md ../../LICENSES/*.txt; do
  item=${source#../../}
  unzip -p "$bundle" "base/assets/legal/$item" | cmp - "$source" || exit 1
done
```

For manual review on a test device, check both light and dark mode.

1. Open About before connecting and check the version, build and OK button.
   Expect neither link in Debug or an unconfigured Release.
   In a configured Release, check both external browser destinations against the public preflight output.
2. Enter an HTTP address, then an HTTPS server without mobile support.
   Both should stay out of the web app and show a useful error.
   Repeat with a missing revision, one blank recipient, a demo profile and OIDC missing the Android callback.
   Each must return to setup without opening a page or launching authentication.
3. Connect to two compatible HTTPS test servers using existing accounts.
   Open the sidebar server picker and enter native setup to switch between them.
4. Verify the page sees only the current origin and empty address lists.
   A direct bridge switch must leave the selected server unchanged.
5. Sign out and check that relaunch returns to setup with recent servers still available.
