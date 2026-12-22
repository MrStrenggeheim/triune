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
| Lost acknowledgement | An unknown outcome blocks automatic resubmission. |
| Follow-up | A final answer can precede more work. Recheck the same turn before releasing queued input. |
| Host switch | Keep the observed host with each pending input. Recheck the binding before retrying on another host. |
| Branch | Capture a committed parent item or completed response and use child-local item IDs after copying. |
| Empty branch | Use `empty_history: true` for a known empty prefix and wait when the boundary is unknown. |

Follow the [silent recovery decision](../.holz/records/session-continuity-silent-recovery.json).
Successful recovery and history reduction produce no banner, confirmation, chat message or other notice.
Keep internal references in working context only.
Preserve the committed transcript and unsent input.
Surface an error only for a real blocker.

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
