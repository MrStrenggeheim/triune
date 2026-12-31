# Triune modifications

Triune is an independently maintained agent workspace.
The [source attribution](NOTICE), this record and the retained Git history identify the inherited material and our changes.

| Source boundary | Reference |
| --- | --- |
| Upstream base | [Project identified in NOTICE](NOTICE), version `v0.20.0` |
| Imported custom baseline | `4646d0bbd9492eed3bff0e95d39f8ac85d1b1eb8` |
| New product repository | https://github.com/MrStrenggeheim/triune, branch `main` |

The baseline includes the custom dockable workspace, independent resource views, Explorer, search, attachments, terminals, notifications and workspace controls.
Those previously Apache-licensed features retain their original permissions.

## Native iOS workspace (IOS-092)

- Update the SwiftUI connection form and add adaptive Chats navigation, a Views sheet and quick settings for iPhone and iPad.
- Add a versioned bridge between WebKit and the authenticated web client for [native workspace controls](feature-map/mobile-workspace.md#native-iphone-and-ipad-workspace).
- Connect native text entry, attachment pickers, transcript selection, model selection and request review to existing web actions and delivery checks.

## Triune 0.2.0 candidate

- Replace earlier console, package, configuration, protocol and storage identifiers with Triune names.
- Document the [operator cutover](docs/managed-updater-migration.md) required for existing installations.
- Use separate Triune store identities, broker sign-in with matching redirect URIs and keep the original iOS credit in [NOTICE](NOTICE).
- Remove the upstream duplicate-PR workflow derived from MLflow and the old disk-image artwork containing an HP color profile.
- Prepare an opt-in companion disclosure, a private publisher reporting path and a synthetic review workspace.
- Retire inherited deployment workflows, internal setup options and screenshots that referenced the previous product.
- Remove company-specific sign-in, model routes, storage, deployment helpers, sandbox providers and desktop enrollment rules.
- Keep accounts, OIDC, model APIs, storage and host registration available through explicit configuration.
- Preserve server paths when joining from the desktop and scope hosting consent to the selected server.
- Isolate wheel builds so deleted modules cannot return through a previously used staging directory.
- Check product names, native identifiers and store metadata in the shared commit and push hooks.
- Keep submitted question labels readable and separate the landing-page credit from the phone import action.
- Apply response policies when a runner starts a child session and when a text segment finishes.

### Distribution notices

Triune changed inherited source, documentation, build settings and artwork.
Keep the original [NOTICE](NOTICE), [license terms](LICENSE), [additional component notices](LICENSES/Bundled-notices.txt) and [file change record](LICENSES/Triune-changes.txt) with the distribution.
The inherited NOTICE records the upstream distribution, including components that Triune has since removed.
See [Apache 2.0 section 4](https://www.apache.org/licenses/LICENSE-2.0) for the attribution terms.
Check the installed package metadata and build manifests for the dependencies in a specific release.
Vite writes the dependency names, versions and license text it finds to `legal/Web-dependencies.md` in the workspace, desktop setup and update overlay builds.
Check packages with missing text and separately shipped fonts or other assets against their original distributions.

Run `python3 scripts/attribution.py` from the repository root with the baseline history available.
The check compares inherited content across moves and flags missing or late change notices.
Use `--propose` to review the path report and header patch under `artifacts/distribution-086/attribution/`.
Use `--refresh-manifest` to regenerate the companion record for files that cannot safely carry a header.
Review those paths individually before redistribution, including generated files and binary assets.
Use `--check-package DIR` to compare the unpacked legal directory or flat app resources against the checked-in notices.

## Triune 0.1.11

### Maintenance

- Retry at the saved checkpoint when the server confirms the host was offline before any launch.
- Keep uncertain acknowledgements on the receipt-only path.
- Share viewer-specific session fields, event validation and browser receipt matching across callers.
- Read only the columns needed for transcript items and reuse sidebar parent lookups.
- Display each cycle through one root and keep session rows clear of Settings in short windows.
- Centralize child status updates and common native control responses while preserving individual harness commands.
- Reuse authenticated CLI clients and sanitize bounded startup log excerpts before display.
- Share Python SDK text and attachment handling across streaming, collected and automatic turns.
- Keep optional desktop browser method signatures aligned and run API drift and browser availability checks by default.

### Local release verification

- Boot package checks on fresh temporary state and reserve operator data for an explicit, isolated schema rehearsal.
- Preserve the interfaces used by supported applications and SDKs while allowing their internal transports to evolve.

### Transcript scrolling

- Fetch bounded history ahead of wheel, touch and keyboard movement without enlarging the ordinary opening window.
- Keep the same reading anchor while folded tool turns expand and delayed rows are measured.
- Let Jump to latest take over momentum and resume Follow at the bottom, including after a hidden pane reopens.

### Message delivery

- Accept queued follow-ups on the server and deliver them in order even when the last browser closes.
- Preserve the original input identifier, author, attachment bytes and destination through interrupted sends and deliberate retries.
- Check private attachment access and execution scope again before delivery, including native child replies.

## Triune 0.1.10

- Switch an idle conversation between native Codex and Claude with its draft, workspace and transcript intact.
- Re-enable the picker and composer after the switch settles, including when the browser reconnects during startup.
- Retry a transient connection failure while reading committed history for Codex without resending the message.
- Mark missing Codex requests as unavailable and reject decisions from a previous runner's approval card.
- Keep the selected login and permission limits when starting a fresh context with `/clear`.
- Manage each machine’s harnesses separately and share usage for verified linked accounts.
- Set personal defaults for new chats in General and override them for agents and scheduled tasks.
- Keep personal account and execution choices private when launching shared agents.
- Require a fresh review when an automation’s effective access changes before confirmation.
- Distinguish queued messages from unread inputs and check runner readiness before recovery.
- Hold queued follow-ups for review if another client changes the machine, harness or account.
- Restore a stopped opening message to the shelf when the matching interrupted Codex turn confirms it was unread.
- Keep file replacements bound to the current draft and wait for saved attachments before automatically reloading the web app.
- Preserve a former editor’s unsent drafts privately while other participants continue the chat.
- Track resumed background agents and compaction progress through reconnects.
- Show the task beside long agent names and close the shelf popup when navigating to Orchestration.
- Restore the mobile selection toolbar above the active composer and its shelves.
- Offer stacked panes on phones with enough space and keep Compact controls at their visible size.
- Load PDF pages on demand, preserve the current page through zoom and support native-pixel image inspection.
- Notify ordinary installations of newer stable releases independently of server update privileges.
- Route CLI requests to the same replica as the web client and direct setup help to `triune setup`.

## Session continuity — 2026-12-22

- Check history pages and project compatible snapshots before reducing the working copy.
- Preserve active requests, branch cutoffs and tool identities across restarts.
- Separate runner readiness from delivery and reconcile uncertain acknowledgements before retry.
- Prepare and verify a destination host before completing a move.
- Recheck follow-up delivery when the final answer and runner status arrive out of order.
- Share navigation, recovery and branch cases between the server and client tests.

## Verified native resume — 2026-12-21

- Apply one resume decision across native, CLI and SDK harnesses.
- Verify native checkpoints, provider records and history cursors before reuse.
- Keep fresh terminal imports at user privilege and remove their framing from mirrored messages.
- Bound history reconstructed for native, CLI and SDK adapters while preserving the original transcript.
- Exercise stale checkpoints, edited messages, native turns and oversized tool history.

## Triune product changes — 2026-11-12

- Rebrand application, onboarding, CLI and current documentation as Triune.
- Preserve the approved three tilted strokes mark, accent palette and shared UI components.
- Introduced `triune` alongside earlier identifiers in the initial branding release.
- Install the backend and both SDKs from the Triune repository at the same ref.
- Keep the upstream Apache license and notices, and apply PolyForm Noncommercial 1.0.0 to new own material with required Triune attribution.
- Route live workspace-file references to the File Editor with configurable pane reuse, captured-original downloads and compact comment controls.
- Retain Explorer and transcript geometry through layout changes, reduce scrollbar rescans, and restore sidebar hierarchy and Git indicator consistency.
- Reuse shared density, notifications, workspace pickers and view-opening controls, and recover subchat quote creation without duplicating a failed child.
- Isolate retained-view updates, scope conversation subscriptions, batch native text, and pause hidden resource observation while retaining user state.
- Defer specialized viewers, retain reference originals as binary artifacts, and negotiate substantial JSON compression without changing streaming transports.
- Present attributed peer cards and compact lifecycle rows, with a flat Orchestration view and shared message actions.
- Preserve peer identity through native Codex echoes and resolve peer file references through their authorized source scope.

## Reliability and agent workspace — 2026-11-13

- Retain drafts while bounding live streams; preserve durable startup inputs and native consumption identity.
- Preserve dispatch-specific agent metadata and expose parent-owned child controls only when the runtime supports them.
- Reuse the original composer shelf, separate Orchestration agent/shell history, and open resources in tabs without inspectors.
- Keep tab overflow, close and pin controls usable at narrow widths.
- Open quote subchats before runner readiness, keep internal snapshots outside drafts, and fold inherited history on request.
- Replace per-frame text-background painting with opacity-based working highlights while preserving reduced motion.
- Retire older recoverable layout views, preserve protected editors and saved layouts, and schedule browser stream ownership with bounded snapshot catch-up.
- Render one stable task card and a distinct attributed Markdown reply, enriching late reports and preserving dispatch-specific source references.
- Simplify Orchestration rows, keep routine diagnostics internal, prefill captured Host/workspace and align natural-width semantic status badges.
- Bridge native asynchronous questions and long-running command lifecycle into the composer shelf, enable supported plan tools and capture named native delegations.
- Verify actual Codex and Claude capabilities through isolated CLI-to-browser journeys and preserve explicit-close guards while switching retained layouts.
- Replace idle-only activation with a durable session restart inventory and owner-authorized recovery of interrupted work after release health checks.
- Preserve trusted human, framework and external-input origin across native echoes, reloads and recovery; distinguish sent and received peer copies.
- Unify two-line resource rows, targeted supported Stop controls, retained native shell output and captured-source navigation across shelves and Orchestration.
- Accept partial and empty native question submissions independently of whole-request decline, using shared accent choices and retained popup drafts.
- Consolidate density-aware composer shelves with reversible 200ms motion and reduced-motion support.
- Restore first-tap touch tabs, coordinate held menus and dragging, and align nested sidebar guides and mobile safe-area clearance.
- Simplify appearance controls with pane schematics, fit media cards and footers to available space, and preserve complete horizontally scrollable equations.

## Search and activity corrections — 2026-11-14

- Unify message/chat search results, date ordering and All/Final/User filtering; reveal exact matches through collapsed and virtualized content.
- Preserve authoritative final reports and framework wake attribution through native/SDK delivery, with scoped runtime notices.
- Correlate Claude System input receipts by native session and prompt identity, preserving human quotations and hiding redundant inbox control text.
- Reuse compact activity/message composition, static disclosure and matching controls without hidden message-footer space.
- Fix selected queued-send lifecycle ownership, wrapping/width, preview footer alignment and shared plan/scrollbar treatment.
- Retain offline shell output with safe errors and consistent outcome/Stop semantics.

## Iteration5 source changes — 2026-11-16

These entries describe source changes, without asserting release activation.

- Order saved transcript items by committed position and exact identity; preserve pending previews, drafts and uploads through revision/epoch cursor recovery and authoritative reset.
- Share one updates WebSocket per tab for authorized transcript memberships, list watches and presence; retain bounded legacy and host-routing SSE fallback.
- Bind native Claude peer receipts to exact one-use delivery capabilities, preserving receipt position and restart identity without replaying historical unbound inputs.
- Share agent name, short task and latest proven Instruction/Reply across cards, peers, Orchestration and shelves; retain one canonical child card, source aliases and tool-group disclosure.
- Paint continuous moving shelf layers, auto-hide settled activity and expose manual reopening; new questions and approvals restore attention without discarding stored state.
- Reuse shared controls for header geometry, popup alignment, answer focus, safe mention selection and local caret visibility; preserve mobile tap-to-type and desktop navigation intent.
- Center gallery selection, retain overlay and loading state, and cap inline HTML/Mermaid previews at 60% of their owning view with internal scrolling and expansion.
- Extend artifact-kit native checkbox, mixed-state, range and progress controls, including restoration; preserve shared Mermaid styling through SVG export.
- Align sidebar selection, status, pin/copy-link menus and shortcut labels; preserve search reveal ownership, bounded shell output and notification placement.
- Normalize exported OpenAPI operation IDs per HTTP verb for shared multi-method handlers; add drift coverage and create browser-evidence directories before writes.

## Iteration6 source changes — 2026-11-16

These ten changes activated as `0.20.0-9dc3656856a6` on 2026-11-16 at 23:10:34 UTC.
The [fork guide](docs/custom-fork.md#iteration6-source-status) records matching activation evidence and physical-device limits.

- Match native top clearance, browser theme-color and standalone status paint to the resolved application bar, retaining one shell owner for safe-area insets.
- Apply Comfortable/Compact spacing to queue and attention shelves and mobile composer gutters, preserving coarse controls and moving shelf surfaces.
- Default Appearance → On startup to Continue last session using the saved layout owner; explicit links and New chat take precedence, with safe fallback for unavailable owners.
- Render active plan tasks with the shared unchecked box and active border; preserve read-only completion and accessible status text.
- Match header/shelf popup clearance to the visible control inset at the actual row edge and opening side, retaining collision handling.
- Add bounded two-contact pinch/pan; fresh gestures starting at Fit alone navigate or dismiss image galleries.
- Roll up only currently revealable descendant facts on collapsed sidebar parents, preserving own-only expanded rows, both original status priorities and unknown coverage.
- Restore the top-bar Open button's mobile appearance with separate transparent hit expansion and existing desktop spacing.
- Insert positioned activity canonically, enrich loaded cards in place and recover tracked old-card mutations by authorized point reads; retain full reset for expired/untracked changes.
- Adapt shared resource text, status labels and message-card controls to narrow containers while retaining accessible state and navigation.

## Integration7 candidate changes — 2026-11-16

These eleven items activated as `0.20.0-5638ac603960` on 2026-11-16 at 23:46 UTC.
The [delivery record](docs/custom-fork.md#integration7-delivery) covers scope, evidence and known limits.

- Scope child-sort list reconciliation to affected queries, retain conservative membership refresh, and avoid execution-state decoding in lightweight list reads (`LIST-REFETCH-7`, `LIST-COST-7`).
- Separate focused send ownership from visible observation, batch layout title writes and skip unchanged focus saves (`FOCUS-LEASE-7`, `LAYOUT-WRITES-7`).
- Retain tab overflow/alignment observers through selection and ordinary renders without changing reveal, centering or cleanup (`TAB-OBSERVERS-7`).
- Defer the Mermaid engine to first rendering while preserving appearance, fonts, queue behavior, source and export (`MERMAID-LAZY-7`).
- Gate scoped persistence on hydration, merge independent entry changes atomically and retain owner-specific hydration buffers (`DRAFT-HYDRATION-7`, `DRAFT-MERGE-7`, `DRAFT-SCOPE-7`).
- Reject superseded queued-input lifecycle state and retire empty observers safely through enqueue, compaction and shutdown races (`QUEUE-LIFECYCLE-7`, `QUEUE-OBSERVERS-7`).

Approval receipt protocol work, ownerless-model retirement and isolated future branch-query/index work are outside this candidate; no approval delivery is claimed.

## Branch and shell candidate — 2026-11-16

- Add an inverse workspace/key/value label index for canonical branch ancestry and maintain it in existing split databases.
- Read bounded delegation and branch operands independently, deduplicating canonical edges while preserving explicit incomplete coverage.
- Preserve session authorization, named read scopes and full-edge semantics; clipped traversal uses deterministic index order.
- Validate captured shell snapshots off the event loop under the existing merge lock, preserving FIFO ordering, workspace context and exact redacted bytes.
- Drain cancelled pure validation before releasing that lock, discard its unused result and preserve cancellation and error reporting.


## Workspace and transcript refinements — 2026-11-17

- Group unread follow-ups below the working indicator; preserve exact receipts, replay metadata and ordinary consumed-message placement.
- Restore concise permission captions, put active goals in the attention shelf, refresh Usage on demand and protect nonempty drafts from history recall.
- Bound tool input/output readers without changing expanded height, normalize tool metadata, and preserve passive Markdown previews and stable activity headers.
- Retain captured child execution model/effort and native upload turn ownership; correlate structured question replies without text-based dismissal.
- Unify dedicated preview headers, batch adjacent visual messages, preserve authored file captions and apply density to media footers and controls.
- Refine sidebar/settings/tab controls and notification disclosure/shadows through existing shared components.
- Standardize initial-content skeletons and actual-request feedback while preserving loaded content, user state and static human waits.
- Remove trailing turn-framing reservations and isolate metadata readiness from visible stream ownership.
- Keep canonical synchronization alive through readiness heartbeats and make fallback snapshot jobs cancellable and deadline-bound.
- Centralize packaged tool and visualization guidance without treating catalog entries or future-turn permission choices as current execution authority.

[LICENSING.md](LICENSING.md) defines scope and the required notice.
Git diffs against the imported baseline identify exact modified paths and lines.

## Stream synchronization refactor — 2026-11-17

- Share structured event production across SSE and WebSocket adapters; remove browser WebSocket-to-SSE conversion.
- Bound membership queues and physical write time, separate expensive reads from emission, and preserve fresh publication authorization.
- Isolate ancillary snapshot work from replay/live delivery while retaining canonical synchronization boundaries and incomplete-recovery checks.
- Own browser synchronization by binding and attempt, retain visible unfocused multiplex subscriptions, and bound incomplete synchronization separately from socket liveness.
- Persist bounded content-free receipt, acceptance and visible-DOM diagnostics within the authenticated viewer scope.
- Project descendant activity fields without general row hydration, preserving matched authorized responses and query counts.

## Hover guidance refinements — 2026-11-17

- Suppress the duplicate turn-rail tooltip while preserving its rich preview, navigation and accessible label.
- Remove redundant quote-text and move-handle tooltips while preserving quote movement, removal and accessible controls.
