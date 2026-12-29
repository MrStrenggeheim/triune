# Mobile store privacy worksheet

**Hold submission.**
Source review on 29 December 2026 covers the proposed free, sign-in-only Triune 0.2.0 build 1 for existing HTTPS servers.
Neither console, a signed app, production traffic, operator terms nor publisher operations were verified.
The [review simulator](../mobile-review/README.md) discards reports and cannot prove delivery.

## How to answer

- [Apple App Privacy](https://developer.apple.com/app-store/app-privacy-details/) covers off-device access by the developer or partners beyond servicing a real-time request, including app web views.
  Establish the role of each independent operator, host and provider.
  Apply optional disclosure only when every condition holds.
- [Google Data safety](https://support.google.com/googleplay/android-developer/answer/10787469?hl=en) covers off-device collection, including controlled WebViews, libraries and ephemeral processing.
  Only memory-only processing for the immediate request qualifies as ephemeral.
  Use the combined practices of distributed versions, regions and configurations.
- Assess sharing separately for each transfer, including onward transfers.
  Record proof of a qualifying service provider, expected user-directed transfer or prominent disclosure and consent before excluding it from Play sharing.
  HTTPS alone provides no collection exemption.

## Provisional answers by flow

Start with **collection likely** on both stores because the proposed publisher intake stores reports.
Treat each transmitted row below as collected on Play and potentially shared with independent recipients until exceptions are documented.
For Apple, include rows meeting the access test above and assume linkage where account or device correlation is possible.
No advertising or cross-app tracking purpose was identified in the reviewed paths.
Confirm all recipients before answering tracking questions.

| Flow and recipient | Apple categories to assess | Play categories to assess | Purpose and choice | Linkage and retention |
| --- | --- | --- | --- | --- |
| Server address, IP, requested paths and client details → operator, proxy | Other Data Types, diagnostics or Device ID by use | Diagnostics, Device or other IDs by use | Required connection and security | IP and logs may correlate with login, verify expiry |
| Username, authentication proof, cookies and renewal → server or identity provider | User ID, Name and Email Address if supplied | User IDs, Name and Email address if supplied | Required authentication, account management | Linked, account and grant records persist |
| Chat, replies, shared content → operator, execution host, named AI providers, authorized viewers | Other User Content, Emails or Text Messages where applicable | Other in-app messages, Other user-generated content | Core chat, treat as required for that function | Linked, history and accepted queues persist |
| Files, paths, commands, results → server, host, AI and connected services | Other User Content | Files and docs, Other user-generated content, Other actions | User uploads optional, automatic workspace context may be required | Linked, stored files and external effects may outlast chat |
| Selected media → same recipients as attachments | Photos or Videos, Audio Data | Photos, Videos, Voice or sound recordings, other audio as applicable | Optional attachment | Linked, stored originals can contain metadata |
| Microphone → server and possible remote worker, or browser speech service | Audio Data, resulting text as chat | Voice or sound recordings, resulting text as chat | Optional dictation | Authenticated stream, verify real-time handling and logs per recipient |
| Search terms → server and workspace host | Search History | In-app search history | Optional search | Account context, query strings can enter logs |
| Category and optional comment → operator → publisher inbox | Other User Content, evaluate Customer Support | Other user-generated content | Optional safety report | Linked at operator, verify publisher correlation and expiry below |
| Address, message and headers → publisher and mail providers | Email Address, Customer Support, Name if present | Email address, Emails, Name if present | Optional support, privacy and replies | Linked, retention pending, distinguish external mail from in-app collection |
| Events, traces and failures → configured collectors | Product Interaction, Performance Data, Other Diagnostic Data, applicable identifiers | App interactions, Diagnostics, applicable user or device IDs | Analytics and operations, required if automatic without user choice | Check session, installation and account correlation, logs and retention |

Use **App Functionality** on Apple and **App functionality** on Play for providing the requested service.
Evaluate Play **Account management** for login, **Fraud prevention, security, and compliance** for protection and **Developer communications** for applicable messages.
Add **Analytics** only for actual measurement and personalization only for actual tailoring.
Reclassify any provider reuse, training, crash reporting, browsing history, sensitive data extraction or location inference by actual use.
An IP address alone does not establish location collection.

## Evidence to reconcile on the candidate

| Boundary | Observed behavior and required proof |
| --- | --- |
| [iOS](../../web/ios/README.md) and [Android](../../web/android/README.md) | Verify HTTPS discovery, redirects, renewal, cookies, downloads, deep links, isolation and logout on devices. |
| [iOS purposes](../../web/ios/Triune/Info-Release.plist) | Check local network, camera, microphone and speech prompts, denial and picker behavior against the archive. |
| [Android manifest](../../web/android/app/src/main/AndroidManifest.xml) | Check internet, notifications and microphone against merged permissions, denial, document picker and lock-screen exposure. |
| [Local state](../../web/src/store/chatStore.ts) and [queue](../../docs/session-continuity.md) | Separate on-device recents, caches, drafts and local alerts from uploads and accepted work that can continue after withdrawal. |
| [Gate](../../web/src/mobile/MobileCompanionGate.tsx) and [disclosure](../../triune/server/routes/mobile_companion.py) | Match operator-supplied names and policy to actual destinations, access, retention, deletion and transfers for AI, tools and speech. |
| [Sharing](../../triune/server/sharing_settings.py), [attachments](../../feature-map/chat-attachments.md) and [search](../../triune/server/routes/sessions/routes_core.py) | Check server defaults, public links, viewer access, file persistence, log redaction and deletion of copies. |
| [Microphone](../../web/src/components/ComposerMicButton.tsx) and [worker](../../triune/server/dictation.py) | Check browser fallback, encryption to any remote worker and permission before audio leaves the device. |
| [Startup](../../web/src/main.tsx) and [traces](../../web/src/lib/telemetry.ts) | Browser traces need a build endpoint and can start before permission. |
| [Analytics](../../web/src/lib/analytics.ts) and [server events](../../triune/telemetry/client.py) | Analytics needs a host sink, while server telemetry requires a configuration URL and can be disabled. |
| [Report dialog](../../web/src/mobile/ReportDialog.tsx) and [forwarding tests](../../tests/server/routes/test_mobile_companion.py) | The operator authenticates the reporter and forwards category and up to 1,000 comment characters without automatic transcript or account ID. |
| [Inbox storage](../mobile-reports/reports.py) | Resolution clears the comment but keeps receipt, times and category until deletion or manual expiry at the proposed 30-day threshold. |
| [Accounts route](../../triune/server/routes/accounts_auth.py) and [store](../../triune/server/accounts_store.py) | Admin removal rejects self-deletion and keeps a marked record, so verify separate erasure of associated data. |
| [Site host](https://docs.github.com/en/pages/getting-started-with-github-pages/what-is-github-pages) | Separate GitHub Pages security logs of visitor IPs from app and WebView traffic. |

Test decline, re-entry, queued work, provider changes and withdrawal with synthetic inputs and a controlled endpoint.
An operator-supplied list cannot prove where a request went.
Verify safeguards and equivalent third-party protections against [Apple 5.1](https://developer.apple.com/app-store/review/guidelines/#privacy) and [Google User Data](https://support.google.com/googleplay/android-developer/answer/10144311?hl=en).
Verify ownership of the configured HTTPS [report inbox](../mobile-reports/README.md), proxy logs, reviewer access, backups, triage and retention.
The dialog displays the receipt after a confirmed delivery.
Test a private follow-up using that reference without copying a transcript.
Prove delivery to a monitored developer queue, abuse response and filtering under [Play AI policy](https://support.google.com/googleplay/android-developer/answer/13985936?hl=en).

## Remaining console entries

Both native clients read [one publisher address](../../web/platform-assets/mobile-site.json).
Keep it unset until the publisher selects the public site.
After deploying the [approved pages](README.md#release-output), run the live check and verify access without login or geographic restrictions.

| Destination | Path under the public origin |
| --- | --- |
| Privacy Policy | `/triune/privacy/` |
| Support | `/triune/support/` |
| Privacy Choices and deletion guidance | `/triune/deletion/` |

**App Store Connect** · `io.github.mrstrenggeheim.triune.ios`

- Match seller identity and contact to the published policy, set Privacy Policy URL and optional Privacy Choices URL, and enter the localized Support URL.
- In App Privacy confirm collection, types, purposes, linkage and tracking for each type.
  Reconcile the archive, SDK signatures and [privacy manifest](../../web/ios/Triune/PrivacyInfo.xcprivacy) with required-reason APIs and actual data use.
  Its empty collection array and tracking flag do not resolve the questionnaire.
- Review the resulting label and publish approved responses separately.
  Include reviewer steps for sign-in, recipient permission, withdrawal, reporting and deletion boundaries.

**Play Console** · `io.github.mrstrenggeheim.triune.android`

- Match the developer identity, store listing contact email and support website.
  Set the public privacy policy in App content.
- In Data safety answer collection or sharing, encryption in transit and account creation methods.
  For each type answer collected, shared, ephemeral, required or optional, and each purpose for collection and sharing.
- Complete account and data deletion questions separately, including any data-only request path, applicable URLs and claimed automatic deletion period.
  Claim independent security review or Families commitments only with evidence.
  Review the listing preview and submit the approved form.

Verify sign-in only across registration links, invitations, automatic provisioning, external identity providers and every supported server.
If account creation is reachable, stop and implement [Apple in-app initiation](https://developer.apple.com/support/offering-account-deletion-in-your-app/) and [Google in-app and public web requests](https://support.google.com/googleplay/android-developer/answer/13327111?hl=en).
This guidance page alone cannot erase an account or establish eligibility for a deletion declaration.

Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
