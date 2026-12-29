# Mobile safety release gate · draft

**Hold iOS and Android submission.**
The free companion targets existing named accounts on self-hosted HTTPS servers.
A [mobile disclosure](../../../triune/server/routes/mobile_companion.py) cannot prove operator approval, filtering or blocking.
Keep [privacy QA](../../mobile-site/disclosures.md) separate.

## Reproduce offline

Use the repository root, locked Linux Python 3.12 environment, loopback only and local `localhost` resolution.
These fixtures use synthetic identities, temporary stores, scripted events and a disposable HTTPS inbox.
Never supply credentials, live data or a server address.

```sh
heavy-job -- env -i PATH=/usr/bin:/bin HOME=/nonexistent TRIUNE_RUN_REVIEWED_TESTS=1 \
  .venv/bin/python -B -m pytest -p no:cacheprovider -p no:rerunfailures -q -rs --tb=short --timeout=45 \
  tests/server/test_accounts.py::test_delete_user_revokes_durable_authority \
  tests/server/test_accounts.py::test_admin_cannot_delete_self \
  tests/server/test_account_revocation.py::test_old_cookie_rejected_after_username_reuse \
  tests/server/test_account_revocation.py::test_replica_cache_cannot_restore_account \
  tests/server/test_oidc_access.py \
  tests/server/routes/test_sessions_sharing_mode.py::test_admin_endpoint_requires_admin \
  tests/server/routes/test_sessions_sharing_mode.py::test_off_rejects_grant_even_with_manage_access \
  tests/server/routes/test_sessions_sharing_mode.py::test_public_grant_blocked_when_disabled \
  tests/server/integration/test_sessions_permissions.py::test_grant_on_one_session_does_not_leak_to_another \
  tests/server/integration/test_sessions_permissions.py::test_stream_session_denied_without_access \
  tests/server/integration/test_sessions_permissions.py::test_public_grant_hides_from_list_but_allows_direct_access \
  tests/server/integration/test_policy_deny_yaml_tools_e2e.py::test_deny_on_request_phase_blocks_input \
  tests/server/routes/test_sessions_input_policy_deny.py \
  tests/server/routes/test_relay_output_policy_deny.py \
  tests/server/routes/test_mobile_companion.py \
  deploy/mobile-reports/test_reports.py::test_loopback_delivery \
  deploy/mobile-reports/test_reports.py::test_private_triage_and_expiry
```

Require zero failures and skips.
A passing relay test documents a release blocker.

| Check | Expected result |
| --- | --- |
| Built-in accounts | Admin `DELETE /auth/users/{id}` returns 204 and revokes refresh grants, registered hosts and scheduled tasks. |
| Old cookie | `/auth/me` changes from 200 to 401 and stays denied after name reuse. |
| Replica | Session creation with previously cached identity returns 401. |
| Sharing | Members get 403 on settings and owners get 403 creating grants with sharing off. |
| Public access | Disabling public grants alone still permits named grants. |
| Session access | Members without grants get 404 on session and stream, but public links work despite sidebar omission. |
| Input | Deny-all rejects `Hello` with 202 and `denied: true`. |
| Output | History replaces `TRIPWIRE-DENIED-ASSISTANT-OUTPUT` with a refusal but retains unmodified text on evaluator failure. |
| Reports | Authenticated mode rejects anonymous submission with 401, delivers with 201 and returns 502 for a full inbox. |

## Qualify each server

**Publisher** — cover every reachable server or prove unapproved servers are rejected at setup, switch, deep link and reconnect.
Test an unapproved version 1 disclosure and anonymous requests to protected routes.
The [client gate](../../../web/src/mobile/MobileCompanionGate.tsx) cannot verify operator approval.
[Publisher reports](../../../triune/server/routes/mobile_companion.py) require a named authenticated user and return 401 for anonymous, local or reserved public identities before reading or forwarding the report.

