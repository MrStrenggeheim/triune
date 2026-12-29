# Triune publisher report inbox

Run this service only on a separate publisher host.
The [self-hosted route](../../triune/server/routes/mobile_companion.py) forwards a user-initiated report to `POST /intake`.
The [mobile review simulator](../mobile-review/README.md) discards reports and never contacts this inbox.

## Verify offline

Use the repository's installed Python 3.12 development environment from the repository root.
Allow loopback sockets and ensure `localhost` resolves locally.

```sh
heavy-job -- .venv/bin/python -B -m pytest -p no:cacheprovider -p no:rerunfailures -q deploy/mobile-reports
```

[The loopback test](test_reports.py) mounts the authenticated self-hosted router in process and sends a synthetic report through its real HTTPS client to Uvicorn on an ephemeral loopback port.
It trusts a temporary local certificate authority for the test only.
Expect 201, the same receipt available for local review after shutdown, and 502 from the sender when intake is full.
The suite also checks failed commits, concurrent writers, privacy, limits, triage and expiry.
It removes the temporary databases and certificates on exit.
No public service, production configuration, account, model, browser or signing agreement is needed.

## Publisher setup pending approval

Use one unprivileged service account, a dedicated host or network namespace and encrypted persistent local storage.
Keep the inbox outside the source tree, web roots, shared folders and backups.
Use a trusted parent directory writable only by the operator.
Run from the repository root with its locked environment, a clean environment and no application credentials.

```sh
inbox=/var/lib/triune/mobile-reports
.venv/bin/python -IB deploy/mobile-reports/reports.py "$inbox" init
.venv/bin/python -IB deploy/mobile-reports/reports.py "$inbox" serve --port 8765
```

Run `init` once with an unused absolute path under an existing parent.
It creates a 0700 directory and 0600 SQLite database.
The single process listens on `127.0.0.1` with access logging and forwarded-header trust disabled.
Any process reaching that socket can submit, so isolate it with the proxy.

Before enabling a server, verify these controls with the publisher.

- Terminate trusted HTTPS at a dedicated origin and allow only the approved self-hosted servers' network sources to POST the exact path.
  The sender supplies no publisher credential.
  Deny all other methods, paths, query strings and sources.
- Limit connections, header time, body size (8192 bytes), upload time (5 seconds) and per-source rates at the proxy.
  Disable disk buffering, retries, redirects, caching, response compression, access logs and request or response capture throughout the stack.
- Monitor aggregate failures, capacity and oldest open age without recording text, addresses or receipts.
  Verify disk durability, access restrictions, clock accuracy and storage disposal.
- Approve the privacy terms, permitted recipients, retention period, moderator rota, escalation contacts and response targets.
  Verify the public policy and support pages separately before enabling delivery.

Set the self-hosted server's `TRIUNE_MOBILE_COMPANION` field `reports_url` to the approved HTTPS origin plus `/intake` alongside its disclosure.
Do not use a query token or a URL supplied by a reporter.

## Intake contract

Send JSON with only `category` and an optional `comment` of at most 1000 characters.
The shared `ContentReport` defines the categories.
Only a committed insert returns HTTP 201 and a JSON object containing one opaque `receipt` string.
There is no public lookup, admin endpoint or documentation route.
A timeout can follow a successful commit, so avoid automatic retries.

The process limits concurrent connections or tasks to 16 and intake attempts to 60 per minute globally.
The rate limit resets on restart.
The database holds at most 1000 reports including resolved entries.
A full or unavailable inbox returns 503 without evicting reports.
The self-hosted route treats any missing acknowledgement as a delivery failure.

## Local triage

Use the service account in a private, unrecorded terminal with link activation disabled.
Set `inbox` as above and replace `RECEIPT` with the exact ID from the list.

```sh
.venv/bin/python -IB deploy/mobile-reports/reports.py "$inbox" list
.venv/bin/python -IB deploy/mobile-reports/reports.py "$inbox" review RECEIPT
```

1. Check the queue each shift and at least daily.
   The list shows open reports first, their categories and UTC times, without comments.
   Prioritize imminent harm and suspected exploitation for immediate escalation to the designated safety contact.
2. Review one escaped plain-text comment at a time.
   Treat it as untrusted and potentially identifying.
   Never open links, run commands, request files or copy text into logs, tickets or models.
3. Investigate with synthetic examples and escalate product defects privately using the minimum necessary information.
   A receipt confirms intake only.
   The inbox has no reporter identity, reply channel or access to the original chat.
4. After action, run `resolve RECEIPT` to erase the comment and record the resolution time.
   Use `delete RECEIPT` for approved immediate removal of the entire row.
   Both are irreversible.

```sh
.venv/bin/python -IB deploy/mobile-reports/reports.py "$inbox" resolve RECEIPT
.venv/bin/python -IB deploy/mobile-reports/reports.py "$inbox" delete RECEIPT
```

The proposed expiry threshold is 30 days from receipt, including open reports.
Check the clock and pending escalations daily, preview the count, then apply after review.
The apply command recalculates eligibility and permanently removes all eligible rows.
No automatic expiry runs.
SQLite secure deletion cannot remove external snapshots or guarantee physical erasure.

```sh
.venv/bin/python -IB deploy/mobile-reports/reports.py "$inbox" expire
.venv/bin/python -IB deploy/mobile-reports/reports.py "$inbox" expire --apply
```

Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
