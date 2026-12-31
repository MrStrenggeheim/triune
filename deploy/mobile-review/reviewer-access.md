# Triune mobile reviewer access

**Draft for a future submission.** Use these notes after the publisher has commissioned and verified an isolated review server against the signed iOS and Android builds.
The drafts assume Triune’s built-in sign-in with a pre-provisioned member account.
Replace `[assigned HTTPS server URL]` only in the private console after verifying the address.
Enter access details only in the console’s private sign-in fields.

## App Store Connect

On the app version page, open **App Review Information**, enable **Sign-in required**, enter the active review account in the sign-in fields, and provide a monitored review contact.
Paste the draft into **Notes** after adding the actual devices and OS versions tested and any external services used by the commissioned configuration.
Apple requires working access and a running backend for account-based features. [Complete review information](https://developer.apple.com/help/app-review/before-submitting-for-review/complete-review/), [App Completeness, guideline 2.1](https://developer.apple.com/app-store/review/guidelines/#app-completeness).

```text
Triune is a free companion for members with an existing account on a compatible self-hosted server.
The server and its host execute chat requests.
Use only the assigned review workspace and synthetic data.

1. Open Triune, enter [assigned HTTPS server URL] in Server URL and tap Continue.
   If another server is already open, choose Connect to New Server first.
   At Sign in, use the existing account supplied in App Review Information.
2. On Allow AI chat?, review the operator, listed recipients and Privacy policy.
   Tap Don’t allow to see chat pause, then tap Allow for this launch to enter the workspace.
3. Open the private chat named Review samples and send “Suggest one paper-plane tip.”
   Check for a reply and open the sample text file and image in that chat.
   Tap Add (+) → Files and images, select a small synthetic text file or image, and send it with a short sample message.
   Check the attachment in the conversation.
4. Open Settings → General → AI chat and privacy → Report content.
   Choose Other, enter “Synthetic store review test” and tap Send report.
   When “The report service confirmed receipt.” appears, keep the reference private.
   For an intake check, share only the reference with the review contact through private App Store Connect correspondence or the private support mailbox provided for review.
5. In Settings → General → AI chat and privacy, tap Withdraw permission.
   Chat pauses on this device.
   Work already accepted by the server can continue, and previously sent data is unaffected.
   Tap Allow for this launch only if you want to resume.
```

## Google Play Console

Go to **Monitor and improve → Policy and programs → App content → Sign-in details**, select **Start declaration** or **Manage**, and choose **+ Add new instructions**.
Use the private sign-in fields for the existing member account and **Any other instructions** for the English copy below.
If the form’s field limit requires splitting the copy, use three instruction sets in order with the same tested access details in their sign-in fields as required.
Google requires reusable, always-available access independent of reviewer location or one-time codes. [Prepare your app for review](https://support.google.com/googleplay/android-developer/answer/9859455?hl=en), [Requirements for sign-in details](https://support.google.com/googleplay/android-developer/answer/15748846?hl=en).

**Connect and grant permission**

```text
Open Triune, enter [assigned HTTPS server URL] in Server URL, tap Connect and use the existing account in the sign-in fields.
If needed, choose Connect to New Server first.
Use synthetic data only.
On Allow AI chat?, review the operator, recipients and Privacy policy.
Tap Don’t allow, then tap Allow for this launch to enter the workspace.
```

**Chat and files**

```text
In the assigned workspace, open Review samples and send “Suggest one paper-plane tip.”
Check for a reply and open the sample text file and image.
Tap Add (+) → Files and images, select a small synthetic text file or image, and send it with a sample message.
Check that the attachment appears in the conversation.
```

**Private report and withdrawal**

```text
Go to Settings → General → AI chat and privacy → Report content.
Choose Other, enter “Synthetic store review test” and tap Send report.
Look for “The report service confirmed receipt.”
For an intake check, privately share only the reference with the review contact.
In AI chat and privacy, tap Withdraw permission to pause chat.
Accepted work may continue and earlier transfers are unaffected.
```

## Commissioning checklist

1. **Qualify isolated access.** Use a separate approved HTTPS review server with a trusted certificate and a dedicated existing non-admin account for each store.
   Keep production accounts, workspace data, credentials and connected services out of the environment.
   From a fresh signed install on an external network, prove the exact URL and any base path work without a VPN, IP or geographic restriction, operator intervention, expiring invite or one-time code.
   Keep the required review access available and current through follow-up and resubmission.
2. **Verify server policy and sign-in.** Compare `mobile_companion` in the origin-root `/.well-known/triune.json` and the app’s `/v1/info`.
   Require matching version 1 disclosures, named operators and recipients, and a working policy URL.
   Verify all effective sharing settings are off, including defaults and prior grants, using the [server qualification checks](../../docs/mobile-distribution.md#qualify-a-server) and [mobile safety gate](safety/README.md).
   Exercise fresh sign-in, expiration and logout, and check that unauthenticated clients cannot reach workspace or report data.
   Confirm registration and automatic provisioning are unreachable.
   If using pre-provisioned OIDC instead, verify both native callbacks and adapt the console copy to the exact sign-in sequence.
3. **Prove the app journeys.** Seed a private **Review samples** chat with harmless `.txt` and `.png` files and make the synthetic fixtures available to select on both test devices.
   Use an approved deterministic test backend through the normal server path if available, with external model calls disabled for this synthetic pass.
   Verify a reply to the stated prompt, file open and send, and decline, re-allow and withdrawal on both signed clients.
   Verify that the paused client starts no new chat or file sends or provider-bound work, and check already accepted work separately.
   Verify every other enabled review feature separately and hold the submission if a scripted setup cannot represent the full supported app.
   Confirm the actual routing and moderation controls independently of the disclosure. [Apple privacy](https://developer.apple.com/app-store/review/guidelines/#privacy), [Google User Data](https://support.google.com/googleplay/android-developer/answer/10144311?hl=en), [Google AI-Generated Content](https://support.google.com/googleplay/android-developer/answer/13985936?hl=en).
4. **Prove private report delivery.** Use the [separate publisher inbox](../mobile-reports/README.md) with its restricted HTTPS intake and staffed private triage.
   Check both answer-level **Report** and **Report content** on the signed builds, match each on-screen receipt to the private inbox, and confirm failed delivery shows no success.
   Verify category and optional comment are the only fields forwarded, exercise private follow-up through the monitored contact, and keep receipt values, comments and transcripts out of release evidence.
   A receipt confirms intake only.
5. **Authorize the handoff.** Verify the final public privacy, support and applicable deletion pages and reconcile the [store privacy worksheet](../mobile-site/disclosures.md) with actual data processing and account options.
   Record the signed build, tested device and OS, server and disclosure revisions, tested journeys and any limits in private release evidence.
   Verify the exact private instructions on each device before obtaining approval for reviewer access and submission.

## Evidence and limits

The [local simulator](README.md) is a loopback browser exercise with two scripted prompts and discarded reports.
It omits native sign-in, file actions and publisher delivery.
Its simulated confirmation cannot establish receipt in a publisher inbox or full review access.

The draft labels were checked in [iOS setup](../../web/ios/Triune/ConnectView.swift), [Android strings](../../web/android/app/src/main/res/values/strings.xml), [sign-in](../../web/src/pages/LoginPage.tsx), the [consent gate](../../web/src/mobile/MobileCompanionGate.tsx), [composer menu](../../web/src/components/composer/ComposerAddMenu.tsx), [settings](../../web/src/mobile/CompanionSettings.tsx) and [report dialog](../../web/src/mobile/ReportDialog.tsx).
The review server, accounts, inbox, public help pages and signed device journeys still need verification.

Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
