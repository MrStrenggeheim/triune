# Session orchestration
<!-- Modified for Triune. -->

An agent in a private session can send work to another session owned by the
same user, then read its status/history. It can also create private top-level
workers on its host or a new managed sandbox. Triune enables the
`session_orchestration` deployment feature by default; administrators can explicitly disable it.
A persistent personal Agent communication setting takes effect on new actions immediately,
without restarting the server. Ordinary native/child subagents are unchanged.

## Sub-features

- `child-completion` delivers results after the parent yields and lets the parent close a child in its own tree.
- `dispatch-cards`: each child has one updating activity card; steering and lifecycle events retain assignment inputs, reports and source references without duplicate task rows.
- `native-identity`: a matching dispatch's late native nickname replaces generic attribution without changing captured task identity or an expanded card.
- `task-labels`: identifier-like labels use readable words and sentence capitalization while preserving acronyms and full handoff text.
- `child-handoff`: Codex registration saves the full parent handoff as an expandable, parent-attributed child transcript message without submitting another model input.
- `completed-work`: completed parent turns fold task and reply cards with process work behind one Worked control; live and unresolved wake activity stays top-level.
- `tree-expansion`: Orchestration loads direct agents initially and fetches a child list when its parent is expanded or requested through an activity link.
- `historical-context`: call `sys_session_get_history` with `around_item_id` and optional `before` and `after` counts to read past context. The anchor is included and the window stays within the 50-item limit.
- `branch-boundary`: a new fork or subchat identifies its saved source chat, title, item and response in the inherited-context boundary. Subchat boundaries direct the agent to the side question.

- `personal-setting`: Settings → General → Agent communication controls new peer messages and independent worker creation for the signed-in user. It defaults on; an administrator disable remains authoritative.

- `message`: private sender, same owner and workspace; shared destinations are
  allowed and their readers see the message. Normal queue/steering applies.
- `read-results`: the manager reads history/status; replies are not forwarded.
  Existing owner-authorized reads remain allowed when a session is shared.
- `create`: `sys_session_create` retains child creation by default; `same_host`
  and `managed` placements create independent, initially private sessions.
  Managed creation uses the server's configured default sandbox provider.
- `sharing`: sharing the sender blocks subsequent sends and independent creates.
  Side chats and their children also inherit restrictions from the source chain.
  Accepted work, including tasks saved while a worker starts, continues. Making
  the sender private restores eligibility.
- `scheduled`: newly scheduled runs, their forks and children cannot use the new sends
  or independent creates. Ordinary scheduling, child work and reads stay available.
  An owner can still message a long-lived private manager directly.
- `refusal`: disabled flag, another owner, shared sender or wrong runner binding
  refuses the operation. Unsupported servers reject independent creation without
  falling back to ordinary creation. Timeouts, 408/429/5xx responses and invalid
  acknowledgements are uncertain and must not auto-retry. After uncertain
  creation, inspect existing sessions before creating another worker.

## How to get to it (user POV)

- Open Settings → General and change Agent communication. It persists on the server for your account and applies without reload or restart. Accepted work is not cancelled.

- In an SDK session's Chat, ask the agent to send a task using
  `sys_session_message`, then inspect the destination's history.
- In a native session's Chat or agent terminal, ask for the same operation;
  the native MCP relay supplies the tools.
- In a session with creation tools enabled, ask for a worker with
  `sys_session_create` and `placement="same_host"` or `placement="managed"`.
- Use the existing Share dialog to share the sender or receiver, then repeat.

## Driving it with the repro environment

Preconditions: use an isolated test server with the default-enabled feature and personal preference.
Use `TRIUNE_FEATURES=-session_orchestration` to exercise the administrator override.
Own both sessions. Same-host creation requires a connected
owned host/workspace. Managed creation requires a launch-capable provider in the
server's sandbox configuration (for example, Modal or Daytona). Internal deployments
can supply their own provider through the existing launcher interface.

- Own environment: `uv run --no-sync pytest
  tests/e2e/test_private_session_orchestration.py --reruns 0` uses real local
  host, server, SDK and Codex processes with a scripted model. It submits chat
  requests over HTTP and checks send, history reads, same-host creation, and
  sharing refusal. It also checks that unconfigured managed creation gives a clear
  refusal without creating a session. Codex and tmux are required for the native row.
  It also fires an owner-created schedule through the real server/host and checks
  that the resulting worker cannot message a peer or create an independent worker.
