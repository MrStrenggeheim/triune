# Session compaction and imported history
<!-- Modified for Triune. -->

Coding harnesses compact their own context when a conversation approaches the
model's context window: older messages are summarized into a single
continuation summary, and the live agent resumes from that summary rather than
from the full transcript.
This note covers local session import and the baseline required to compact before a fork.

## The compaction boundary

Each harness records the boundary differently:

- **Claude Code** writes the continuation summary to its JSONL transcript as a
  user record flagged `isCompactSummary: true`. Triune surfaces that record as
  a single item flagged `is_compact_summary` (see
  `triune/harnesses/claude_native/bridge.py`). The preceding
  `compact_boundary` record lists recent messages that Claude kept unchanged, so
  the agent resumes from the summary, those messages and everything after them.
- **Codex** appends a `{type: "compacted", payload: {replacement_history: [...]}}`
  record to its rollout JSONL after compacting. `replacement_history` is the
  post-compaction context baseline it resumes from (the summary plus any retained
  messages); the raw pre-compaction `response_item` records stay in the
  append-only file but the agent no longer sees them. The kept range is the
  replacement-history baseline and every `response_item` after the record.

A transcript can be compacted more than once, so the boundary that matters is
the **last** one: everything before it is already folded into that baseline.

## Reporting and showing a compaction

A harness adapter reports evidence, and the server applies one rule for all harnesses.

1. While the main conversation waits for its compaction, the adapter posts `external_compaction_status` `in_progress`, which shows the live "Compacting conversation" line.
2. A finished compaction is posted once as a `compaction` item with `compaction_id`, the harness's own id for it.
   The server derives the stored row's id from it, so a repeated report adds nothing.
   Storing the row also announces it with the same id, so a page shows one row live, after a reload and on a second device.
3. `failed` ends the live line without a row after a cancelled, refused or failed attempt.
   The server does the same when the runner is lost.

| Harness             | Proof of a finished compaction                         | `compaction_id`                 |
| ------------------- | ------------------------------------------------------ | ------------------------------- |
| Claude Code, native | `isCompactSummary` record in the main chat's recording | Record id                       |
| Claude Agent SDK    | `compact_boundary` message                             | Message id                      |
| Codex, native       | `contextCompaction` item or `thread/compacted`         | Rollout window id, else item id |
| Cursor, native      | Summary blob in its store                              | Blob id                         |
| Hermes, native      | Compacted messages in its store                        | Hermes session id               |
| Qwen Code, native   | Successful `chat_compression` record                   | Record id                       |
| OpenCode, native    | `session.next.compaction.ended` or `session.compacted` | Message or event id             |
| Pi, native          | `session_compact` event                                | Compaction entry id             |

Claude's `PreCompact` and `SessionStart` hooks are no proof: background agents and summaries prepared ahead of time fire them too.
The live line of a native Claude chat follows Claude's own screen instead.
Devin names no compaction, so its row is live only.
When a page reconnects to the same server during compaction, the stream restores the original start time even if the harness reports it only once.
If the compaction ends during transcript replay, the page skips the stale progress event.

### Runner loss during compaction

The server ends unfinished progress on a host exit report, an acknowledged stop or replacement of the bound runner.
This also applies when a native harness compacts outside a running turn.
An exit report for a previous runner cannot end progress on the replacement.

A dropped stream alone leaves the original timer running while the relay retries for 90 seconds.
If the server holds the turn for an offline host, progress survives that hold too.
When recovery expires, the server ends the live line without adding a completed row.

## Rebuilding a chat after a compaction

A stored marker replaces earlier messages only when it holds the complete context left by a real compaction of that chat.
In doubt every message stays, because a long prompt can be shortened again and a dropped message is gone.
All rebuild paths use `replaces_history` in `triune/entities/compaction.py`.
A message that the agent has not read yet moves behind the new marker, because the marker cannot contain it.
Earlier versions also stored a background agent's compaction in the main chat; the API flags those rows with `false_marker` and the web hides them.

## Import trimming

`load_claude_session` / `load_codex_session`
(`triune/session_import/local.py`) mirror the agent's working context when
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

