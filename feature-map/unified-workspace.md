# Unified workspace
<!-- Modified for Triune. -->

Conversation and tool views share resizable, dockable panes while keeping their own resources, drafts and process lifecycles.

## Sub-features

- `panes`: split, resize, move and reorder views without remounting their editors or terminal attachments.
- `layouts`: each chat automatically owns its arrangement; explicit side-open/drop adds a chat to the current arrangement, with global view pins preserved.
- `startup`: Continue last session restores the saved layout owner on cold home launch; explicit links and New chat win, and unavailable owners retain their saved state.
- `resources`: each Finder and Preview owns its machine, folder and presentation state.
- `changes-mode`: each Finder pane has its own mode, and saved Changes panes reopen with **Changes** selected.
- `hierarchy`: durable branches preserve their captured fork boundary independently from delegated-agent parentage.
- `communication`: structured attribution distinguishes agent messages from human input and separates acceptance from consumption.
- `references`: whole chats, completed answers, selected messages and quotes enter drafts with stable source snapshots.
- `table-header-actions`: hover or tab into a Markdown table to reveal Copy, Download and View fullscreen at its visible right edge without changing heading layout. Touch exposes the same actions above the table.
- `activity`: Orchestration presents agents and shells; the original conditional composer shelf exposes questions, approvals and task progress, while the custom activity dock stays disabled.
- `navigation`: global commands, contextual find, explicit conversation sources and mobile view switching retain existing workflows.
- `appearance`: shared content surfaces, bottom tab strips, switches and list density follow the [Holz records](../.holz/records) and [technical interactions catalog](../design-system/triune/interactions.json).
- `migration`: existing conversation, file and shell references remain accessible without starting or stopping resources.
- `retained-performance`: the [integration7 delivery](../docs/custom-fork.md#integration7-delivery) keeps visible observation stable through focus changes, batches title saves and retains tab geometry observers; unchanged transcript lists also skip parent focus renders.
- `conditional-loading`: PR surfaces share a lazy implementation; docked Automations loads its scheduling code on first use while preserving resident view state.
- `local-load-recovery`: failed first imports show the shared local error with manual Refresh, preserving unrelated composer and dirty editor nodes without automatic navigation.
- `native-stream-content`: typed updates of placed native previews retain canonical placement and immutable lookup indexes; structural and final changes still normalize through the general path.
- `transcript-discovery`: certified native preview replacements reuse per-surface routing/card analysis; general edits invalidate it, retaining cold-output and lifecycle equivalence checks in `renderItems.test.ts`.

## How to get to it (user POV)

- Use + Open beside desktop application Search, or the subtle plus after the last tab, to add Finder, a manual terminal, Agent CLI, Orchestration or Automations.
- In Finder, choose **Changes** for comparisons and changed-file filters, then **Find files** to return to the folder tree.
- Tab through Pin (when available), the tab label and Close for each view, then Add view.
  Shift+Tab reverses the sequence, including in an overflowing strip.
  Enter on a label activates it, arrows select adjacent tabs, Alt+Left/Right reorder and Space starts a keyboard drag.
- Drag a tab to split; use its own close control, or hover/focus its type icon to pin it across chats.
- On a portrait phone, open Finder as a tab and choose **Layout presets → Split down** to place it below the chat.
  The tab menu also offers **Split down** when the pane has another tab.
  Drag the separator or press Up and Down while it has focus.
  Each compact row retains at least 280 CSS pixels.
  When less than 560 pixels of dock height remain, the focused view and tab strip temporarily fill the dock.
  Restore the original height to recover both panes, or choose **Single panel** to keep one tab strip.
  Check with `tests/browser_ui/chat/test_workspace_iteration.py::test_session_layout_presets` on desktop and phone.
- Click a chat to restore its layout; choose Open to side or drag a sidebar chat into a tab group or split edge to add it to the current layout.
- Follow a [link to an open view](../.holz/records/workbench-file-link-focus.json) to select its tab and focus its pane in place.
  The tab strip may scroll to reveal the target, but the tabs and panes keep their order.
- On desktop, hover or tab to an external link in chat, Markdown Preview, or another workbench view to see its [destination in that view](../.holz/records/workbench-link-destination.json).
- Layout presets beside Notifications arrange the current chat in one panel, two or three columns, two rows, or a four-panel grid.
- Presets distribute views in pane and tab order, placing surplus tabs in the final panel and showing Open view in empty panels.
- Drag a divider or use its arrow keys to resize adjacent panes while other divider positions stay fixed.
- Drag a tab within or between pane headers to preview its insertion. Drop beyond the plus button to append, or press Escape to restore the previous order.
- **Add view → New chat** adds a draft in the chosen pane of the current layout.
- Expand conversations with children to revisit subchats; use the trailing count/chevron to expand subchats; draft, unread and running markers remain on the right, beside hover actions.
- A visible subchat transcript advances its read timestamp in a foreground window, including a split with focus in the parent pane. Hidden tabs, blurred windows and explicit unread flags retain their state.
- Use New subchat in the composer Add menu or `/side` to open a durable child with an unsent draft.
- Archive one of two visible children and check that its sibling stays in place while the child appears in Settings → Archived sessions.
- Rename a newly opened child from its conversation menu. Its dock tab and breadcrumb update in place.
- Type `@` in a composer, or select text and choose Send to…, to inspect and insert captured context.
- Use the application search field or Ctrl/Cmd+K for commands; it opens below the trigger without a blurred backdrop.
- The sidebar Search entry is hidden; contextual Ctrl/Cmd+F still searches the last interacted region.
- Open Orchestration and choose Host/workspace for independent shells or Chat for its agents and shell use; location starts from the captured source.
- Use the grouped Host/Chat source picker in Orchestration or a Preview's Comments control to choose its owner explicitly.
- Use the combined workspace selector in the composer or resource-view toolbar; Host and Path are both directly reachable in its modal.
- Use Up before the Finder workspace path to make its parent folder the root.
- Open Settings from the fixed sidebar footer; reveal navigation first when it is closed.
- On phones, **Back to Settings** from a [top-level section](./preferences.md#settings-navigation) returns to the section list, including after a direct link.
- The phone bar keeps **Open navigation** first across the workspace, Settings and every section.
- The next button returns from a section to Settings, then from Settings to the previous workspace.
- In the sidebar footer, **Back** replaces **Settings**.
  With navigation closed on desktop, look in the application bar.
- Leave Settings with workspace **Back** or Escape to restore the prior route, focused Workbench view and draft.
- Menus, dialogs and controls that handle Escape get the key first.
- When leaving Settings after a direct link, expect the saved Workbench if it has open views or New session otherwise.
- Open Settings → Appearance for Color theme or list density. [Theme settings verification](./preferences.md#driving-it-with-the-repro-environment)
- In Appearance → On startup, choose Continue last session (default) or New chat; continuation restores the layout owner rather than whichever embedded chat last had focus.

### New Session draft layout

1. Start in a chat with a recognizable split and **Continue last session** enabled.
   Choose **New Session** from another project with different machine and agent defaults.
   Check the project and prefilled values, then type a message without sending.
2. Use **Open view** to open Finder and a manual Terminal in the [draft’s private layout](../.holz/records/new-session-draft-layout.json).
   Try each tool first in separate runs.
   Check the selected machine and project folder in both tools and the chosen agent in the composer.
   The previous chat must never appear, and the unsent message must survive.
3. On desktop, group the tools as tabs beside the composer and resize the split.
   On mobile, switch back to the draft tab.
   Send the first message.
   The created chat takes the draft’s place with the same tab order, splits and pane sizes.
4. Choose **New Session** again and expect a fresh full-screen draft.
   Reopen both chats from the sidebar and check that each kept its own arrangement.
5. Repeat with a slow first send and switch away before creation finishes.
   The late result must leave the current view and any new unsent text intact.

## Driving it with the repro environment

Preconditions: follow the [verification skill](skills/verify-triune/SKILL.md), build the checkout and use an isolated environment or the sealed browser-contract lane.

The [fork guide](../docs/custom-fork.md#iteration6-source-status) records verified iteration6 activation and retained browser evidence.
Integration7 checks below describe a source candidate awaiting combined release verification and activation.

- New Session with Canvas, desktop splits, mobile tabs, first send and reset — `tests/browser_ui/chat/test_new_session_layout.py::test_new_session_layout`.
- Startup ownership, explicit destinations, saved drafts and missing-owner fallback: `tests/browser_ui/chat/test_iteration6.py::test_startup_restores_owner_and_respects_explicit_destinations` and `tests/browser_ui/chat/test_iteration6.py::test_startup_missing_owner_falls_back_without_erasing_layout`.
- Current-filter collapsed status membership, expanded own-only state and revoked projection: `tests/browser_ui/chat/test_iteration6.py::test_sidebar_rollup_uses_revealable_children_only_while_collapsed`.
- Compact shelves, active plan boxes, row-edge popup gaps, mobile Open and synthetic top paint: `tests/browser_ui/chat/test_iteration6.py::test_queue_plan_popup_and_synthetic_safe_top_follow_density`.
- Density-aware headers and insets: `tests/browser_ui/chat/test_composer_geometry_contract.py::test_workbench_insets_and_density`.
- Mobile tabs, workspace picker, retained draft and native bottom inset: `tests/browser_ui/chat/test_workspace_selection_design.py::test_mobile_workspace_picker_keeps_tabs_draft_and_safe_bottom`.
- Docked file headers sit directly under the tabs and share the workbench’s native safe-area clearance: `tests/browser_ui/chat/test_unified_workspace.py::test_docked_markdown_header_follows_tabs_with_ios_safe_area`.
- Approved palette, root confirmation, Settings and Orchestration sources: `tests/browser_ui/chat/test_workspace_selection_design.py`.
- Combined picker and controlled chat switching: `web/src/shell/WorkspaceSelectionDialog.test.tsx` and `web/src/components/composer/WorkspaceSwitchControl.test.tsx`.
- Host/Chat Orchestration and temporary Settings navigation: `web/src/workbench/ActivityView.test.tsx` and `web/src/hooks/useSettingsNavigationVisibility.test.tsx`.
- Integrated desktop/mobile shell, drafts, layout controls and commands: `tests/browser_ui/chat/test_unified_workspace.py`.
- Pane movement, retained editor nodes, resizing, scope changes and A/B/A pins: `web/src/workbench/DockWorkspace.test.tsx` and `web/src/workbench/dockLayout.test.ts`.
- Fifty saved layouts, bounded mounts and protected editor Undo: `tests/browser_ui/chat/test_triune_next_iteration.py::test_fifty_layouts_retire_while_preserving_draft_and_editor_undo` and `web/src/workbench/DockWorkspace.retirement.test.tsx`.
- Retained dirty editors switch layouts without discard prompts, while explicit file close keeps its guard: `tests/browser_ui/chat/test_unified_workspace.py::test_retained_dirty_navigation_preserves_editor_and_close_guard`.
- Independent file targets and captured writes: `web/src/workbench/ResourceView.test.tsx`.
- Durable composer branching and keyboard resource reuse: `web/src/workbench/durableSubchat.test.ts` and `web/src/workbench/resourceShortcuts.test.ts`.
- Scoped chat actions, initial sends and draft migration: `web/src/workbench/ScopedChatStore.test.tsx`, `web/src/workbench/useScopedInitialPrompt.test.tsx` and `web/src/workbench/conversationDraft.test.ts`.
- Reattachment, explicit stop and retained terminal output: `web/src/workbench/TerminalResourceView.test.tsx` and `web/src/workbench/TerminalInventoryView.test.tsx`.
- Peer presentation and activity: `web/src/components/blocks/PeerMessage.test.tsx` and `web/src/hooks/usePeerMessages.test.tsx`.
- References, quote destinations and authorized snapshots: `web/src/components/composer/ContextReferences.test.tsx` and `tests/stores/test_context_references.py`.
- Markdown table actions retain the transcript's typography and automatic column sizing. Action visibility, horizontal overflow and exports: `tests/browser_ui/chat/test_table_header_actions.py`.
- Hierarchy and native recovery: `tests/stores/test_conversation_store.py`, `tests/server/integration/test_sessions_fork.py` and `tests/runner/test_suppress_recovery_turn.py`.
- Delivery authorization and deduplication: `tests/server/integration/test_session_orchestration.py`.
- Appearance and migration: `web/src/lib/listDensityPreferences.test.tsx`, `web/src/lib/themePalette.test.ts` and `web/src/workbench/legacyLayout.test.ts`.
- Manually open two chats, a Finder and a Markdown Preview; type distinct drafts, move the tabs, reload and verify every resource and draft remains attached to its original owner.

### Integration7 candidate checks

- Observation ownership and hide/reveal: `web/src/store/conversationRegistry.test.ts` and `web/src/workbench/ScopedChatStore.test.tsx`.
- Title batching, unchanged focus and retained guards: `web/src/workbench/dockLayout.test.ts`, `web/src/workbench/dockPersistence.test.ts` and `web/src/workbench/DockWorkspace.test.tsx`.
- Overflow reporting, nearest-tab reveal and gallery centering: `web/src/shell/WorkspaceTabsScroller.test.tsx` and `web/src/components/ImageLightbox.test.tsx`.
- In a desktop split, alternate focus ten times: sends follow the focused pane while both visible panes keep observation attached.
- Hide the final visible owner, then reveal it: observation detaches and resumes while the retained reader and draft survive.
- Refresh several chat titles, including saved and pinned occurrences: labels converge in one dock save; repeated selection of the focused tab adds no write.
- Add/remove/rename tabs, resize panes and select gallery endpoints on desktop/phone: overflow, reveal, centering and manual scroll retain their existing behavior.

These source/component checks do not establish production latency, frame rate, browser heap savings or physical-device behavior.
Ownerless transcript-model retirement remains undecided; no new model eviction policy is included.

## Gotchas

- Sidebar selection identifies the owner of the displayed saved layout, independently of which embedded ordinary or native child receives focus.
Selecting another sidebar chat switches its layout and highlight together; a layout with no chat owner does not borrow the focused chat's highlight.
- Row actions appear for eligible mouse hover, visible keyboard focus or their explicit open menu.
Pointer-retained DOM focus alone does not keep actions revealed, and activating a section header preserves its real focus.
- Touch and hybrid contacts retain explicit action menus and first-tap primary actions.
Finder selection mode remains explicit; hover and focus do not create selected IDs or enter multiselect.
- Focus and layout-owner checks: `web/src/shell/Sidebar.rowActions.test.tsx`, `Sidebar.projectHeaderChevron.test.tsx`, `Sidebar.branches.test.tsx`, `ExplorerActions.test.tsx` and `web/src/workbench/WorkbenchContext.test.tsx`.
- Open a parent and child beside it, focus the child, then select a different sidebar chat and reload.
Expect one matching layout-owner highlight, preserved child routing and restored saved layout.
- Tab through a row's controls, click a section header, and open/dismiss Finder actions with Escape.
Expect visible focused controls and logical menu focus return without losing selected files.

- Touch tabs switch on one tap; stationary 500ms holds open the shared menu, while movement after 300ms beyond 10px begins dock dragging.
- Early touch movement remains scrolling; second contacts, cancellation and held-menu release do not activate hidden controls.
- Mobile sidebar clearance and nested guide geometry: `tests/browser_ui/chat/test_touch_refinement_iteration.py`, `web/src/lib/touchContextGesture.test.tsx` and `web/src/workbench/DockWorkspace.test.tsx`.
- Appearance density and file-opening schematics: `web/src/pages/SettingsPage.test.tsx` and `tests/browser_ui/chat/test_current_refinement_iteration.py`.

- Closing a view preserves its conversation, shell or schedule; explicit Stop/Delete retains its existing permission and confirmation checks.
- Compact is the default density. Saved Comfortable and Compact preferences persist.
- Workspace headers are 48px Comfortable or 36px Compact. Sidebar padding follows the same density setting.
- Settings and Back share the footer navigation row. Personal Account appears under Admin for signed-in users.
- The Sessions header menu offers Select sessions. Child disclosures stay visible on desktop and mobile.
- Desktop row focus or hover reveals actions in place of status icons. Mobile shows status icons beside More.
- Desktop tab/container headers and view headers remain separate even with one tab; mobile reuses scrolling tabs across all panes.
- Type icons live in desktop tabs, and close controls have accessible names without tooltips.
- Narrow composer workspace labels collapse while the full location stays accessible; the shell reserves each mobile safe-area inset once.
- Native top clearance matches application-bar paint; bottom clearance stays content-colored, plus an 8px Comfortable or 4px Compact composer gutter.
- Browser theme-color and the standalone status shim follow the resolved application-bar surface; emulated insets do not prove actual browser chrome rendering.
- Neutral hairlines separate equal-colored viewports; distinct surface colors provide their own boundary.
- App bar is medium-light accent, sidebar pale accent, tabs/view headers/content neutral; active tabs have a primary bottom strip and primary controls use white foregrounds.
- Tab/disclosure hover feedback changes instantly, and selected entries retain their selected appearance.
- Shell inventory is integrated into Orchestration; legacy saved inventory views restore there without stopping their processes.
- Chat workspace changes retain execution confirmation/recovery; browsing-view root changes only retarget that view.
- Conversation hover cards and per-row loading/empty-child labels are removed; hierarchy metadata preloads without transcript downloads.
- Global pins retain their exact pane size and position across chats; resizing updates the global reservation, while other layouts fill the remaining regions.
- Shared split limits allow 20–80% resizing, including nested panes; existing 25–75% saved layouts remain valid.
- Shared-chat file access can retain its session-authorized route; a chat grant does not grant general host access.
- Unknown delivery or process state is not successful consumption or a confirmed exit.
- Legacy branches with missing provenance stay unknown; unsupported native recovery fails visibly without deleting readable history.
- Browser contracts and scripted providers do not prove live-provider behavior or physical mobile-wrapper support.
- [Canvas](../.holz/records/canvas-workbench-tab.json) opens from **Add view to pane** or **Open view** in a reusable workbench tab with the standard sidebar and split controls.

### Approved iteration acceptance

- Select chat text: Reply has one icon; Ask subchat… creates a durable child with an unsent quote; Send to… preserves the chosen chat's draft.
- In an existing or new composer, microphone follows Add; control labels share typography and foreground, with effort secondary.
- The workspace control reads computer icon and Host · /path; narrow composers still collapse its text.
- Workspace links and attachments open in the same file viewer with one Download action.
- Chips and cards show a paperclip for chat uploads. Hover or focus to check the source chat, original workspace location or saved workspace copy.
- Right-click, long-press or press Shift+F10 on an attachment chip or card and choose Copy link.
  Both URLs should match the file viewer link and reopen the same attachment in a fresh tab.
- On touch screens, the visible file icon and download control have equal insets while Download keeps its 44 px target.
- Live workspace files support editing with permission. Chat attachments use the source chat's read-only copy and support comments on applicable formats.
- Change Appearance density on desktop and mobile; headers and sidebar spacing update consistently, and scrollbar treatment remains slim.
- Views use the content surface and primary active-tab bottom strip; colored surface boundaries have no redundant border.
- The mobile bottom gesture area blends into the content surface without a pane-bottom divider.
- Chat/Terminal uses the existing segmented switch in the chat header, immediately before the three-dot actions.

Verification: `tests/browser_ui/chat/test_workspace_iteration.py`, the existing workspace selection/design and unified workspace journeys, and the owning component suites.
Layout miniatures and Inbox consolidation remain deferred.

### Current cycle controls

- Host/path follows approved B: computer icon, secondary Host, middle dot, primary path and chevron.
- Add host is directly reachable in every workspace dialog; it reuses server-specific instructions without losing the path draft.
- Live-file chips use the File Editor and the Appearance file-opening preference; right-click or touch overflow exposes explicit destinations and file actions.
- Media thumbnails open the gallery. Filenames follow the configured file placement.
- A pinned tab has a filled type icon at rest and filled pin on hover/focus; pinning preserves geometry.
- Nested pinned reservations can leave empty, usable drop regions when another chat has fewer panes.
- Drag a view or sidebar conversation over a pane center or edge to see the same tinted, blurred surface and rounded dashed outline as a file over chat.
- Check the 12 px gutter and rounded corners in light and dark mode. Content outside the stroke stays sharp.
- Move between pane edges to check that the outline immediately follows the projected destination.
- Drag a file over Finder and then a folder to see both outlines while the file list stays readable.
- Grab a sidebar session off-center and move between the sidebar, a pane edge and a tab strip. The row, single-tab square chat schematic and tab face show the session name at the same relative grab point.
- Reverse across a boundary and press Escape. Each new face briefly fades in, reduced motion switches immediately, and Escape clears the face.
- Drag over the center of another session you own to see its dashed outline above the dragged row.
- Drop to nest the session, then use Undo to restore its prior placement or reload to confirm the new parent persists.
- Pick up a nested session and check that the header shows **Move to top level** while the header and source row keep their original bounds.
- Drop on that header, or the first session group’s header in grouped view, then reload to confirm the session appears at the top level.
- Drop in a pinned row’s outer quarters to insert before or after it, or onto a project header to file the session.
- Drag over the tab bar to open a gap matching the resulting tab width, including when reusing an existing tab. The add button follows the end of the row and returns on cancel.
- Right-click a tab for view controls; tab overflow has a right fade and no visible scrollbar.
- Sidebar hierarchy has shallow guide lines, readable disclosure hover and recursive descendant counts after complete metadata loads.
- Shared overflow surfaces use transcript-style overlay thumbs; fitting content, composers and tab bars have no visible scrollbar.
- Appearance density choices include shared preview cards; buttons do not shift vertically when pressed.
- Search control and popup center on the whole application, independently of adjacent actions.
- On desktop, + Open follows centered Search with an 8px gap; mobile keeps the 28px Open face beside the bell, with Settings in the sidebar footer.
- Mobile Open has a transparent 32px-wide target using header height minus 4px, without overlapping Search or Notifications; tab-strip plus sizing is separate.

Acceptance and evidence: `tests/browser_ui/chat/test_workspace_cycle.py`, `test_workspace_iteration.py` and `test_workspace_selection_design.py` in the same folder.
Use desktop/mobile and both color modes; verify drafts, original file bytes and per-chat arrangements survive reload.

### File editing and stable navigation

- Settings → Appearance → Layout → **Open new views** selects Same pane, Beside (default), Always split or Reuse pane for implicit file and tool opens. The dock **+** targets its own pane.
- A single click in Finder's file tree or filename results opens an italic temporary file tab.
- The next browse click replaces the temporary file in its pane.
- Double-click its tab label or use **Keep open** in the tab menu to keep it in the layout.
- Keyboard opens, links and comparison results open persistent views.
- Set **Open new views** to **Always split** and leave an inactive chat, file or attachment between two other tabs.
  Follow a parent breadcrumb, quoted message or file link from the same pane, then repeat from another pane.
  Expect the target tab to become active between the same neighbors, with no new pane.
  On mobile, compare the order in the shared scrolling strip.
- Editing keeps a temporary tab open, and **Keep open across chats** also adds it to the shared layout.
- Authorized reference metadata identifies files and folders without downloading contents; source workspace/generation and chat grants remain enforced.
- Workspace references, previews, opens and downloads use the live file without creating a snapshot.
  A chat reference can fall back to an existing authorized snapshot when the live file is unavailable.
  Explicit uploads keep their stored bytes. See [Chat attachments](chat-attachments.md).
- Autosave checks the latest buffer after acknowledging a write, including an undo made while that write was in flight.
- The File Editor header has one copyable Host/path, Comments, Diff and a three-dot menu; choose the comments chat inside the comments sidebar.
- Notifications follow Comfortable/Compact density, preserve Undo, offer Show read and name archived chats.
- Feed descriptions show at most two lines with inline More/Less controls; toast shadows retain their paint gutters while stacked notices scroll.
- Preview footer geometry follows Comfortable/Compact; file size joins Download independently of filename/path metadata.
- Additional compiled checks: `tests/browser_ui/chat/test_workspace_queue22.py`, `tests/browser_ui/chat/test_media_refinements.py` and `tests/browser_ui/chat/test_transcript_composition22.py`.
- Hidden Finder/transcript geometry is retained across chat changes; visible remeasurement restores real dimensions without zero-height cache writes.
- Sidebar hierarchy omits a chat from Sessions when its loaded ancestor already presents it under a project, while retaining explicit project/pin placement and unknown orphans.
- Modified Git entries use the inherited amber indicator; other status precedence is unchanged.

Chromium covers preview replacement, focus, keyboard opens, both keep actions and a retained unsaved edit in `tests/browser_ui/files/test_explorer_preview_tabs.py`.
The interaction follows VS Code's single-click focus retention and explicit open behavior. [List open gestures](https://github.com/microsoft/vscode/blob/1.105.1/src/vs/platform/list/browser/listService.ts#L705-L767) · [Explorer open request](https://github.com/microsoft/vscode/blob/1.105.1/src/vs/workbench/contrib/files/browser/views/explorerView.ts#L517-L536)
VS Code replaces the group's unpinned preview, promotes a tab on double-click or dirty changes, and renders the unpinned label in italics. [Editor group model](https://github.com/microsoft/vscode/blob/1.105.1/src/vs/workbench/common/editor/editorGroupModel.ts#L368-L415) · [Dirty editor promotion](https://github.com/microsoft/vscode/blob/1.105.1/src/vs/workbench/browser/parts/editor/editorGroupView.ts#L835-L841) · [Tab double-click](https://github.com/microsoft/vscode/blob/1.105.1/src/vs/workbench/browser/parts/editor/multiEditorTabsControl.ts#L1049-L1074) · [Tab label](https://github.com/microsoft/vscode/blob/1.105.1/src/vs/workbench/browser/parts/editor/multiEditorTabsControl.ts#L1634-L1640)

Verification: `tests/browser_ui/chat/test_triune_next_iteration.py`, `test_workspace_iteration.py`, `web/src/workbench/filePlacement.test.ts`, `web/src/components/ChatAttachment.test.tsx`, `web/src/components/chat/QuoteDestinationMenu.test.tsx`, `web/src/shell/useScrollRestore.geometry.test.ts` and the owning notification, sidebar, picker and transcript suites.
Backend boundaries: `tests/server/routes/test_chat_attachments.py` and `tests/stores/test_context_references.py`.
Hidden-measurement and scrollbar tests count avoided work; they do not establish frame-rate improvements or physical-device behavior.

### Short links

| Copy action | URL path | Opens |
| --- | --- | --- |
| Attachment **Copy link** | `/c/<chat>/a/<file-id>` | The stored attachment in its source chat |
| Preview **Copy link to file** | `/w/<workspace>/f/<relative-path>` | The selected file in that workspace |
| Message **Copy link** | `/c/<chat>/m/<message-id>` | The target message in its chat |

A source-line link adds `?line=<n>` and a PDF link can carry `#page=<n>` or `#nameddest=<name>`.
Workspace file comment links retain the owning chat and `?comment=<id>` because comments belong to a chat.
Legacy query links still open, and inline attachments, captured references without a stored file ID, and files outside the workspace root use those forms when copied.
Links retain the deployment prefix and require the same access to the source chat, attachment or workspace as opening it directly.

### Retained-view performance

- Switching chats and adding file tabs keep unrelated retained resources behind stable render and context boundaries.
- Old hidden layouts retire automatically while saved membership remains; recent views stay warm briefly and unsafe local models remain resident.
- Inactive file, comparison, expanded-directory and Activity queries pause; revealing a view restores observation using its existing keys and cached state.
- Hidden 3D/PDF viewers pause rendering without discarding camera, zoom or document position; agent and terminal lifecycles stay independent of tab visibility.
- A live-file tab reads the source directly and enables editing once the file loads and permissions allow it.
- Native text chunks share the existing frame scheduler, with final text and state transitions flushed in order.
- Editor and specialized preview code loads at its use boundary; HTML sandbox, comments and rendering behavior stay the same.
- Large JSON responses negotiate gzip; SSE, WebSockets, binary downloads and streaming bodies pass through.

Verification: `web/src/workbench/WorkbenchContext.test.tsx`, `web/src/workbench/CapturedFileActions.test.tsx`, `web/src/workbench/DockWorkspace.test.tsx`, `web/src/workbench/ScopedChatStore.test.tsx`, `web/src/hooks/useConversationEntryState.test.tsx`, the owning resource/query/viewer suites and `tests/browser_ui/chat/test_workspace_iteration.py`.
The [attachment route tests](../tests/server/routes/test_chat_attachments.py) cover live reads without stored bytes and authorized access to existing snapshots.
Transport and persistence: `tests/server/routes/test_chat_attachments.py`, `tests/server/routes/test_gzip_route.py`, `tests/server/routes/test_workbench_workspaces.py` and artifact-store tests.
Compare the same two/four/twelve-chat scenarios when measuring latency; browser/host timings are not interchangeable with a user's desktop.

### Minimal communication UI

- Incoming peer cards show the actual trusted agent name and source chat, up to three compact lines, and Show full/less.
- The shared user-message footer copies complete text and creates links for the owning conversation, independently of focus.
- Ordinary human quotations of peer transport headers retain their human presentation.
- One task card per child updates the shared agent/chat name, short task and latest real Instruction or Reply across chat, shelf and Orchestration.
- Agent activity joins ordinary counted tool groups and the final Worked fold; incoming peer cards occupy their original receipt position once.
- Orchestration uses Workflow, current-chat origin by default, separate Agents/Shells sections and a shared category filter, including settled work.
- Source selection chooses Chat or combined Host/workspace; the selected root constrains host inventory.
- Agent and shell rows open named tabs; historical output never attaches or launches a process.
- Native child input and steering require current runtime capabilities, independently of transcript readability.
- Visible chats share one tab-level transcript socket when supported; hidden chats retain state and resume from completed position/revision checkpoints.
- Both transports recover saved items exceeding 8 MiB through a scoped exact read. The stream tests in `test_session_updates_ws.py` and `chatStore.test.ts` check authorization, exact bytes and checkpoint order.
- Rejected multiplex subscriptions back off until validated synchronization completes; reconnect tests cover invalid replay and cancellation during the delay.
- Initial readiness heartbeats preserve the requested history replay; saved history and subsequent live progress appear without repeated subscriptions or page refreshes.
- A visible unfocused window keeps receiving multiplexed progress; hiding the owning view still releases its observation lease.
- Incomplete replay has its own deadline even when heartbeats arrive; a quiet synchronized conversation does not trigger recovery merely for lacking model output.
- Reload preserves bounded, account-scoped diagnostic metadata for received, accepted and displayed updates without storing message bodies or drafts.
- Returning focus cancels fallback history reads and resumes observation; hidden/disposed readers cancel their snapshots, and remaining fallback jobs have a fifteen-second deadline.
- Pending input replay matches accepted identities before legacy fallback, preserving repeated sends, attachment-only startup input and attributed peer messages through cold load and reconnect.
- Older servers and deployments using host routing retain the authorized per-session SSE path.
- Orchestration rows open resources in tabs, with no redundant Open button; graph remains available without internal history-coverage or Messages entries.
- Native Codex inputs retain their canonical identity through start/steer and echo; unresolved historical messages are not reclassified by text.
- Peer file references resolve their captured sender target and retain recipient/source ACL and host/runner ownership checks.
- Pane-plus hit targets follow shared density; refreshing file actions preserves a dirty document.

Verification: `tests/browser_ui/chat/test_current_refinement_iteration.py::test_provenance_peer_directions_and_reload`, `tests/browser_ui/chat/test_recovery_activity_contract.py`, `web/src/components/blocks/PeerMessage.test.tsx`, `web/src/components/chat/MessageFooter.test.tsx`, `web/src/components/blocks/SubagentActivityMessage.test.tsx`, `web/src/shell/ChatActivityPanel.test.tsx` and `web/src/workbench/DockWorkspace.test.tsx`.
The pane-add scenario in `tests/browser_ui/chat/test_triune_next_iteration.py::test_pane_add_empty_state_and_mobile_search` measures the add button in both densities.
Attribution and file boundaries: `tests/server/integration/test_session_orchestration.py`, `tests/server/routes/test_chat_attachments.py`, `tests/harnesses/codex_native/forwarder/test_user_messages.py` and `tests/inner/test_codex_native_executor.py`.

### Canonical transcript and navigation acceptance

- `ChatPage.historyLoad.test.tsx` checks the shared rendered-height budget, four-page cap and scroll threshold independently of transcript filler.
- `tests/browser_ui/chat/test_session_navigation_history.py` exercises cold open, message links, checkpoint restoration, bidirectional cursor reads and the jump to latest.

- `tests/browser_ui/chat/test_transcript_multiplex.py::test_readiness_heartbeat_waits_for_history_then_displays_live_progress` delays replay after readiness on desktop and phone, then checks live progress through window blur, changed-epoch reconnect and reload while retaining the draft.
- The same journey verifies bounded content-free diagnostic persistence and distinct receipt, acceptance and displayed milestones; it does not claim physical display timing.
- `tests/browser_ui/chat/test_transcript_multiplex.py` opens two chats on one socket, delivers a preview or committed answer before its user echo, and compares the settled transcript with reload.
- The same journey exercises position/revision recovery after missed old-item updates and removals while preserving an unsent draft.
- It also checks optimistic/native input identity across acknowledgement, canonical replay and missing consumed receipts; intentional identical sends remain distinct after reload.
- Ordinary terminal metadata remains part of canonical replay without requesting missing-subagent recovery or producing activity-unavailable notices.
- `tests/browser_ui/chat/test_iteration6.py::test_sidebar_rollup_uses_revealable_children_only_while_collapsed` checks sidebar hierarchy and badge roll-up for revealable children on desktop and phone.
- `web/src/workbench/useSessionComposerFocus.test.tsx` checks focus request acceptance and cancellation.
  To check initial session focus in the browser, open a session from the desktop sidebar and expect the composer to receive focus.
  On a phone, open a session and tap the composer to type.
- `tests/browser_ui/chat/test_search_navigation.py::test_search_virtual_reveal_original_source_and_cancel` covers virtualized source reveal, delayed geometry and manual-scroll cancellation; search-result theme variants remain in `test_search_results.py`.

These browser contracts use isolated transport fixtures; they do not establish physical mobile keyboard behavior or live provider ordering.

Integration7 focus/list/draft acceptance: `tests/browser_ui/chat/test_overnight_performance.py` keeps two visible streams bound through focus changes, checks scoped child-list refreshes and structural reconciliation, and reloads exact draft-file bytes across independent pages.
