# Mobile workspace navigation

Default mobile chat routes use the application Open menu and [docked views](unified-workspace.md).
The compatibility layout has a separate Workspace button.
Its drawers and full-screen file viewer share horizontally scrolling tabs and remember the last available page in the current session.

## Sub-features

- `panel-menu`: the compact + menu lists tool panels and creates a manual shell when the selected workspace supports terminals.
- `fixed-control-rows`: compatibility drawer headers stay 48px; the docked application bar follows 48px Comfortable/36px Compact density, with horizontal tabs and independently scrolling bodies.
- `native-safe-paint`: native top clearance, browser theme-color and standalone status paint follow the resolved application bar; the shell reserves safe insets once and composer gutters follow density.
- `application-open`: the top-bar Open button restores its 28px face with transparent hit expansion into free row space, independently of the tab-strip plus.

- `overlay-order`: opening the left sidebar preserves Workspace underneath it; revealing Workspace dismisses the left sidebar and restores its selected page.

- `compact-controls`: shared header icons retain their 24px surface and separate touch targets; the docked top-bar Open button uses its explicit 28px face and row-bounded target.
- `stable-toggles`: left and right outline-panel controls retain their viewport positions and fill the respective narrow segment while open.
- `header-split`: separate the workspace panel icon from the chat-actions kebab; workspace navigation remains reachable when no chat actions are available.
- `tabs`: scroll horizontally through Finder, Shells, Activity, Pull Requests, Side chats and Logs when available.
- `touch-selection` places actions for selected text above the composer and any open shelves.
- `capabilities`: omit unavailable pages and omit the workspace button when no pages are available, while a session is pending or on the landing composer.
- `selection`: close and reopen the last selected page in the current session; fall back to the first available page if that page disappears or the session changes.
- `focus`: selecting a tab opens its page, updates selection and brings the active tab into view; keyboard navigation follows the available tabs.
- `input-mapping`: dock tabs activate on the first touch tap; touch hold keeps the explicit context menu and drag continuation, while fine-pointer hover actions require current mouse or pen intent and keyboard actions retain their focus ring.
- `files`: open a file from Finder’s tree or Changes mode and retain the workspace tabs in the full-screen viewer.
- `dirty-file`: switching workspace tabs from the file viewer uses the existing unsaved-edit confirmation before leaving the file.
- `empty-shells`: expose Shells and New shell for shell-capable sessions before any user shells exist.
- `lifecycle`: reuse existing loading, empty, error, permissions, search, terminal, agent, PR, side-chat and log behavior when changing pages.

## How to get to it (user POV)

Select an answer in a main chat or subchat on a touch device.
Reply, Ask subchat and Send to should sit centered above the highest task, question or queued message shelf.
With no shelf, the toolbar clears the composer by the same gap as the bottom gutter.
Open Send to and focus Find chat to check placement as the keyboard opens.
Check both densities and confirm the system still offers its selection actions.

In the docked application bar, tap the plus labeled **Open view** for the shared view menu.
Use Appearance to switch between Comfortable and Compact density.

### Compatibility drawers

- Tap **Open workspace** after Notifications to restore the previous page.
  Open **Conversation actions** for Rename or Archive.
- Swipe the tab strip or use **Open workspace panel** to choose an available page.
  Close the drawer and reopen Workspace to check the selected tab.
- In **Finder**, choose **Changes** or **Search content**.
  Content search also opens from a folder’s search action.
- Select a file to open the full-screen viewer, then use its workspace tabs to reach another page.
- Select **Shells**, then **New shell**, including when the session has no user shells yet.

## Driving it with the repro environment

