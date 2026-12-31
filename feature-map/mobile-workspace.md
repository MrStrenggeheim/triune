# Mobile workspace navigation
<!-- Modified for Triune. -->

Mobile browsers use the application Open menu and [docked views](unified-workspace.md).
The iOS companion can present native controls over that same dock.
The legacy component harness has a separate Workspace button.
Its drawers and full-screen file viewer share horizontally scrolling tabs and remember the last available page in the current session.

## Native iPhone and iPad workspace

The [iOS companion](../web/ios/README.md#native-workspace) keeps one web workspace mounted as you move between Chats and the selected view.
The web app owns permissions, layout, drafts, uploads, queues and streaming updates.
SwiftUI provides navigation and sheets, while UIKit handles text entry and the scrolling transcript.

| Surface | Native actions | When to use the web controls |
| --- | --- | --- |
| [Chats and chat toolbar](../web/ios/Triune/NativeNavigationContainer.swift) | Search, filter, start a chat, swipe to pin or archive, open a parent chat. | Use **All sidebar controls** for management or **Show web controls** for additional tools. |
| [Views](../web/ios/Triune/NativeViews.swift) | Tap the title to open, select, reorder, pin, move, split or close views. | The dock supplies valid layouts, local toolbars and unsaved-file prompts. |
| [Composer](../web/src/components/composer/useNativeComposer.ts) | Edit plain text, paste one image, pick a photo or file, send or interrupt when available. | Use **Full composer** for mentions, rich editing and app dictation. |
| [Model and reasoning](../web/src/components/composer/useNativeModelPicker.ts) | Choose a supported combination and tap **Apply** for the next message. | Use the web controls for account or agent configuration and unsupported catalogs. |
| [Transcript](../web/src/components/chat/useNativeTranscript.ts) | Load history, jump to latest, copy, branch or share a message link where available. | Open rich details in the web transcript and use **Back to native chat** to return. |
| [Review request](../web/src/components/blocks/NativeApprovalDetails.ts) | Inspect a supported binary request, then **Allow once**, **Decline** or dismiss without answering. | Use the original card for other choices, complex targets or uncertain delivery. |
| [Settings](../web/src/lib/iosSettings.ts) | Change list density and, when available, appearance mode. | **Open full settings** opens the web settings page. |

On iPhone, Back returns to Chats.
On a wide iPad, the Chats sidebar can stay beside the workspace.
The sidebar and dock splits are independent.
Focusing a file next to the chat keeps the visible draft and transcript in place.
When the dock temporarily collapses a split, use Views to select a pane until both fit again.
Terminals, code editors and interactive artifacts remain in the web workspace.

Long-press selectable transcript text for Copy and, where available, Reply, Ask subchat or Send to.
Search, pending requests and receipt controls can return the transcript to the web view independently of navigation.
The [device checks](../web/ios/README.md#workspace-device-checks) cover these transitions.

## Sub-features

Ordinary chat routes use the dock.
References to drawer pages and the Workspace button below describe the legacy harness.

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

Scroll up until **Jump to latest** appears, then select text in a main chat or subchat on a touch device.
Reply, Ask subchat and Send to should sit centered above the highest task, question or queued message shelf.
With no shelf, the toolbar clears the composer by the same gap as the bottom gutter.
Open Send to and focus Find chat to check placement as the keyboard opens.
Check that **Jump to latest** clears the toolbar in that pane and returns to its usual position when you clear the selection.
Select again and tap the arrow once to reach the latest message.
Check both densities and confirm the system still offers its selection actions.

Tap the current chat title to open [Views](../.holz/records/check-phone-views.json).
Switch views, pin and unpin a view, close it or change the layout.
In a split, tap the visible view for the destination pane and check **Open in** before choosing a new view.
Check that the application bar and tab strip retain their separate plus buttons and that ancestor links still navigate.

In the docked application bar, tap the plus labeled **Open view** for the shared view menu.
Choose **Finder** to browse the workspace, switch to **Changes**, or select **Search content**.
Tap a file to open a viewer tab.
Use **Orchestration** to see agents and shells, **Pull Requests** to review a pull request, and **Terminal** to create the first manual shell.
Use **Conversation actions** for chat management such as Rename.
Find **Search or run a command** there too, along with **Notifications** on narrow phones.
Open and dismiss navigation to check the selected view, then switch tabs and reload.
Use Appearance to switch between Comfortable and Compact density.

### Compatibility drawers

Use the [legacy shell harness](../web/src/test/LegacyAppShellHarness.tsx) for these interactions.

- Tap **Open workspace** after Notifications to restore the previous page.
  Open **Conversation actions** for Rename or Archive.
- Swipe the tab strip or use **Open workspace panel** to choose an available page.
  Close the drawer and reopen Workspace to check the selected tab.
- In **Finder**, choose **Changes** or **Search content**.
  Content search also opens from a folder’s search action.
- Select a file to open the full-screen viewer, then use its workspace tabs to reach another page.
- Select **Shells**, then **New shell**, including when the session has no user shells yet.

## Driving it with the repro environment

Preconditions: use a matching built SPA for browser fixtures and the isolated [verification environment](skills/verify-triune/SKILL.md) for server journeys.
Follow the [map's baseline and driving conventions](README.md#baseline-preconditions).

### Docked workspace

The [mobile workflow suite](../tests/e2e_ui/mobile/test_mobile_workflow.py) uses ordinary chat URLs, an isolated server and mock model, and a temporary host workspace for files and terminals.

- `tests/e2e_ui/mobile/test_mobile_workflow.py::test_mobile_chat_uses_docked_workspace` checks the single chat pane, tab strip, composer and separate Open and conversation controls.
- `tests/e2e_ui/mobile/test_mobile_workflow.py::test_mobile_workspace_keeps_chat_actions_separate` exercises 320px, 390px dark and 700px layouts.
  Check Rename, dismiss navigation over Finder, inspect Changes and Search content, reload Orchestration and return from Pull Requests to Finder.
- `tests/e2e_ui/mobile/test_mobile_workflow.py::test_mobile_finder_opens_seeded_file` checks the file name and body, opens Orchestration and returns to Finder.
- `tests/e2e_ui/mobile/test_mobile_workflow.py::test_mobile_orchestration_lists_child_agent` checks that the current chat’s seeded child appears in Orchestration.
- `tests/e2e_ui/mobile/test_mobile_workflow.py::test_mobile_first_terminal` starts with an empty inventory and creates a manual terminal on the isolated host.
- `tests/e2e_ui/mobile/test_mobile_workflow.py::test_mobile_chat_send_and_response` sends a message and checks the streamed mock reply.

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

The [AppShell component suite](../web/src/shell/AppShell.test.tsx) mounts the legacy harness directly.
Its mobile session menu tests cover the first shell entry, Agents drawer, Finder and restoration of Changes.
Ordinary chat and Canvas URLs mount the Workbench.
The remaining drawer checks are compatibility scenarios, not steps for the current chat route.

Use a ready session with filesystem access for Finder and Pull Requests, a shell-capable session for the empty-shell case, and suitable session capabilities for Side chats.
Activity requires a resolved root session.
Logs requires debug mode.
Seed a readable text file for the viewer journey.
An empty Changes page in a non-Git workspace does not establish that Finder is empty.

The audit-disabled cases in `web/src/shell/ChatHeader.test.tsx` and `web/src/shell/MobileWorkspace.test.tsx` document additional compatibility checks for header actions, focus and selection.
Keep those cases separate from executed coverage.

For full-screen viewer tab navigation, open the seeded file, confirm the same workspace tabs remain visible, and return to Finder for Changes or Search content.
Reopen the file, edit without saving, and select another workspace tab.
Confirm that cancelling the unsaved-edit prompt keeps the file and tab selected, then repeat and confirm leaving to reach the requested page.
The docked seeded-file journey does not exercise the drawer’s unsaved-edit confirmation.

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
- Legacy drawer memory applies to closing and reopening within the current session, not durable restoration across reloads or a history of selections across sessions.
- Page availability follows existing capabilities and permissions; Search can be disabled, Side chats depends on harness support and Logs appears only in debug mode.
- The agent's own terminal and user shells retain their existing distinction and lifecycle; the Shells tab does not create a host-owned terminal service.
- Shared navigation reuses existing panel contents and lifecycles; it does not redefine loading, errors, permissions or persistence for each tool.
- Switching away from an unsaved file must pass the existing dirty-file guard; tab navigation must not silently discard edits.
- Responsive browser coverage at 320px, 390px dark and 700px is not physical native-device verification; no physical iOS or Android device verification is recorded yet.
