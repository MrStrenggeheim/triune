# Triune workspace design system
<!-- Modified for Triune. -->

[Holz project records](../../.holz/records/) are the canonical design system for Triune.
Use `holz context "<task or component>"` to find applicable records and `holz get <record-id>` to read the full text, scope and exceptions.
Follow the current workflow in [AGENTS.md](../../AGENTS.md).

This index preserves the original section links.
Historical records and revised guidance keep the baseline wording in `sourceText`.
The [migration manifest](holz-migration.json) maps every original line to its record and hash.
Run `python3 design-system/triune/verify_holz_migration.py` from the repository root to verify the migration snapshot.
The [Git baseline](https://github.com/MrStrenggeheim/triune/blob/d4ab14b24172cce5236dc3e74bbc03efb5a80559/design-system/triune/MASTER.md) resolves relative links in that original wording.

## Basis

- [Triune workspace design basis and upstream reference](../../.holz/records/triune-basis.json)

## Reuse and owner approval

The [interaction catalog](interactions.json) locates production callers, stories and focused tests.

- [Historical Git specification entry point](../../.holz/records/triune-legacy-entry-point.json)
- [Production React examples and generated artifact tokens](../../.holz/records/triune-production-examples.json)
- [Historical ui-ux skill reference](../../.holz/records/triune-legacy-skill.json)
- [Shared component reuse and owner review](../../.holz/records/triune-component-review.json)
- [Historical MASTER approval recording workflow](../../.holz/records/triune-legacy-approval-log.json)
- [Verify the accepted change scope](../../.holz/records/triune-approved-delivery.json)

### Current scope of owner review

- [Existing scoped approvals still apply](../../.holz/records/triune-scoped-approvals.json)
- [Pending owner review of the whole application](../../.holz/records/triune-whole-app-review.json)
- [ACTIVITY-ENTRY-27 · Queued agent and shell entries](../../.holz/records/triune-activity-entry-27.json)
- [BUTTON-UNIFY-28 · Composer resting, hover and press states](../../.holz/records/triune-button-unify-28-composer.json)
- [UX review 1 · Embedded workspace directory row](../../.holz/records/triune-workspace-picker-entry.json)
- [BUTTON-UNIFY-28 · Medium button at default Appearance](../../.holz/records/triune-button-unify-28-medium.json)
- [BUTTON-UNIFY-28 · Ordinary ghost menu triggers](../../.holz/records/triune-button-unify-28-ghost-menu.json)
- [EXPLORER-SEARCH-MODE · Search and replace controls](../../.holz/records/triune-explorer-search-mode.json)
- [Finder modes · Find files, Changes, Search content](../../.holz/records/triune-finder-modes.json)
- [Rejected replacement button popups and workspace selector](../../.holz/records/triune-button-artifact-exclusions.json)

### Review sequence and open tickets

- [Component review sequence and source inventory](../../.holz/records/triune-review-inventory.json)
- [Open tickets and implementation queue routing](../../.holz/records/triune-design-queue.json)
- [Historical ten-edit reuse tracking instruction](../../.holz/records/triune-ten-edit-review-trial.json)

## Tokens and components

- [Workspace surface tokens, selected tabs and focus](../../.holz/records/triune-surface-tokens.json)
- [Workspace header geometry and HeaderActionButton](../../.holz/records/triune-header-geometry.json)
- [Search modes, switches, tooltip, list density and scrolling](../../.holz/records/triune-control-tokens.json)

## Approved theme and interactive states

- [Approved theme and interactive states](../../.holz/records/triune-theme-states.json)
- [Toggle, disclosure and docked surface states](../../.holz/records/triune-toggle-and-surface-states.json)

## Composition

- [Workspace tab and header composition](../../.holz/records/triune-workspace-composition.json)
- [Sidebar navigation hierarchy, status and row actions](../../.holz/records/triune-navigation-tree.json)
- [Historical removal of ConversationActivityDock](../../.holz/records/triune-removed-activity-dock.json)
- [Approved composer activity shelf](../../.holz/records/triune-composer-activity-shelf.json)

## Reuse rule

- [Shared component reuse and Appearance density](../../.holz/records/triune-component-reuse.json)

## Executable design contract

- [Executable design contract and shape exceptions](../../.holz/records/triune-design-contract.json)
- [InputGroup inline actions, clear and inset radius](../../.holz/records/triune-input-group.json)
- [Shared hover, press, selection and focus roles](../../.holz/records/triune-state-role-separation.json)
- [CloseButton and popup geometry](../../.holz/records/triune-popup-geometry.json)
- [Isolated artifact kit contracts](../../.holz/records/triune-artifact-kit.json)

## Current answer focus and idle shelf

- [Question answer rows share one keyboard focus surface](../../.holz/records/triune-question-answer-focus.json)
- [Idle shelf, plan markers and manual activity visibility](../../.holz/records/triune-idle-shelf.json)

## Implementation guardrails

- [Implementation guardrails for shared controls](../../.holz/records/triune-implementation-guardrails.json)
- [Composer selector typography, spacing and row order](../../.holz/records/triune-composer-selectors.json)
- [Historical workspace trigger B approval](../../.holz/records/triune-workspace-trigger-b.json)
- [Tooltips, scroll behavior and surface separators](../../.holz/records/triune-tooltips-scroll-surfaces.json)
- [Chat layout ownership, restore, subchats and quotes](../../.holz/records/triune-chat-layout.json)
- [Deferred layout miniatures, Inbox consolidation and composer spacing](../../.holz/records/triune-deferred-layout-work.json)
- [Desktop and mobile delivery checks](../../.holz/records/triune-delivery-checks.json)

## Current cycle refinements

- [Dock pinning, resize, insertion and split preview](../../.holz/records/triune-dock-pinning-and-resize.json)
- [Overflow scrollbars, hidden tracks and tab fade](../../.holz/records/triune-overflow-scrollbars.json)
- [Sidebar counts, Add host and workspace file chips](../../.holz/records/triune-workspace-utilities.json)
- [FILE-ORIGIN · Chat upload markers and file opening](../../.holz/records/triune-file-origin.json)
- [FILE-LINK · Attachment Copy link placement](../../.holz/records/triune-file-link.json)
- [FILE-INSET · File icon inset beside Download](../../.holz/records/triune-file-inset.json)
- [File opening, rendered previews and button feedback](../../.holz/records/triune-file-open-and-button-feedback.json)
- [Centered Search and Open button placement](../../.holz/records/triune-search-and-open-placement.json)
- [File Editor header and comments controls](../../.holz/records/triune-file-editor-header.json)
- [DIFF-ROW · FileViewer split/unified action](../../.holz/records/triune-diff-row.json)
- [USAGE · Chat header provider meters and composer context ring](../../.holz/records/triune-usage.json)
- [State notices preserve layout and editor focus](../../.holz/records/triune-state-notices.json)
- [Notification and picker density, mobile Search, and tab add](../../.holz/records/triune-density-mobile-tabs.json)

## Retained resource behavior

- [Retained resource identity and file capture recovery](../../.holz/records/triune-retained-resources.json)

## Agent communication

- [Agent communication cards, attribution and chronological replies](../../.holz/records/triune-agent-communication-cards.json)
- [Orchestration resource rows and source navigation](../../.holz/records/triune-orchestration-rows.json)

## Mobile, shelves and message origin

- [Trusted message origin and System attribution](../../.holz/records/triune-message-origin.json)
- [Composer queue and attention shelf stack](../../.holz/records/triune-queue-attention-shelves.json)
- [Agent and shell popups, Stop and captured history](../../.holz/records/triune-resource-popups.json)
- [Question popup actions and batch navigation](../../.holz/records/triune-question-popups.json)
- [Mobile touch hold, tab dragging and safe area](../../.holz/records/triune-mobile-touch-gestures.json)
- [Chat attachments, lightbox gestures and footers](../../.holz/records/triune-attachment-media.json)

## Search results and navigation

- [Authorized message and chat search results](../../.holz/records/triune-search-results.json)
- [Search reveal and exact match alignment](../../.holz/records/triune-search-reveal.json)
- [Composer runtime notices and framework wake origin](../../.holz/records/triune-runtime-notices.json)