Preconditions: use a matching built SPA for browser fixtures and the isolated [verification environment](skills/verify-omnigent/SKILL.md) for server journeys.
Follow the [map's baseline and driving conventions](README.md#baseline-preconditions).

### Docked workspace

The [touch selection scenario](../.holz/records/render-mobile-selection.json) checks the toolbar and destination picker with isolated chat fixtures.
Check native selection handles and keyboard behavior separately on physical devices.

- Open Finder and check that Changes belongs to that pane in `tests/browser_ui/chat/test_unified_workspace.py::test_saved_a_b_a_pin_composition_and_mobile_navigation`.
- Open the workspace picker on a phone, cancel and check the draft and tabs with `tests/browser_ui/chat/test_workspace_selection_design.py::test_mobile_workspace_picker_keeps_tabs_draft_and_safe_bottom`.
- Dock tab first-tap activation, held menus, drag continuation, pointer-intent actions and guarded close behavior: `web/src/workbench/DockWorkspace.test.tsx`.
- Check compact shelves, the Open button’s visible face and hit area, and synthetic native insets with `tests/browser_ui/chat/test_iteration6.py::test_queue_plan_popup_and_synthetic_safe_top_follow_density`.
- With a matching build, switch to Compact while a draft, queue and attention shelf are visible.
  Spacing shrinks, shelf controls remain reachable and the draft persists.
- Open the top-bar menu from its transparent edge; expect the same menu, a 28px face and no activation of adjacent Search or Notifications.
- Check native top paint against the application bar and bottom paint against content; main/side-chat gutters are 8px Comfortable or 4px Compact with one shell inset.
- Browser theme metadata follows resolved appbar paint across mode/accent changes: `web/src/components/theme/ThemeProvider.test.tsx`; standalone shim paint still needs physical Home Screen acceptance.

### Drawer compatibility checks

The legacy shell has a component test harness.
The following mobile E2E cases navigate to ordinary chat URLs, which open the docked workspace in this build.
Their drawer assertions need a matching legacy surface and cannot establish current docked behavior.

Use a ready session with filesystem access for Finder and Pull Requests, a shell-capable session for the empty-shell case, and suitable session capabilities for Side chats.
Activity requires a resolved root session.
Logs requires debug mode.
Seed a readable text file for the viewer journey.
An empty Changes page in a non-Git workspace does not establish that Finder is empty.

- `tests/e2e_ui/mobile/test_mobile_workflow.py::test_mobile_workspace_keeps_chat_actions_separate` specifies the header and drawer checks at 320px, 390px dark and 700px.
  Check that Rename appears in the chat menu and workspace panels stay in the separate plus menu.
  In Finder, open Changes and Search content, then switch to Activity.
  Reopen Workspace on Activity, visit Pull Requests and return to Finder.
- `tests/e2e_ui/mobile/test_mobile_workflow.py::test_mobile_files_drawer_opens_seeded_file` checks the seeded file’s name and content, then switches to Activity and back to Finder.
- Shells drawer before shell creation: `tests/e2e_ui/mobile/test_mobile_workflow.py::test_mobile_shells_drawer_exposes_new_shell_before_shells_exist` checks that Shells and New shell are reachable with zero user shells.
- Header availability and chat-action separation: `web/src/shell/ChatHeader.test.tsx` covers owner and nonowner menus, workspace access without chat actions, unavailable controls and pending sessions.
- Shared tab selection, focus, capability changes, session changes and deferred navigation confirmation: `web/src/shell/MobileWorkspace.test.tsx`.
- Existing drawer routing, page availability and shell entry behavior: `web/src/shell/AppShell.test.tsx`.

For full-screen viewer tab navigation, open the seeded file, confirm the same workspace tabs remain visible, and return to Finder for Changes or Search content.
Reopen the file, edit without saving, and select another workspace tab.
Confirm that cancelling the unsaved-edit prompt keeps the file and tab selected, then repeat and confirm leaving to reach the requested page.
This checks the viewer's existing unsaved-file guard; the seeded-file E2E alone does not prove unsaved-edit protection.

For Side chats and Logs, enable their prerequisites, open each through the tab strip and confirm that its existing content appears and closing/reopening returns to it.
For Finder search actions, open search from the toolbar and a folder action, verify the search scope, then switch to another workspace tab.
At 320px, swipe to the final available tab and back, checking that tabs remain reachable without widening the page.
Keep these manual results separate from the automated journeys above and record unmet capability prerequisites.

## Gotchas

- The drawer journeys require the compatibility layout.
  Verify the default phone layout separately using [Unified workspace](./unified-workspace.md).
- Synthetic native insets and Chromium touch injection do not prove physical-device, keyboard, browser-chrome or installed-PWA behavior.
- Mobile Open deliberately uses a 32px-wide target and header height minus 4px; it does not claim a 44px-wide target.
- Drawer selection belongs to the current session.
  See [Independent workspaces](./workbench-workspaces.md) for independently targeted files and terminals.
- Desktop navigation remains unchanged; phone-width browser checks do not establish desktop behavior.
- The last-page memory applies to closing and reopening within the current session, not durable restoration across reloads or a history of selections across sessions.
- Page availability follows existing capabilities and permissions; Search can be disabled, Side chats depends on harness support and Logs appears only in debug mode.
- The agent's own terminal and user shells retain their existing distinction and lifecycle; the Shells tab does not create a host-owned terminal service.
- Shared navigation reuses existing panel contents and lifecycles; it does not redefine loading, errors, permissions or persistence for each tool.
- Switching away from an unsaved file must pass the existing dirty-file guard; tab navigation must not silently discard edits.
- Some older test names or docstrings still mention kebab workspace entries; follow the current separate Open workspace button and shared tabs.
- Responsive browser coverage at 320px, 390px dark and 700px is not physical native-device verification; no physical iOS or Android device verification is recorded yet.
