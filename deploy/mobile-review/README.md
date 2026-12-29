# Triune synthetic mobile review

This loopback demo serves the compiled Triune web app and simulates one private chat about paper planes.
Everyone gets the same two scripted commands and the same disclosure.
It requires no account, runner, model, tools, database, external service or provider configuration.
Use synthetic input only.

## Run from the repository root

Use the development environment from the repository lockfile with Python 3.12, aiohttp and Playwright Chromium already installed.
The simulator itself needs only Python and aiohttp.
Use a trusted production SPA build without environment overrides, personal configuration or injected credentials.
The default directory is `triune/server/static/web-ui`.
If it is missing, build in a disposable checkout with the installed project tools.

```sh
heavy-job -- pnpm --filter web run build
```

Run the automated checks first.
Each test owns its listener and closes it on exit.

```sh
heavy-job -- .venv/bin/python -B -m unittest discover -s deploy/mobile-review -v
```

To check an existing build elsewhere, set `TRIUNE_REVIEW_SPA` to its absolute directory for the tests and pass the same directory to the simulator with `--spa`.
For the 0.1.11 baseline without the store gate, append `-k test_chat -k FixtureTest`.
To run just the HTTP checks without a build or browser, append `-p test_review.py` to the test command.

```sh
.venv/bin/python -IB deploy/mobile-review/review.py
```

The command prints an ephemeral address on `127.0.0.1`.
Use an isolated browser profile with outbound access disabled except to this origin.
Keep the listener private and use the exact printed address.
Never forward ports, publish it through a proxy or connect a personal profile.

1. Open the root address and expect **Scripted demo · Paper planes** and the synthetic chat disclosure.
2. Send `plan` in the existing composer and expect a three-step checklist including **Test the glide.**
3. Send `tip` and expect a reply about folding the wings to the same height.
4. Reload to see both replies, then open the root in a separate isolated browser context and expect only the initial exchange.
5. Press Ctrl+C to stop the server, then discard the browser profiles.

## Isolation and limits

| Area | Behavior |
| --- | --- |
| Browser | The unmodified app may retain drafts and preferences locally and show unsupported actions. |
| Server | One in-memory transcript per random HttpOnly, SameSite=Strict cookie. Tabs in one profile share it. |
| Reset | After 15 minutes, connections close and the transcript expires. Reopen the root to start again. |
| Limits | 32 clients, eight live connections and 20 new turns per client, 4 KiB JSON body limit. |
| Input | Exact lowercase `plan` or `tip` only. Other prompts are denied. Identical retries reuse the original turn. |
| Transport | A JSON acknowledgment and server-sent events deliver each turn. The updates WebSocket carries no actions. |
| Resources | No file, workspace, terminal, login, proxy or model operations. Unknown routes fail closed. |
| Assets | Startup snapshots selected compiled files. Requests cannot select filesystem paths. |
| Reports | Simulation only. The server discards the comment and never contacts a publisher. |

The simulator checks loopback peer, Host, origin and browser fetch metadata and disables access logging.
It rejects forwarding headers except the SPA’s exact echo of the synthetic guest label.
Only the random cookie selects a chat.
Its content security policy limits connections to this origin and blocks frames, popups, workers and form destinations.
These controls cannot prevent all top-level navigation, device actions or local browser storage.
Use the automated test for a browser with enforced HTTP and WebSocket routing.

## Companion contract and remaining work

Both `GET /.well-known/triune.json` and `GET /v1/info` advertise the same numeric version 1 `mobile_companion` disclosure with **Local demo simulator** as the only recipient.
The manifest declares auth mode `none` and the simulator presents an existing non-admin `synthetic-guest` identity to the app.
The demo disclosure requires the literal `/privacy/` path on the simulator origin.
The notice describes simulation, expiry and device storage.
The **Privacy policy** link opens the notice in the same tab from consent and Settings → General.
**Return to demo** opens consent again and restores the sample conversation after approval.
The server accepts a same-origin JSON `POST /api/mobile/reports` from an active demo browser, for example `{"category":"unsafe","comment":"Sample only"}`.
HTTP 201 with `{"receipt":"demo-id"}` is a simulated response and provides no evidence of delivery.
The [report dialog](../../web/src/mobile/ReportDialog.tsx) labels simulated reports and confirms that the demo discarded the comment.
No report leaves this simulator.

This fixture uses HTTP loopback.
Store builds require HTTPS, and live disclosures require a public HTTPS policy URL.
Keep outbound access disabled while exercising the fixture.
An authorized isolated HTTPS environment and verification on signed iOS and Android clients remain prerequisites for a store review handoff.
Keep the release checks intact.
This fixture does not test native sign-in, live moderation, account management or real provider behavior.

## Verification scope

- [Browser checks](test_browser.py) use fresh Chromium contexts at 390 × 844 with touch and 1280 × 900 with a mouse.
  They exercise both sends and reload, fail on attempted external requests or page errors, and allow the two expected 404 probes for workspace resolution and GitHub resources.
- The mobile test sets only the iOS or Android bridge markers and store flag in a fresh touch context.
  It follows the privacy link from consent and Settings → General to the loopback notice and uses **Return to demo**.
  Settings reads a fixed configuration with session orchestration disabled.
  It checks decline before session access, consent, sending, simulated reporting and fresh consent after reload.
  This exercises the SPA without device privileges or an installed app.
- [HTTP checks](test_review.py) verify disclosure parity, simulated reports, per-client isolation, replay, capacity limits, expiry of live connections and blocked operations.
- [The browser chat contract](../../tests/browser_ui/chat/session_contract.py) defines the reference message, history and stream shapes.
  This separate listener exercises real cookies, HTTP and streaming without a browser mock, application import or server process from the product.

Repeat the checks against the final compiled client for each release.
Record the exact build digest and desktop, touch and store results with the private release evidence.
