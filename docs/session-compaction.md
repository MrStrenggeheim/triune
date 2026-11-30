# Session compaction and imported history

Coding harnesses compact their own context when a conversation approaches the
model's context window: older messages are summarized into a single
continuation summary, and the live agent resumes from that summary rather than
from the full transcript. This note covers how compaction affects **importing**
a local harness session into Triune.

## The compaction boundary

Each harness records the boundary differently:

- **Claude Code** writes the continuation summary to its JSONL transcript as a
  user record flagged `isCompactSummary: true`. Triune surfaces that record as
  a single item flagged `is_compact_summary` (see
  `omnigent/harnesses/claude_native/bridge.py`), which is the reliable,
  always-present compaction signal — the post-compaction `SessionStart
  source=compact` hook that would otherwise persist the boundary is flaky and
  sometimes never fires. The agent resumes from that summary, so the kept range
  is the summary and everything after it.
- **Codex** appends a `{type: "compacted", payload: {replacement_history: [...]}}`
  record to its rollout JSONL after compacting. `replacement_history` is the
  post-compaction context baseline it resumes from (the summary plus any retained
  messages); the raw pre-compaction `response_item` records stay in the
  append-only file but the agent no longer sees them. The kept range is the
  replacement-history baseline and every `response_item` after the record.

A transcript can be compacted more than once, so the boundary that matters is
the **last** one: everything before it is already folded into that baseline.

## Import trimming

`load_claude_session` / `load_codex_session`
(`omnigent/session_import/local.py`) mirror the agent's working context when
importing:

- **Transcript at or below `_IMPORT_COMPACT_TRIM_BYTES` (2 MB)** — the full
  history is imported. The full record is cheap at this size and useful to
  browse, and a short transcript may not have compacted at all. (For Codex this
  means the raw pre-compaction records are kept and the `compacted` record is
  ignored, matching the prior behavior.)
- **Transcript larger than 2 MB** — it has almost certainly been compacted at
  least once, so the import keeps only the items from the last compaction
  boundary onward. This is what the agent itself would reconstruct on resume, and
  it keeps a single import from replaying megabytes of pre-compaction records the
  agent no longer holds.

The threshold is on the on-disk transcript byte size, not on the serialized item
count, so it reflects roughly the same signal the harness uses to decide when to
compact. A transcript that grew past 2 MB without ever compacting imports whole —
trimming only ever drops records the agent has already summarized away.

## Compact first before forking

FORK-COMPACT-FIRST-35 is blocked at `614eb3c86` by three gaps in the fork and compaction contracts.

| Required evidence | Current contract |
| --- | --- |
| Effective automatic threshold and support | The ring reports used tokens against model capacity, and the composer exposes the manual command by harness family. [Context ring](../web/src/components/composer/ComposerContextRing.tsx), [composer](../web/src/pages/ChatPage.tsx) |
| Persisted result for the exact request | HTTP 202 with `queued: false` acknowledges runner admission, and completion is session-scoped. [Session events route](../omnigent/server/routes/sessions/routes_events.py), [stream publishers](../omnigent/server/routes/_sessions/helpers.py) |
| Baseline for the captured prefix | The fork store copies rows through the selected item or response and excludes later appends even when a compaction's `last_item_id` points exactly at the cutoff. [Fork store](../omnigent/stores/conversation_store/sqlalchemy_store.py) |

The route forwards a bare `compact` control, while the separate `compaction` event appends a row with a freshly generated response ID. [Session events route](../omnigent/server/routes/sessions/routes_events.py)
Codex can publish completion before storing the result, and its persistence path reads the latest rollout compaction and the current mirrored tail separately. [Codex forwarder](../omnigent/harnesses/codex_native/forwarder.py)
Pi assigns a local queue ID that the runner discards, and the extension callback emits status without a durable result reference. [Pi queue](../omnigent/harnesses/pi_native/bridge.py), [runner control](../omnigent/runner/native_controls.py), [Pi extension](../omnigent/resources/pi_native/omnigent_pi_native_extension.js)

Before enabling the offer for a harness, verify its effective automatic threshold and resident compaction support.
The control must bind the request to a captured source boundary and return a matching durable result.
Fork creation must verify that result against the captured boundary as part of choosing the inherited baseline, including for a whole-session fork whose source may have advanced.
An older cutoff requires a baseline whose input is limited to the selected prefix and which the target can resume or rebuild.
The coverage cursor alone cannot establish the input range of replacement history.
The fork dialog and durable subchat creation can then share the eligibility check and keep the original fork settings available for retry or **Fork as is**.

`test_fork_compaction_respects_cutoff_and_remaps_copied_boundary` exercises both cutoff forms with a later append and verifies cursor remapping for a whole-session fork. [Store test](../tests/stores/test_conversation_store.py)
