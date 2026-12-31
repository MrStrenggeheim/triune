# Triune mobile distribution

The 0.2.0 candidate is a free companion for an existing account on a compatible HTTPS server.
The iOS and Android apps provide native setup, account handoff and server switching around the shared workspace.
Agents, terminal commands and model calls execute on the configured host.
A server release does not publish an app.

## Client identity

| Surface | Proposed identifier | Sign-in callback |
| --- | --- | --- |
| [iOS and iPadOS](../web/ios/RELEASE.md) | `io.github.mrstrenggeheim.triune.ios` | `io.github.mrstrenggeheim.triune.ios:/oauth/callback` |
| [Android](../web/android/README.md) | `io.github.mrstrenggeheim.triune.android` | `io.github.mrstrenggeheim.triune.android:/oauth/callback` |
| [Desktop](../web/electron/RELEASING.md) | `io.github.mrstrenggeheim.triune.desktop` | A loopback redirect with an ephemeral port |

Confirm namespace control, registration and availability in both developer accounts before the first upload.
An app ID change after distribution can create a separate installation and break sign-in or stored grants.
The private-use callbacks above connect the server to the installed client.
Keep the identity provider’s registered HTTPS callback to the server separate.
Use an explicitly authorized signing identity.
Original licenses and acknowledgements travel with the distribution, independently of the seller fields.

## Publisher links

The public publisher site and the individual server privacy notice serve different purposes.
The publisher controls support, reports and requests concerning the apps.
The operator explains its own server, credentials, AI providers and retention to the user before chat.

