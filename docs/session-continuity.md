# Session continuity across clients

Opening a chat subscribes to its history and live work.
Restoring working context prepares a runner.
Only an identified send or continuation requests execution.

## Client contract

Use the [server reconnect contract](../omnigent/server/API.md#reconnect-contract) and existing navigation, composer, retry and branch controls.
Keep authorization, committed history, runner selection and delivery decisions on the server.

| Operation | Client responsibility |
| --- | --- |
| Switch A → B → A | Scope drafts and reader positions by server, account and chat while leaving running work alone. |
| Navigate | Drop the previous chat’s deep link. |
| Reconnect | Resume from the last completed position, revision and epoch, updating items by ID in position order. |
| Reset | Stage changes until the matching completion and expected rows arrive. |
| Send | Allocate a fresh `data.stable_id` per intention, even for equal text, and reuse it as `Idempotency-Key` on retry. |
| Reconcile | Match saved `input_stable_id` to the send independently of the saved item ID and queue identity. |
| Lost acknowledgement | Keep the message waiting in the chat when the server lists it in `pending_inputs`. The server settles it from recorded evidence, so never send it again. |
| Follow-up | Recheck the current turn when a final answer arrives without a matching completion signal. |
| Host switch | Keep the observed host with each pending input. Recheck the binding before retrying on another host. |
| Branch | Capture a committed parent item or completed response and use child-local item IDs after copying. |
| Empty branch | Use `empty_history: true` for a known empty prefix and wait when the boundary is unknown. |

Follow the [silent recovery decision](../.holz/records/session-continuity-silent-recovery.json).
Successful recovery and history reduction produce no banner, confirmation, chat message or other notice.
Keep internal references in working context only.
Preserve the committed transcript and unsent input.
Surface an error only for a real blocker.

## Recovery after a service restart

The local updater records the last committed item before stopping an active session.
The server can return healthy before the host connects its runner.
A checkpointed request to resume an interrupted turn can receive `recovery: "no_runner"` when the server identifies an offline user-run host before attempting a launch.
The updater may retry that same checkpoint within its startup deadline only when the server also confirms that it refused the request and queued and recovered nothing.
Each attempt checks the owner, current session and pending requests again.

Idle and waiting sessions use `restore_only` to reconnect without requesting a turn.
Neither that operation nor a checkpointed restart retries previously failed user inputs.
Ordinary manual Retry keeps its existing behavior.

A lost reply or a generic failure leaves delivery uncertain.
The updater asks for a receipt without requesting execution.
When no recovery was claimed, a later completed exchange with the user can supersede the interrupted turn.
An unresolved claim still needs evidence of the original outcome.

## Queued follow-ups

The web client uses the server queue only when `GET /v1/info` explicitly returns `durable_message_queue: true`.
[ServerInfoResponse](../omnigent/server/app.py) publishes this capability when the durable dispatcher is present.
The [composer](../web/src/store/chatStore.ts) submits each eligible busy-chat follow-up to the session's `/queued-messages` endpoint.
The server stores the message under its original author and destination and keeps dispatching eligible messages after every browser closes.
An older server without the capability still needs a running client to submit follow-ups through `/events`.

| Signal | Delivery behavior |
| --- | --- |
| Final text appears | Keep waiting while the turn is running. |
| Status readings disagree | Recheck the session and ignore an older result if a newer turn starts. |
| Turn ends and the chat is ready | Submit the first eligible draft once and retain its contents until acknowledgment. |
| The first draft needs review or a retry | Hold automatic delivery in this chat until the author resolves it. |
| Input accepted | Match the saved input receipt separately from turn completion. |

**Saving** means the server has yet to confirm custody.
The browser keeps a recovery copy of text and files during handoff when storage is available.
A local backup can be recovered in that browser profile, but only server acceptance lets another device see a queued message.
Unsent edits remain in the originating browser.
If the connection drops, reconcile the original submission ID first.
Retry automatically only after positive evidence of non-delivery and a fresh destination check.
Keep an ambiguous send available for deliberate retry without treating a timeout as a refusal.
An explicit Stop or access change still takes precedence.

Automatic recovery from missing web assets waits for draft writes to complete.
If a draft changes during the wait or saving fails, the page stays open.
Replacing an attachment creates a new revision even when the name, size and message text are unchanged.
Wait for saves before forcing a manual reload.

The session detail and list responses include an opaque `queue_binding` for the author and current chat destination.
The client captures it with the queued draft and sends it in `X-Triune-Expected-Queue-Binding`.
The server checks it against the current destination at admission.
A move, harness change or account change can therefore prevent an automatic send even when the browser has a stale view.

If the saved destination is missing or has changed, open the held draft in the composer, check the selected destination and send it explicitly.
A browser that loaded an older web client needs a refresh to use this protection.
The check compares current access and destination with the captured destination.
It cannot detect a revocation and restoration that happened entirely offline with identical final access and destination.

A server queue row with `dispatching: true` has left the shelf.
Show it in the chat as waiting for the agent, under its `pendingId`, until it is read or returns in `recovered`.

An immediate Stop may interrupt Codex before it records the opening prompt.
The runner pairs the input with the exact native turn and checks its complete record.
Only a confirmed interruption with no recorded input can return that opening message to the recovery shelf.
Missing or partial history leaves the input waiting for evidence.
Recovery never resends that draft on its own.

The [follow-up decision](../.holz/records/composer-queued-follow-up.json) keeps automatic dispatch in FIFO order within each chat.
Always steer cannot skip an existing queue.
Explicit reordering or sending a selected draft changes priority.
The client restores failed batch sends in their original order ahead of newer drafts.
An entry marked for manual retry blocks automatic dispatch at the head.

Steering and Stop are separate requests.
The intended steering policy prefers delivery after the current model step where reliable, permits immediate steering elsewhere on capable harnesses and uses the ordinary queue when steering is unavailable.
See [composer controls and verification](../feature-map/composer.md#queued-follow-ups-and-steering) and the [closed-browser test](../tests/e2e_ui/chat/test_server_queue_delivery.py).

## Current coverage

The [web client tests](../web/src/lib/sessionContinuity.test.ts) and [server tests](../tests/server/test_session_continuity_contract.py) consume [shared cases](../shared/session-continuity.cases.json).
The web tests drive draft and reader storage, wire parsing, replay, request construction and boundary selection.
The server tests exercise persisted replay, receipts and branch copies in an isolated database.
Fixture item IDs stand in for generated IDs, and the epoch and revisions are local to each stream.

Run from the repository root.

```sh
(cd web && pnpm exec vitest run src/lib/sessionContinuity.test.ts)
.venv/bin/pytest -q tests/server/test_session_continuity_contract.py
```

These checks use simulated transport and dispatch.
They do not establish device behavior, visible silence during recovery, or exactly-once provider execution.

## Proposed native iOS pilot

The [current iOS shell](../web/ios/README.md) loads the web client.
A native transcript pilot would reuse the shell’s authenticated server selection and the same session API.

1. Start read-only with one chat list and transcript using existing controls.
   Run the shared navigation and reconnect cases against the native client’s production state handling.
2. On a phone, open a running desktop chat, switch away, background the app and return after a missed edit.
   Check the same response, correct anchor and one copy of each saved item.
   Force a reduced restore and verify silence, then block access and verify the actionable error.
3. Before enabling writes, pass the delivery and branch cases with the same server.
   Drop an acknowledgement, repeat identical text as a new send and verify dispatch counts.
   Fork while the parent advances and verify both histories independently.
   Keep the existing web path available for unsupported actions.