FORK-COMPACT-FIRST-35 has a server and store contract.
The offer remains disabled for every harness.

1. A trusted adapter captures a committed source prefix by item, response, or current tail.
   The store saves the request ID, exact last item, replay format, and digest of the ordered prefix.
2. The adapter verifies its native compaction ran on exactly that prefix and supplies the durable result for that request.
   The store checks the capture and keeps the result outside the source transcript.
3. Fork and durable subchat creation use the captured `up_to_item_id` and completed `compaction_request_id`.
   The store rechecks the digest in the fork write transaction and places the baseline after the copied prefix, before the branch reference.
   Later appends, including appends in the same response, stay outside the fork. [Fork store](../triune/stores/conversation_store/sqlalchemy_store.py)

Enable the offer only when the resident harness reports effective automatic compaction settings and comparable usage for the selected prefix, and the target can replay the stored result.
Use the context ring's usage when it covers the selected prefix and uses the harness's compaction accounting.
Percent of model capacity and a manual compact command do not establish eligibility.

| Harness       | Missing evidence                                                                                                        |
| ------------- | ----------------------------------------------------------------------------------------------------------------------- |
| Codex native  | Ephemeral replay baseline export, verified Triune-to-native prefix mapping, and resident threshold telemetry.           |
| Pi native     | Read-only access to the resident threshold and a prefix-bound compaction operation that identifies the new saved entry. |
| Claude native | Structured resident threshold and historical usage, plus proof linking an exact-prefix request to its saved summary.    |

The Claude transcript marker identifies a compaction summary. [Bridge](../triune/harnesses/claude_native/bridge.py)

Store fixtures cover capture at the tail and at historical item and response boundaries, unrelated completions, conflicting retries, later appends, and prefix changes before commit.
Route fixtures verify that ordinary native compaction support leaves the fork gate closed. [Store tests](../tests/stores/test_conversation_store.py), [route tests](../tests/server/routes/test_sessions_fork.py)

### Codex native probe

The installed app-server reported Codex 0.169.1.
An isolated HTTP Responses fixture supplied two completed turns with distinct markers, then one serialized compaction on each fork through the first turn.
Earlier local WebSocket timelines confirmed ordinary turn identity and completion through the forwarder.
The new fixture exercised compaction with synthetic responses and a byte-for-byte unchanged source rollout.

| Fork mode                     | Observed result                                                                                                                                                                                                                                  |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Ephemeral                     | A paginated source required `excludeTurns: true` with `ephemeral: true`. The compaction input included the first marker and excluded the second. The next local request used the summary in memory. The child had no rollout path or JSONL file. |
| Disposable persistent control | `lastTurnId` retained the first native turn and its item IDs. One compaction wrote one `compacted` record with `replacement_history` that excluded the later turn. The next local request used that summary.                                     |