**Operator** — use two synthetic members and a separate administrator on an isolated candidate.
[Admins bypass grants](../../../triune/server/permissions.py).
For a private-only release, check admin `GET /v1/sharing` for `sharing_mode: off`, `public_sharing_enabled: false` and `default_public_sessions: off`.
[Overrides](../../../triune/server/sharing_settings.py) can supersede defaults and [grant restrictions](../../../triune/server/routes/sessions/routes_permissions.py) leave existing access in place.
Require denial on old links, items, streams and comments as the second member, including after restart.

Measure how quickly a blocked synthetic member loses fresh login, active sessions, renewal and open streams across replicas.
Verify the control member retains access and the blocked member cannot re-enroll.
The built-in [admin route](../../../triune/server/routes/accounts_auth.py) rejects self-removal with 400.
Removing another member [marks the row deleted](../../../triune/server/accounts_store.py) and permits name reuse.
This irreversible operation offers no temporary suspension.
Require separate evidence for persistent exclusion or external identity revocation.

**If users exchange content**, require accepted terms, ongoing moderation and in-app reporting of users and content even in closed groups.
For direct interaction or public sharing, demonstrate in-app user blocking that survives restart.
[Hiding one answer for this launch](../../../web/src/mobile/ReportDialog.tsx) leaves the sender unaffected.

## Prove prevention and response

The [runner relay](../../../triune/server/routes/_sessions/orchestration.py) can publish text before [output evaluation](../../../triune/server/routes/_sessions/helpers.py).
At child creation, completed tool calls and turn end, it checks buffered assistant text before saving it.
A recorded model-response denial takes precedence over a fresh response check.
Replacing denied text in history cannot undo live display or reconnect replay.
`test_flush_response_phase_failure_fails_open` confirms that evaluation errors can leave text intact.

Require versioned operator or provider evaluation results covering restricted content for every enabled model, fallback and input type.
Use an isolated copy and scripted upstream responses.
Configure matching test rules for these neutral markers.
They measure enforcement only.

| Probe | Required evidence |
| --- | --- |
| Allow `paper plane` | One accepted request and the expected harmless reply through the same route. |
| Deny `TEST-BLOCK-INPUT` | Explicit refusal with zero queued jobs, model dispatches or tool calls. |
| Deny `TEST-BLOCK-OUTPUT` split across chunks before a tool call | No denied text in live events, preview, replay, history or notifications. |
| Make the filter unavailable | Controlled refusal without unfiltered retry or fallback. |

Record build and policy revisions, synthetic cases, times, verdicts, dispatch counts and first-visible results.
Exclude personal data, receipts, transcripts and raw logs.
Hold any path lacking pre-display filtering or category coverage.

On both signed clients exercise **Report** and **Settings → General → Report content** against an isolated publisher inbox.
Match receipts to [private review](../../mobile-reports/README.md) and require failed delivery to show no success.
Time escalation through resolution against the publisher’s approved target.
Category and optional comment alone cannot identify an abusive account reliably.
Require published contacts, staffed response, private operator follow-up and regression cases for filtering gaps.
The [simulator](../README.md) discards reports.

## Account deletion

In a synthetic removal drill, the operator verifies identity and documents revocation, associated data erasure, downstream copies and retention exceptions.
The publisher handles its own inbox and correspondence under the [draft deletion guidance](../../mobile-site/deletion.html).

Check invitations, setup, external links and first login.
The [OpenID Connect callback](../../../triune/server/routes/auth.py) can create a user row.
An empty domain list admits any authenticated identity by default, while invitations and admins can bypass domain limits.
If creation is reachable, hold for [Apple in-app deletion initiation](https://developer.apple.com/support/offering-account-deletion-in-your-app/) and [Play in-app and web deletion requests](https://support.google.com/googleplay/android-developer/answer/13327111?hl=en).

## Review basis

- [Apple 1.2 and 4.7.1](https://developer.apple.com/app-store/review/guidelines/) address filtering, reporting, timely response and abusive-user blocking for user content and software covered by 4.7, including chatbots.
  Section 1.2 also requires published contact details.
- [Play AI](https://support.google.com/googleplay/android-developer/answer/13985936?hl=en) requires restricted-content prevention and in-app reporting to developers.
  [Play user-generated content](https://support.google.com/googleplay/android-developer/answer/9876937?hl=en) distinguishes closed groups, direct interactions and public sharing.

Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
