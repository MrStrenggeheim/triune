# Releasing Triune iOS

<!-- Modified for Triune. -->

The first store build is a free companion for existing self-hosted accounts.
The proposed bundle ID is `io.github.mrstrenggeheim.triune.ios`, version `0.2.0`, build `1`.
Confirm Apple registration and seller ownership before signing.
The project contains no signing team, associated domains or default Databricks client.

## Local verification

Use macOS with [Xcode 26 and the iOS 26 SDK or newer](https://developer.apple.com/support/upcoming-requirements/requirement-20260428a/).
[Apple requires the iOS and iPadOS 27 SDK from April 2027](https://developer.apple.com/app-store/submitting/).
Check the submission requirements again on the upload date.
The deployment target is iOS 26.

In `web/ios`, select an installed iOS 26 or newer simulator and run the following checks.

```sh
bundle install
bundle exec fastlane tests
xcodebuild test -project Triune.xcodeproj -scheme Triune \
  -destination 'platform=iOS Simulator,name=iPhone 17 Pro Max' \
  -only-testing:TriuneUITests/ManagedServersUITests
xcodebuild build -project Triune.xcodeproj -scheme Triune -configuration Release \
  -destination 'generic/platform=iOS Simulator' CODE_SIGNING_ALLOWED=NO
```

Replace the example device with one installed locally.
Run Release on iPhone and iPad with synthetic accounts and trusted HTTPS fixtures.

1. Confirm HTTP, redirects, non-JSON responses and invalid [store manifests](README.md#store-connections) return to setup before a hosted page or sign-in sheet opens.
   Try a fractional manifest version, a boolean companion version, an empty recipient, a private privacy URL, a missing revision and a demo profile separately.
2. Connect to a compatible server and verify consent, privacy, reporting, sign-in cancellation and retry.
3. Verify the OIDC server advertises and accepts `io.github.mrstrenggeheim.triune.ios:/oauth/callback`.
   Remove that redirect or advertise an unknown cookie and confirm setup blocks the connection without falling back to web sign-in.
4. Switch between two hosts using the native menu and check that cookies, routes and notifications stay with the correct host.
5. Deny camera and microphone access, retry with permission, and check the app switcher and lock screen for private information.
6. Verify uploads, downloads, keyboard recovery, local notifications and sign-out in both appearances.
7. On a clean simulator run `xcrun simctl openurl booted 'triune://server.example.test/c/demo'`.
   Expect Triune’s native confirmation for the unknown host and choose Cancel.
8. Verify a [mounted deployment](README.md#reverse-proxy) on a synthetic server and reopen a conversation through the registered scheme.

## Archive and privacy review

- Register the App ID without Associated Domains and create the matching App Store Connect record.
- Use the owning team's `DEVELOPMENT_TEAM` for direct Xcode archives.
- Confirm the signed app’s ID, entitlements, deployment target, icon and absence of transport exceptions.
- Compare bundled `LICENSE`, `NOTICE`, `LICENSING.md`, `MODIFICATIONS.md`, `Apache-2.0.txt`, `PolyForm-Noncommercial-1.0.0.txt`, `Bundled-notices.txt` and `Triune-changes.txt` with the repository originals.
- Inspect the archive privacy report and confirm export compliance, ratings and seller details before upload.

The native manifest declares no tracking or developer collection by the shell.
It lists [UserDefaults reasons](https://developer.apple.com/documentation/bundleresources/app-privacy-configuration/nsprivacyaccessedapitypes/nsprivacyaccessedapitypereasons) for private preferences (`CA92.1`) and managed configuration (`AC6B.1`).
Treat the server and its web content as part of the [App Privacy review](https://developer.apple.com/app-store/app-privacy-details/).
Verify actual account, message, file, dictation, reporting, AI provider, retention and deletion practices before completing the disclosures.

After the owner confirms the public address, follow the [mobile distribution guide](../../docs/mobile-distribution.md) to configure and verify [mobile-site.json](../platform-assets/mobile-site.json).
Rebuild after changing the file.
With no valid site, Release hides the About menu and Debug keeps Website and Documentation.
With a configured site, verify that Support and Privacy Policy in Release open the corresponding pages under the configured mount.
The `beta`, `release` and `prod` lanes run `python3 scripts/mobile_release_check.py --require-live-site` from the repository root before loading the API key.
The `prod` lane derives both en-US listing URLs from that same setting.
Arrange review access to an isolated HTTPS server with synthetic data.
Keep review credentials out of source, logs and screenshots.

## Screenshots and distribution

Use `bundle exec fastlane screenshots` in a disposable checkout with pnpm dependencies and a synced root `.venv` containing aiohttp.
The lane builds the web UI and starts [the synthetic chat](../../deploy/mobile-review/review.py) on loopback.
It takes Debug previews with no real provider or user data.
Use dedicated simulators because Snapshot reinstalls the app.
The Debug output lives under `build/preview-screenshots`.
Place reviewed Release captures in `fastlane/screenshots/en-US` before using the listing lane.
Include a medium Dynamic Island iPhone and a 13-inch iPad, and confirm the applicable [screenshot specifications](https://developer.apple.com/help/app-store-connect/reference/app-information/screenshot-specifications/) before upload.

For the listing, set `TRIUNE_APP_COPYRIGHT` to the year the rights were obtained, a space and the confirmed app rights holder.
Apple adds the copyright symbol.
The [distributed notices](../../NOTICE) preserve the inherited credits separately.

For authorized distribution only, supply `TRIUNE_APPLE_TEAM_ID`, `ASC_KEY_ID`, `ASC_ISSUER_ID` and `ASC_KEY_PATH` through the local Fastlane environment.
Keep the signing key outside the checkout.
The optional `ASC_TEAM_ID` selects the App Store Connect account.

| Command from `web/ios`         | External effect                                                         |
| ------------------------------ | ----------------------------------------------------------------------- |
| `bundle exec fastlane beta`    | Signs and uploads a TestFlight build                                    |
| `bundle exec fastlane release` | Signs and uploads a binary without submitting it                        |
| `bundle exec fastlane prod`    | Updates listing metadata and replaces screenshots for an uploaded build |

Build lanes inject the next TestFlight build number without editing tracked files.
Set `TRIUNE_PROD_BUILD_NUMBER` to select a processed build.
Review submission and public release remain separate actions.