`thread/compact/start` accepted only a thread ID and acknowledged with `{}`.
On each fresh child, the sole manual request produced a matching compaction item lifecycle and completed turn, so serialization supplied request correlation in the fixture.
The ephemeral child rejected history reads with `includeTurns` and turn pagination, and item pagination was unavailable.
The persistent child's history RPCs exposed the compaction item without its replacement history.
An ephemeral adapter therefore lacks a supported way to export the baseline before that child disappears.
The persistent control establishes a candidate for completed native turns when the adapter owns the child and verifies the new rollout record before saving the receipt. [Pinned fork and compaction protocol](https://github.com/openai/codex/blob/rust-v0.169.1/codex-rs/app-server-protocol/src/protocol/v2/thread.rs), [pinned fork processor](https://github.com/openai/codex/blob/rust-v0.169.1/codex-rs/app-server/src/request_processors/thread_processor.rs)

**Prefix mapping.**
Triune uses `codex_<turnId>` for ordinary mirrored response groups and derives stable item IDs from the native thread, turn, and item IDs.
That supports matching ordinary mirrored items to a native turn.
A native fork cutoff includes the whole turn, including items after an arbitrary Triune item cutoff.
Eligibility needs proof that the captured Triune item is the final durable boundary for the completed native turn and that the mirror has fully committed that turn.
The response group and item UUID describe the mirrored rows, while the current compaction forwarder derives its coverage pointer from a separate read of the latest mirrored item. [Forwarder](../triune/harnesses/codex_native/forwarder.py), [external item persistence](../triune/server/routes/_sessions/orchestration.py)

**Threshold.**
`config/read` accepts a working directory and returned the fixture's 65,432-token process setting after `thread/start` supplied a 60,000-token thread override.
The usage notification has `last`, `total`, and `modelContextWindow`.
The resident compaction logic uses the resolved model limit, scope-specific accounting, usable context window, and post-turn policy.
The protocol supplies neither that thread's resolved budget and counted usage nor that pair for a captured historical prefix.
Keep the gate closed for both fork modes. [Pinned config reader](https://github.com/openai/codex/blob/rust-v0.169.1/codex-rs/app-server/src/request_processors/config_processor.rs), [pinned threshold calculation](https://github.com/openai/codex/blob/rust-v0.169.1/codex-rs/core/src/session/context_window.rs)

### Pi native probe

The probe ran the actual Pi 1.3.0 SDK with TUI extension bindings, a disposable on-disk session, and a synthetic summary from the pre-compaction hook.

- The extension can retain Triune's inbox ID locally, but Pi's `compact()` ignored the injected request ID and historical cutoff.
  The pre-compaction hook saw the live branch, and the persisted compaction entry's parent was the live leaf.
- The extension's idle context exposed tokens, context window, and percentage.
  An independent settings read returned 1,999 reserve tokens, while the pre-compaction hook showed the live per-model override of 4,321.
  The hook runs after starting compaction.
- Reopening Pi's session file found both new entries with their respective parents and `firstKeptEntryId` values.
  The completion callback returned neither the request ID nor the saved entry ID.
  When both runs produced identical summary text, the second `session_compact` event pointed at the first saved entry.

An eligible bridge needs an authoritative settings read before starting compaction and a way to compact the selected native prefix in isolation or reject a changed leaf atomically.
The adapter must also map that leaf to the captured Triune item and verify the resulting entry and retained range during replay.
The current Pi rebuild generates its own entry IDs and emits message records. [Pi extension API](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/src/core/extensions/types.ts), [Pi compaction settings](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/compaction.md#per-model-overrides), [Pi replay](../triune/harnesses/pi_native/resume.py), [probe](../tests/resources/pi_extensions/probe_fork_compaction.mjs)

Run the probe with a local Pi package directory containing `package.json` and `dist/index.js`.

```sh
probe_dir=$(mktemp -d)
trap 'rm -r -- "$probe_dir"' EXIT
heavy-job -- timeout --kill-after=5s 30s env -i PATH="$PATH" \
  XDG_CACHE_HOME="$probe_dir/cache" node tests/resources/pi_extensions/probe_fork_compaction.mjs \
  /path/to/pi-coding-agent "$probe_dir"
```

### Claude native probe

Claude Code 2.1.331 displays the resident auto-compaction window through `/autocompact`.
Python Agent SDK 0.2.121 exposes a context-usage response with an optional auto-compaction threshold.
The installed native terminal bridge reads status-line usage and model capacity. [Window settings](https://code.claude.com/docs/en/model-config#set-the-auto-compact-window), [SDK context usage](https://code.claude.com/docs/en/agent-sdk/python#contextusageresponse), [status reader](../triune/harnesses/claude_native/status.py)

An offline SDK fork copied through the chosen assistant message UUID, excluded two later messages, assigned fresh child UUIDs, and left the source unchanged.
An isolated native fork still needs proof that the captured Triune item maps to a complete native message boundary and that compaction consumed that prefix. [SDK fork](https://code.claude.com/docs/en/agent-sdk/python#fork-session)

The adapter can identify a saved compact summary by its UUID and boundary.
The `PostCompact` hook reports the summary and trigger without the request ID or saved UUID.
The offer stays gated until the adapter can tie the saved result and resident threshold to the same captured prefix. [Hook fields](https://code.claude.com/docs/en/hooks#postcompact), [forwarder](../triune/harnesses/claude_native/forwarder.py)