- Component integration: `uv run --no-sync pytest
  tests/server/integration/test_session_orchestration.py --reruns 0` checks the
  authenticated routes, ownership stores, refusal matrix and managed request /
  durable startup contract with simulated provisioning. It covers default provider
  selection for self-hosted and embedding configurations. Runner tests cover an absent
  orchestration route without falling back to ordinary creation.
  Two ASGI replicas sharing a database verify host routing for root, child and
  side-chat destinations with the production runner client/auth and a simulated
  ingress. Same-host creation covers root/child managers, inherited host routing,
  legacy keyless routing and refusal before writes on the wrong replica. A tunnel
  loss after workspace validation leaves one discoverable worker and reports
  uncertainty without retrying creation. Queue tests check refusal before saving
  and replay after sharing. Scheduled-origin tests include full forks after
  schedule-history deletion.
- Browser/terminal manual check: send a distinctive task to a second session;
  open its Chat and confirm the source label and result. Ask the manager to
  read it. Share the manager and repeat: the tool must report refusal and the
  destination must contain no new task. API runs do not prove these UI actions.
- Live sandbox provisioning and native terminal-entered prompts require separate
  verification; local process checks do not cover them.

- Personal setting browser checks: `tests/e2e_ui/sessions/test_background_session_titles_setting.py::test_agent_communication_defaults_on_and_persists_without_restart` covers desktop/mobile server saves and reload persistence.
- Personal setting API/store checks: `tests/server/routes/test_preferences.py`, `tests/stores/test_preference_store.py` and `tests/server/integration/test_session_orchestration.py` cover strict input, identity isolation and immediate admission changes.

### Independent child completion

A parent can close a child by ID after receiving its result, including a child with a plain title from `sys_session_create`.
The close tool checks the parent link and shared root before marking the child closed.
Verify that a root or a different tree cannot be closed in `tests/runner/test_runner_dispatch.py` and `tests/tools/builtins/test_sys_session.py`.

A parent using `sys_session_send` can end its turn while its child continues.
The released parent publishes its ordinary idle status on runner-owned turns; the child session retains its own activity.
A new user message can run immediately, and child completion delivers a System input through the existing durable input queue.
The runner serializes parent inputs and `sys_read_inbox` collects the child result.
Frontend clients observe the System occurrence and subsequent parent turn; opening a child card requires no synthetic resume message.

A submitted wake without a consumption receipt stays pending until the runtime can confirm delivery.
Triune-owned dispatches have restart-recoverable child results and stable wake identities.
When a native Codex child finishes after its parent goes idle, Triune records the child turn and queues a System input for the parent.
The parent can finish its first turn immediately and read the child's result on its next turn.
Each wake retains a fallback for every included child; missing or truncated results identify the session and turn for lookup.
The transcript omits confirmed wake rows whose recorded child outcomes all succeeded, regardless of excerpt text or loaded child cards.
Failed, cancelled and uncertain outcomes retain their diagnostics.
Explicit `wait_agent` calls continue to receive the native wait result.
During a native wait, the parent activity indicator names the target children and the transcript omits the wait tool card.
For independent background work requiring a Triune inbox wake, use `sys_session_send`.

The gated mock-provider scenario in `tests/e2e/test_delegation_yield.py` exercises both idle and busy parent delivery.

## Gotchas

- Native echo suppression uses a registered client ID or exact native item/turn identity tied to the persisted dispatch.
Missing correlation preserves the message, even when its text equals a prior handoff.
- Repeated registration of the same native call does not duplicate its card or child handoff.
A later call with a full prompt creates a distinct assignment; metadata-only discovery preserves the current one.
- Task/reply and label checks: `web/src/lib/subagentActivity.test.ts`, `web/src/components/blocks/SubagentActivityMessage.test.tsx` and `SubagentTaskRow.test.tsx`.
- Dispatch persistence and native input identity: `tests/server/routes/test_subagent_activity.py`, `tests/harnesses/codex_native/forwarder/test_subagents.py` and `test_user_messages.py`.
- Completed-turn grouping, live activity, manual expansion and search reveal: `web/src/lib/renderItems.test.ts` and `web/src/components/blocks/BlockRenderer.test.tsx`.
- Assign three different tasks, finish them, and inspect the parent and each child.
Expect distinct task/report pairs, full expandable child handoffs, refreshed native names and one completed Worked fold.
- Repeat identical text as genuine human input.
It must remain visible unless its native identity exactly identifies an already persisted nonhuman receipt.

- The administrator feature is a startup snapshot; changing its environment override needs a restart. Personal preference changes are checked on each new agent action.
- Turning the personal switch off does not stop or delete existing chats, cancel accepted work, or disable ordinary child/native subagents.

