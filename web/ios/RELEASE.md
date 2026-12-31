# Releasing Triune iOS

<!-- Modified for Triune. -->

The first store build is a free companion for existing self-hosted accounts.
The proposed bundle ID is `io.github.mrstrenggeheim.triune.ios`, version `0.2.0`, build `1`.
Keep distribution on hold until the owner clears every applicable gate below.
The project contains no signing team or associated domains.
Run commands from `web/ios` in a clean, disposable checkout of the exact candidate.

## Validation only

Use the repository Python 3.12+ on PATH.
The first command works without Ruby, Xcode, network access or Apple credentials.

```sh
python3 -B bin/release_check.py
python3 -B fastlane/test/test_release_check.py
ruby fastlane/test/release_test.rb
```

The Ruby tests use Minitest and substitute local actions for Apple and Xcode.
With the locked bundle installed, `bundle exec fastlane preflight` runs the same offline release checks.
Use the direct Python command to avoid Fastlane startup, environment loading and update checks.

| Check                     | What success establishes                                                                                                               |
| ------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| Default                   | Release archive configuration, declared privacy inputs and shared [release checks](../../scripts/mobile_release_check.py) pass locally |
| Add `--listing`           | Only expected en-US inputs exist and both screenshot sets pass [file checks](../../scripts/verify_mobile_binaries.py)                  |
| Add `--require-live-site` | The approved publisher serves all three public pages over HTTPS                                                                        |

An unset site passes offline validation with a distribution hold.
The live check fails when the site is unset, inaccessible or incomplete.
None of these commands builds, signs, authenticates to Apple or uploads anything.
They cannot certify the accuracy of disclosures, the signing identity or device behavior.

## Local verification