Keep [mobile-site.json](../web/platform-assets/mobile-site.json) unset until the publisher confirms its address.
Follow the [site instructions](../deploy/mobile-site/README.md#release-output) to prepare and verify all three pages.
Use the same approved configuration for both platforms.
Until then, the Release build hides unavailable links in setup.
The configured setup screenshots show the intended published state.
An unconfigured development checkout passes offline checks but cannot pass the publishing check.
Before distribution, run the following command and use the exact resulting URLs in the consoles.

```sh
.venv/bin/python -B scripts/mobile_release_check.py --require-live-site
```

Confirm the publisher, contacts and retention terms independently.
Check the pages again from the published apps.
The live command reads the public pages without signing in or changing them.

## Qualify a server

For an owner-only internal TestFlight beta, the server can stay private if the authorized devices can reach it over trusted HTTPS.
Use isolated synthetic accounts and data.
The [iOS upload checks](../web/ios/RELEASE.md#before-either-upload) still require verified public publisher pages and a qualified review environment.

For [reviewer access](../deploy/mobile-review/reviewer-access.md), provide a separate externally reachable HTTPS server and a reusable, pre-provisioned non-admin account.
Reviewers must be able to sign in without a VPN, invitation, one-time code or operator assistance.
Keep registration and automatic provisioning unavailable to reviewers.

The store client checks the server manifest and the loaded workspace checks its disclosure.
This is a compatibility check.
A server can describe itself inaccurately.
Connect only to a server and operator the user trusts.

1. Serve the app at a trusted HTTPS origin.
   A path-mounted server also needs [origin-root manifest routing](../web/ios/README.md#reverse-proxy) without a login redirect.
   Keep the app and authenticated API under the same base path.
2. Finish initial account setup in the browser.
   Use one named account for a personal server.
   Store builds accept the built-in accounts flow or pre-provisioned OIDC members.
   Header-only, custom and anonymous deployments remain available through other clients.
   Set `TRIUNE_SHARING_MODE=off`, `TRIUNE_PUBLIC_SHARING=off` and `TRIUNE_DEFAULT_PUBLIC_SESSIONS=off`.
   Check the effective values after local overrides.
   Review prior grants separately because turning off new shares cannot cancel all prior access.
   Test the actual login path, account switch, token expiry and sign-out.
   The store client excludes account creation and the anonymous local runtime.
3. Identify the operator and every service that can receive personal data, including routing alternatives, tools, transcription and diagnostics.
   Restrict the deployment to the disclosed set and require fresh permission before a different service receives data.
   Disable services that cannot meet that condition.
4. Verify moderation, private reporting, user blocking and escalation with the operator and publisher.
   Limit the release to configurations with demonstrable controls.
   A notice, local hiding or a retired account alone cannot establish that content was filtered or data was erased.
5. Provision the [publisher inbox](../deploy/mobile-reports/README.md) on a separate protected system.
   Require a real HTTPS delivery and a matching private receipt before advertising support.
   Keep the receiving endpoint out of the public disclosure.
6. Only after these checks, supply `TRIUNE_MOBILE_COMPANION` as a JSON string in the server environment.
   Replace every example value.
   The operator and recipient names and policy URL are public.
   The destination accepts no credentials, query string or fragment.

```json
{
  "disclosure": {
    "version": 1,
    "operator": "Example Studio",
    "recipients": ["Example AI"],
    "privacy_url": "https://studio.example.com/privacy/"
  },
  "reports_url": "https://reports.example.com/intake",
  "deployment_revision": "1"
}
```

With this configuration, check the origin-root `/.well-known/triune.json` and the workspace’s `<mount>/v1/info`.
Their `mobile_companion` values should agree exactly.
Check for numeric version 1 and both accepted native redirects when using OIDC.
No profile is advertised by default.
Changes to the profile or report destination change the disclosed revision.
Change `deployment_revision` when a relevant policy, model route or processor changes without a new display name.
The store client sends that revision on mutations and the server rejects an obsolete revision before admitting the request.
The revision guards against stale consent on cooperating clients.
It cannot establish operator trust or enforce undisclosed routing behavior.
Older installations need a [separate, verified migration](managed-updater-migration.md) before switching to the renamed build.

### Mount a server with OIDC

For `https://server.example.com/triune`, set `TRIUNE_WEB_BASE_PATH=/triune`.
Forward `/.well-known/triune.json` directly to the same deployment without authentication or redirects.
Keep the workspace, assets, API, WebSocket upgrades, `/auth/` and `/oauth/` under `/triune`.
Use one trusted deployment per origin because iOS stores credentials and website data by origin.

Set `TRIUNE_OIDC_REDIRECT_URI=https://server.example.com/triune/auth/callback` and register that exact HTTPS URL with the identity provider.
The [domain default](../triune/server/oidc.py) omits the mount.
The server returns the one-time code to the installed app’s [private-use callback](#client-identity).
Provision the OIDC member in the intended workspace before native sign-in and verify browser admission rules separately.

The [mounted iOS rehearsal](../tests/server/integration/test_oidc_native_login.py) runs the application in process with a synthetic member and a mocked identity provider.
It checks discovery, code exchange, identity, renewal and revocation without exercising TLS, the reverse proxy or the iOS sign-in sheet.

```sh
heavy-job -- .venv/bin/python -B -m pytest -q --reruns 0 tests/server/integration/test_oidc_native_login.py::test_mounted_ios_oidc_session
```

### Check a deployment before inviting testers

Use the [mobile server checker](../scripts/check_mobile_server.py) with the app's exact HTTPS address.
For example, replace the sample host and mount in this command.

```sh
python3 scripts/check_mobile_server.py --live https://server.example.com/triune
```

The checker requests the origin-root manifest first.
It then checks the mounted workspace's public `/v1/info` without cookies, login, proxy forwarding or redirects.
Use `--offline` to validate saved JSON with `manifest` and `info` fields without making requests.
Never include credentials in a URL or saved response.

For a 404, verify the server version and the reverse proxy’s root route independently.
Stop before login if the disclosure is absent, invalid or inconsistent.
Verify account access, permission withdrawal, policy accuracy and a confirmed report on the actual device separately.

## Verify the build

Use a disposable checkout, the frozen dependencies and synthetic data.
Examples run from the project root using the local memory limiter when available.
The Python checks need the full Git history for provenance.
Use the equivalent resource limits on other hosts.
The commit and push hooks check paths, link targets and tracked content for inherited product names.
Only the root `NOTICE` can name the upstream project.
Run the separate attribution comparison before distributing builds.

```sh
.venv/bin/python -B scripts/update_versions.py check --expect 0.2.0
.venv/bin/python -B scripts/mobile_release_check.py
.venv/bin/python -B scripts/attribution.py
heavy-job -- pnpm --filter web run build
.venv/bin/python -B scripts/attribution.py --check-package triune/server/static/web-ui/legal
heavy-job -- .venv/bin/python -B -m unittest discover -s deploy/mobile-review -v
heavy-job -- .venv/bin/python -B -m pytest -q --reruns 0 deploy/mobile-site deploy/mobile-reports tests/server/routes/test_mobile_companion.py
```

Follow the [iOS build guide](../web/ios/RELEASE.md) and [Android build guide](../web/android/README.md).
Use [Apple's upload requirements](https://developer.apple.com/app-store/submitting/) and [Google's target API schedule](https://support.google.com/googleplay/android-developer/answer/11926878?hl=en) for the upload date.
Build both Debug and Release.
Verify upgraded devices and fresh installs alongside physical-device checks for redirects, keyboards, voice, file permissions, notifications, safe areas and accessibility.
A foreground alert is different from background push through a notification service.

Run the archive checks with a trusted local bundletool and actual exported builds.
For builds after the first, pass the recorded TestFlight build number and Play version code.
The checks expect build 1 unless you override each platform separately.

```sh
.venv/bin/python scripts/verify_mobile_binaries.py \
  --ipa Triune.ipa --ios-build 1 \
  --aab app-release.aab --android-build 1 --bundletool /path/to/bundletool.jar \
  --require-signature-markers \
  --iphone-screenshots captures/iphone --ipad-screenshots captures/ipad \
  --phone-screenshots captures/android
```

Signature markers alone do not authenticate the signing team.
Use the platform signing tools to verify certificates, provisioning and entitlements.
Review actual release screenshots against [Apple's specifications](https://developer.apple.com/help/app-store-connect/reference/app-information/screenshot-specifications/) and [Google Play's listing requirements](https://support.google.com/googleplay/android-developer/answer/9866151?hl=en).
Use real app captures in listing screenshot slots.
Keep illustrated Play artwork in its dedicated slots.

## Review and submission

- Confirm the [seller, data disclosures and remaining console entries](../deploy/mobile-site/disclosures.md).
  Complete the [privacy, support and deletion pages](../deploy/mobile-site/README.md) and verify them from outside the operator network.
- Provide reviewers with [a dedicated account and access instructions](../deploy/mobile-review/reviewer-access.md) for the full supported app using synthetic data.
  The [isolated demo](../deploy/mobile-review/README.md) illustrates the first steps and never submits a real report.
  It cannot replace full-function review access.
  Provide reusable review instructions privately in [App Store Connect](https://developer.apple.com/app-store/review/guidelines/#app-completeness) and [Play Console](https://support.google.com/googleplay/android-developer/answer/15748846?hl=en).
- Demonstrate consent before data transfer, withdrawal and existing account access only.
  Confirm each supported service's retention, removal and human review process.
  Keep reports private and give reviewers a way to verify receipt independently of the simulator.
- Check [Apple rules 1.2, 2.5.2, 4.2, 4.7, 4.8 and 5.1](https://developer.apple.com/app-store/review/guidelines/) against the actual hosted software and login options.
  Explain which functions run on the server and which execute on the device.
  Where rule 4.7 applies, verify indexing, universal links, age restrictions and native API and permission limits before submission.
- Verify [Play's AI policy](https://support.google.com/googleplay/android-developer/answer/13985936) and [account deletion conditions](https://support.google.com/googleplay/android-developer/answer/13327111?hl=en).
  Reassess both stores before adding registration, billing or digital purchase links.
- Use TestFlight and Play testing tracks first.
  [New personal Play accounts](https://support.google.com/googleplay/android-developer/answer/14151465?hl=en) may need a closed test with at least 12 continuous participants for 14 days before applying for production access.
  Obtain separate authorization to distribute, submit for review and release.

## Related implementations

[Home Assistant](https://companion.home-assistant.io/docs/getting_started/connection-security-level/) explains connection trust during setup.
[Nextcloud](https://docs.nextcloud.com/server/latest/user_manual/en/session_management.html) documents individual device revocation.
[Open MobileUI](https://apps.apple.com/us/app/open-mobileui/id6754266176) identifies the server prerequisite, operator and provider roles on the listing.
Their public descriptions inform this review and do not establish eligibility for Triune.