- Same host also means the same workspace, inherited together from the host-bound
  ancestor for child managers. Separate sessions do not isolate filesystem edits.
  Managed creation reserves its routing host ID when supported by the server.
  If the same-host worker is created but its first task is not confirmed, the
  result includes a top-level error and the created session ID. Inspect that
  session before continuing; do not automatically create a replacement or resend.
  A policy-denied first task also returns an error with the policy reason, while
  retaining the worker ID. Message acknowledgements require a boolean `queued`;
  `queued: false` alone means synchronous handling, not denial.
- Unconfirmed creation includes the requested agent ID/title and any reserved
  managed host ID. Use `sys_session_list`'s `sessions` results to discover candidate
  session IDs, then `sys_session_get_info` to inspect their metadata. A host ID is
  not a session ID; these hints do not prove creation or uniquely identify a worker.
  Same-host `wrong_replica`/409 responses can occur before persistence or during
  launch afterward, so the runner treats them as uncertain and never auto-retries.
  An early wrong-replica refusal creates no row; a late launch failure may leave
  one that the owner can inspect. Keyless legacy routing must be configured on
  the runner; independent creation has no automatic routing fallback.
- Independent creation uses `/v1/sessions/orchestrated`, which requires a source;
  older servers cannot silently accept the request as ordinary session creation.
- A shared receiver can continue working but cannot message back while shared.
- Privacy checks govern these tools. They do not confine arbitrary code holding
  owner credentials or sanitize shared content the manager reads.
- The source token authenticates its runner, not an exact session within that
  runner. Runners are trusted for every session they host: another private owned
  session on the same runner can be named as the source. Stable-ID runner pools
  using allow-listed tunnel tokens are unsupported;
  this gate requires token-derived runner IDs and refuses other bindings.
- Side chats must be private and have a private, owned, available source chain
  to send work or create independent workers. Nested side chats and their children
  inherit this restriction. Missing or cyclic source chains are refused. Ordinary
  reads and incoming work remain available; making the source private restores
  eligibility without erasing copied history.
- Peer messages retain task text, authenticated source/correlation metadata and durable receipt state.
  They do not forward per-event model/tool overrides. Stable message UUIDs support deduplication.
  Typed communication metadata records trusted source/correlation and renders as agent activity even when a model transport uses a user input role.
  A textual source prefix alone is not trusted provenance; ordinary users cannot forge the protected metadata.
  A pre-dispatch failure marks the peer receipt as **Delivery failed** and preserves the destination turn's status.
  **Retry delivery** requeues only the selected failed receipt for its original sender, as capacity permits. Stop closes retry for earlier failures.
  The failure retains its input identity outside the pending queue.
  Readers can include peer failures in the paginated startup receipts with `include_peer_failures=true`.
  The snapshot label `triune.peer_failures_retained` stays true after the first retained failure.
  Session Retry recovers the runner and its non-peer startup inputs.
  The recipient transcript and the authorized sender's outbox receive the updated receipt while their chats are open.
  When native submission may have succeeded, the receipt stays unconfirmed until the matching native input arrives.
- Admission is the final source check before delivery or saving a startup task.
  A queued result means acceptance, not execution; destination policy may still
  deny the task during startup replay. Successfully queued tasks can finish after
  the sender is shared; replay retains
  normal destination permissions and policy checks. The check and subsequent
  dispatch/save are not one atomic transaction. Unsharing does not erase history.
- For peer messages, an explicit wrong-replica refusal permits a bounded re-address.
  If the subsequent host lookup fails, the task was not delivered. A successful
  lookup with no host may still attempt legacy keyless delivery; uncertainty on
  that POST remains uncertain. Timeouts,
  other refusals and unparseable delivery acknowledgements are never retried.
- Scheduled origin is recorded before launch, cannot be edited by clients, and
  survives deletion of the schedule and full forks. Forking a scheduled run to
  continue interactively intentionally keeps the orchestration restriction in v1.
  Sessions predating this marker may have no
  recoverable scheduling origin; their upgrade policy still needs a decision.
- Existing child creation and `sys_session_send` keep their parent/completion
  semantics. Independent workers use `sys_session_message` for later work.
- The server enforces the flag even though tool schemas are discoverable while
  it is disabled. Peer messaging has no additional per-agent opt-in; creation
  retains its existing `spawn` advertisement gate. No schema migration or
  per-owner settings page is needed.
  V1 treats eligible private agents as delegates across the owner's sessions.
  Unlike sharing, messaging does not grant another user access, but untrusted
  content can still influence an agent to steer other owned sessions. Enabling
  the flag accepts that broader trust; hiding a tool is not authorization.