Use macOS with [Xcode 26 and the iOS 26 SDK or newer](https://developer.apple.com/support/upcoming-requirements/requirement-20260428a/).
[Apple requires the iOS and iPadOS 27 SDK from April 2027](https://developer.apple.com/app-store/submitting/).
Check the submission requirements again on the upload date.
The deployment target is iOS 26.

Use Ruby 3.3 or newer, the locked bundle, Python 3.11 or newer, zip, jq and an installed iOS 26+ simulator runtime.
Run the [simulator checks](bin/verify-native.sh) on both device families.
Use the local resource limiter where installed.

```sh
bundle check
bash bin/verify-native.sh --all
```

Require unsigned Release builds for both the simulator and device SDKs and passing Debug unit and UI results.
The [binary checker](../../scripts/verify_mobile_binaries.py) inspects a local ZIP of the device build for packaged notices, privacy declarations, identity and transport settings.
That ZIP cannot be installed or distributed.
Debug simulator installation uses local ad hoc signing.
Keep the Release archive and its distribution signature separate.

To check the real web bundle inside WKWebView, run these commands from the repository root in a disposable checkout.

```sh
pnpm install --frozen-lockfile --filter web
pnpm --filter web run build
UV_PROJECT_ENVIRONMENT="$PWD/web/ios/build/demo-env" uv sync --frozen --only-group mobile-review --python 3.12
TRIUNE_DEMO_PYTHON="$PWD/web/ios/build/demo-env/bin/python" bash web/ios/bin/verify-native.sh --client
```

The test starts the [local synthetic demo](../../deploy/mobile-review/README.md), grants demo access and requires the scripted reply in the native transcript.
It does not sign in to a real account or send requests to a model.
The [E2E UI workflow](../../.github/workflows/e2e-ui.yml) offers two manual checks on the public development branch.
Choose `ios` for the Release build and both simulator families or `ios-client` for the compiled client on one iPhone.
The default `browser` suite remains independent.

The `ios` workspace tests drive native controls with a synthetic page, including text selection, a chat and file split, Settings and an approval receipt.
The `ios-client` check follows a real message through the compiled client to a scripted server.
Keep both sets of simulator captures separate from store screenshots.

## Try a personal device before TestFlight

For a local Debug install, open `web/ios/Triune.xcodeproj` on a Mac and select the connected iPhone or iPad.
Choose your [Personal Team](https://developer.apple.com/help/account/basics/about-your-developer-account/) under Signing & Capabilities and use a separate development bundle identifier if needed.
Keep team and identifier overrides local.
Use a compatible test server reachable from the device and a synthetic account.
The phone cannot reach a server on the Mac through the phone’s own loopback address.

Free provisioning expires after seven days.
Rebuild and reinstall through Xcode to keep testing.
Test distribution signing and the registered OIDC callback separately with the actual team and identifier.

## Physical device checks

Run Release on physical iPhone and iPad with synthetic accounts and trusted HTTPS fixtures, including fresh installs and upgrades.
Record the revision, build, SDK, device, OS and outcomes with the private release evidence.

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
9. Open Chats, search, enter a long conversation and use Back and the title menu.
   Keep the same draft, file and scroll position across Views, portrait splits and iPad sidebar resizing.
10. Change model and reasoning, dismiss an approval without deciding, then approve once and check the server receipt.
    Test interrupted sends, selection, older history, Jump to latest and a server without native controls.
    Expect one active composer, preserved work and no duplicate deliveries.
11. Repeat with VoiceOver, larger text, Reduce Motion, increased contrast and software and hardware keyboards.

## Before either upload

- [ ] Obtain explicit authorization for the exact revision, destination, seller, team, marketing version and unused build number.
      Confirm Apple Developer membership, agreements, App ID ownership and matching App Store Connect record.
      Keep Associated Domains disabled.
- [ ] Review the [mobile distribution checks](../../docs/mobile-distribution.md#verify-the-build), attribution, account access, moderation, blocking, private reports and deletion handling.
      Qualify an isolated HTTPS review server with restricted synthetic accounts and no production data.
      [Check the server manifest and mounted workspace](../../docs/mobile-distribution.md#check-a-deployment-before-inviting-testers) before testing sign-in.
- [ ] Confirm the publisher, contacts and retention terms.
      Follow the [site guide](../../deploy/mobile-site/README.md#release-output) for [mobile-site.json](../platform-assets/mobile-site.json) and rebuild after any change.
      Run `python3 -B bin/release_check.py --require-live-site`.
      Open Support and Privacy Policy from Release and check the deletion page independently.
      An unset site hides the Release links.
- [ ] Compare the actual permission requests and Xcode archive privacy report with the declarations before uploading.
      The shell declares no tracking or collection and lists [UserDefaults reasons](https://developer.apple.com/documentation/bundleresources/app-privacy-configuration/nsprivacyaccessedapitypes/nsprivacyaccessedapitypereasons) for private preferences (`CA92.1`) and managed configuration (`AC6B.1`).
      Reassess the existing encryption declaration against the app and dependencies.
- [ ] Review [App Privacy](https://developer.apple.com/app-store/app-privacy-details/) for the web workspace, server, SDKs and every processor.
      Inventory accounts, messages, files, dictation, reporting, diagnostics, retention, deletion, purposes, identity linkage and tracking.
      Verify disclosure and explicit permission before sending personal data to third-party AI services under [guideline 5.1.2](https://developer.apple.com/app-store/review/guidelines/).
- [ ] Check automatic distribution for **all** TestFlight groups before upload.
      Disable unintended automatic access through the authorized account operator.
      The upload lanes never assign groups or submit to Beta App Review.
- [ ] Prepare local Xcode signing identities, private keys and provisioning profiles for the selected team.
      The lanes do not request provisioning updates.
      Supply `TRIUNE_APPLE_TEAM_ID` and an authorized App Manager team API key through the private environment described by [the template](fastlane/.env.example).
      Start with a clean environment without unrelated Pilot, Deliver or Gym overrides.
      Use `ASC_KEY_ID`, `ASC_ISSUER_ID` and an absolute `ASC_KEY_PATH` outside the checkout.
      Keep secrets out of commands, source, logs and screenshots.

## Internal TestFlight

1. Under TestFlight → Internal Testing, prepare a manual group of authorized App Store Connect users.
   Review the [draft beta description and tester instructions](docs/internal-beta.md), feedback address and export requirements.
   Use [Apple’s internal testing instructions](https://developer.apple.com/help/app-store-connect/test-a-beta-version/add-internal-testers/) for eligibility and group access.
2. On the signing Mac, set `BUILD_NUMBER` to the approved unused decimal number from 1 to 9999.
   For an authorized beta only, run `bundle exec fastlane beta confirm:internal build_number:"$BUILD_NUMBER"`.
   This starts a signed Release export with Xcode’s [internal testing only option](https://developer.apple.com/documentation/xcode/distributing-your-app-for-beta-testing-and-releases/).
   The lane applies a build setting override and disables export-time renumbering.
3. At the upload prompt, stop and inspect the archive and exported IPA under `build/`.
   Verify the team, distribution certificate, provisioning expiry, entitlements, app ID, version, build, minimum OS, icon, privacy report and transport policy.
   Confirm the packaged licenses and notices match [the repository](../../LICENSING.md).
   Decline the prompt on any discrepancy.
4. Approval reruns the live check, checks the exact IPA with [the archive verifier](../../scripts/verify_mobile_binaries.py) and verifies the app signature, team and identifier with `codesign`.
   [Fastlane Pilot](https://docs.fastlane.tools/actions/upload_to_testflight/) uploads the binary and returns before processing.
   Keep the upload separate from changelogs, tester notifications and review submissions.
   Existing group distribution settings still apply.
   If interrupted, check [build status](https://developer.apple.com/help/app-store-connect/manage-builds/upload-builds/) before retrying.
5. Wait for processing in App Store Connect and confirm the exact version and build carry the **Internal** indicator.
   Resolve warnings and export compliance before continuing.
   Choose the group, Add Builds, the exact build and What to Test.
   Invite only the authorized users.
   Invitations can send email.
6. Install through TestFlight on iPhone and iPad and repeat the Release checks.
   Review feedback and crashes against that build.
   Stop testing a faulty build and use a new authorized number for a replacement.

## App Store submission checklist

- [ ] An internal-only build cannot go to App Review.
      After separate authorization, use a fresh number and run `bundle exec fastlane release confirm:store build_number:"$BUILD_NUMBER"`.
      Repeat the same export, inspection and upload checks.
      Verify the processed build is store eligible and test the exact candidate before submission.
- [ ] In App Store Connect, create or verify the editable iOS version, select the exact processed build and choose manual release.
      Check name, language, SKU, categories, age rating, content rights, availability, pricing, seller and regional declarations.
      Complete the owner’s [disclosures](../../deploy/mobile-site/disclosures.md) and App Privacy answers.
- [ ] Review [en-US copy](fastlane/metadata/en-US/) against the shipped features.
      Supply `TRIUNE_APP_COPYRIGHT` privately as acquisition year, space and confirmed rights holder without the copyright symbol.
      Check the live support and privacy URLs.
- [ ] Prepare a dedicated `fastlane/screenshots/en-US/` folder of reviewed Release captures showing actual use with synthetic content.
      Prefix each filename with `iphone-` or `ipad-`.
      Include a medium Dynamic Island iPhone and a 13-inch iPad.
      Check the large iPhone slot and [current screenshot requirements](https://developer.apple.com/help/app-store-connect/reference/app-information/screenshot-specifications/) for the submission SDK.
      Run `python3 -B bin/release_check.py --listing --require-live-site`.
- [ ] With separate listing authorization, run `bundle exec fastlane prod confirm:listing build_number:"$BUILD_NUMBER"`.
      Review the [Fastlane preview](https://docs.fastlane.tools/actions/upload_to_app_store/) before confirming.
      This updates the editable listing and adds captures without requesting screenshot replacement.
      Inspect existing screenshots, ordering, links and localizations in the console.
- [ ] Enter the review contact, working HTTPS endpoint, active demo account and instructions privately in App Review Information.
      Explain existing-account access, remote execution, consent, reporting, permissions and how to exercise every feature.
      Keep the isolated service accessible throughout review.
- [ ] Follow [Apple’s submission steps](https://developer.apple.com/help/app-store-connect/manage-submissions-to-app-review/submit-an-app/).
      Add for Review prepares a draft.
      Verify the items and build again.
      Only an authorized operator chooses Submit for Review.
      Public release requires a separate decision after approval.

## Debug previews

`bundle exec fastlane screenshots` builds the web UI and starts [the synthetic chat](../../deploy/mobile-review/review.py) on loopback.
Use a disposable checkout with pnpm dependencies, a synced root `.venv` containing aiohttp and dedicated simulators matching [Snapfile](fastlane/Snapfile).
Snapshot reinstalls the app and clears previous previews under `build/preview-screenshots`.
Keep these Debug previews and design proposals out of the store listing.
