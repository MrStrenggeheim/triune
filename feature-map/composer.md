# Composer
<!-- Modified for Triune. -->

Docked and rail chats use the full conversation composer with an explicit session target.
Pending rail forks retain their quoted first question until creation succeeds.

November 17 refinements keep the selected permission-mode caption stable through idle/running changes.
While running, its hover and dropdown add only “Only applies next turn”; the original mode guidance stays in the hover.
An active Goal appears after Plan in the attention shelf, including when it is the shelf's only resource.
Shell-only activity opens the shelf after 900 ms and cancels the opening if it ends sooner.
Requests for input and explicit opening remain immediate.
The shelf waits 900 ms after the last activity in that conversation before exiting.
Renewed activity cancels the timer, and resolved requests lose their controls immediately.
When the last control disappears, “No current activity” holds the row height through the exit.
Show the waiting label below a sent message until the agent reads it.
Follow-ups sent during a turn sit below the working indicator with one label beneath the group.
When several remain, include their count.
Each read receipt moves its own message back into the transcript.
The chat header can update reported provider usage while the Usage popup stays closed.
On desktop and phone, choose Reply after a short answer, then repeat with one trailing newline.
Both drafts should show the same small gap before the quote.
Two trailing newlines should leave one extra line.
Place the caret on an empty line between paragraphs and choose Reply.
The quote should occupy that line with the caret before the following paragraph.
Click or tab into the gap between adjacent quotes to type an answer.
Leave the field empty and move focus away to restore the compact gap.
Send to continues to append after the destination draft.
In the composer, drag a full-width quote or use its keyboard controls to move the entire quote to the text caret.
Undo restores its position only while the draft remains unchanged.
Composer quote text and move/remove controls show no hover tooltip; accessible action labels and keyboard placement remain available.
On desktop and phone, send two adjacent quotes and a reply.
Check that each quote aligns with the reply, has a glyph centered on the first line and leaves a clear gap before the next block.
Drag across the sent quote to select text without scrolling away.
Click or tap the quote to scroll to the cited passage and briefly highlight it when available.
Links inside the quote keep their own destinations.
Up Arrow recalls history only into an empty draft; nonempty and quoted drafts retain ordinary caret navigation.
Nonempty short transcripts align to their bottom with normal padding; reload, pending receipts and completion never reserve blank trailing turn-framing space.
Quote and bottom-spacing browser checks: `tests/browser_ui/chat/test_quote_movement.py` and `tests/browser_ui/chat/test_bottom_spacing23.py`.
Compiled transition checks: `tests/browser_ui/chat/test_transcript_queue22.py` covers desktop/phone pending receipts, reload and permission captions, plus fixed-height tool expansion.
Component checks: `ConversationHeaderStatus.test.tsx`, `ComposerAttentionShelf.test.tsx`, `ComposerControls.test.tsx`, `Transcript.virtualList.test.tsx` and `SideChatPane.test.tsx` cover the shared owners and native-find path.

The composer is where a user writes a message and chooses how the agent runs
it. It appears in two places that look alike but are separate surfaces: the
in-session composer at the bottom of a chat, and the new-session composer on
the landing page. Both show a model/effort pill with a hover tooltip, open a
configuration menu for harness, model, reasoning effort, and permission mode,
and accept attachments and slash commands. The in-session composer also queues
and steers messages while the agent is busy.

## Sub-features

- Holz records the approved [composer button states](../.holz/records/triune-button-unify-28-composer.json) and [activity entry behavior](../.holz/records/triune-activity-entry-27.json).
- Anchored composer menus and hints use the viewport’s 24px gutter. Check the complete open surface and the trigger through pointer release and keyboard dismissal.

- `question-batches`: Questions counts actual elicitation batches; each popup entry opens one batch and one question page, retaining drafts across switching and closing.
- `question-forward`: one counted primary action says Skip or Next before the final page, then Submit; only Submit sends the complete permitted partial/empty batch.
- `question-receipts`: pending questions transform into one durable answered batch, preserving original questions, category pills and exact non-secret answers; correlated native echoes stay represented once.
- `question-declined`: a declined batch shows a compact **Question declined** card with the question as context, never an answer or the raw application notice; without its receipt the card carries the label only, and user-authored text stays as written.
- `activity-card-header`: System, peer, task, reply and question message cards reserve header geometry while complete content expands below the text column.

- `attention-shelf`: original inset tray above input, with Questions, Approvals, Notices, Shells, Agents and Plan; no chevrons, measured compact labels, hidden when empty.
- The Agents control counts active children and children awaiting a decision separately. A failed child leaves the shelf when the parent confirms receipt of that attempt’s failure report.
  A resumed child returns to the shelf while its new run works, whatever its earlier runs reported.
- `child-controls`: current runtime capabilities enable native child replies or steering; unsupported children keep a disabled composer with a reason.
- `initial-input-recovery`: retain the first prompt, attachment bytes and create identity across failed startup/reload; clear drafts on acceptance.
- Stop and Interrupt retain each startup input at its transcript position.
  Inputs that were never sent show **Cancelled before sending**.
  An input the agent was given keeps waiting in the chat until the agent reads it or is proven unable to.
  **Stopped while sending** marks one that Stop caught before its machine recorded it.
- **Restore text to draft** copies the saved text into the composer for the user to send explicitly.
- Startup cancellation and late-receipt recovery: `tests/server/integration/test_managed_startup_inputs.py::test_stop_retains_waiting_and_submitted_inputs_through_restart` and `tests/browser_ui/chat/test_recovery_activity_contract.py::test_cancelled_startup_inputs_survive_reload_and_restore_to_draft`.
- `quote-subchat`: Ask Subchat and Send to new subchat create once, seed an unsent quote and open beside before runner readiness, without confirmation or internal JSON.
- `inherited-history`: quote-created forks hide their inherited prefix behind Show history; explicit forks retain normal defaults and child messages stay visible.
- `working-shimmer`: opacity crossfades retain the working animation without per-frame text-background painting; reduced motion remains static.

- Chat mentions insert a linked chip directly. Its canonical URL accompanies the prompt; opening history requires a separate authorized read. Explicit quote snapshots retain their frozen content.
- The [`@` picker](../.holz/records/external-composer-references.json) accepts multiword queries and stays open with a compact message when a search finds no matches.
  Correct the typo with Backspace or another edit to see matching rows again, even with chips already in the draft.
  Choosing a reference, pressing Escape, moving focus outside both composer and picker, deleting `@` or leaving the token closes the picker.
  Only a fresh `@` trigger reopens it.
- In main, side and new-session composers, lines with chat, file or folder chips retain the normal text inset, line height and alignment.
  A chip at the start of a line aligns with plain text on the next line, and adjacent chips have even gaps.
- [Inline link chips](../.holz/records/composer-inline-link-chips.json) show complete pasted HTTP or HTTPS URLs immediately as compact chat-style links with a trailing ×.
  A URL being typed stays editable until a boundary such as whitespace.
  Click or tap ×, or press Backspace immediately after a chip, to remove the whole URL.
  Sending preserves the literal URL, including its query and fragment.
  Chip labels use the URL already in the draft.
  Chips apply to editable text around sourced quotes, and typed Markdown `>` stays editable as text.
- [Editable Markdown](../.holz/records/composer-editable-markdown.json) gives authored quote lines a subtle bar and inline code a monospace treatment.
  Complete fenced code and clipboard pastes of at least 12 lines or 2,000 characters appear as compact previews.
  Activate the preview to edit its source and activate it again to collapse it.
  Copying and submitting both use the underlying source.
  Ordinary sends still apply the send handler's trailing-whitespace cleanup.
- In Appearance → Chat defaults → Chat scrolling, fresh profiles use **Follow answer when at bottom**.
  In main and side chats on desktop and phone, watch a reply stream at the bottom.
  [Follow](../.holz/records/transcript-streaming-follow.json) moves smoothly toward the newest line, even when more lines arrive mid-scroll.
  Scroll up during motion to stop it immediately and keep reading as the reply grows.
  When sending at the bottom moves the transcript, it eases into place. Sending while reading above the bottom preserves the reading position.
  Use an explicit jump to ease to a target, or **Jump to latest** to return to the bottom and resume following.
  Compare a nearby jump with a distant one. The distant jump skips most of the distance and eases through the final approach.
  Initial opening, position restoration and corrective adjustments land instantly. Verify instant movement for sends, jumps and Follow with reduced motion.
  Select **Stay at current position**, reload and confirm that a growing reply leaves your reading position unchanged.
  Run the [transcript motion scenario](../.holz/records/render-transcript-streaming-follow.json) against the matching build and use these steps for remaining manual cases.
  In a long chat with folded tool calls, scroll up repeatedly with a wheel and then a phone flick.
  Earlier turns should load before the top, keep their order and hold the visible line when you stop.
  Tap **Jump to latest** once during a flick or an earlier-page request, then wait for a reply.
  The latest reply should stay visible in Follow, including after a small nudge within the bottom threshold.
  On a phone, let a streaming preview become the saved answer as the work above it folds.
  Check that Follow keeps the bottom visible through the next reply.
  Repeat while reading higher in the preview or an earlier turn and check that the same line stays in place.
  Use the [paging](../tests/browser_ui/chat/test_transcript_history_paging.py), [moving jump](../tests/browser_ui/chat/test_jump_to_latest.py) and [Follow](../tests/browser_ui/chat/test_follow_bottom.py) scenarios.
- `wrap-preferences`: chat code/text, tool/command input and tool/command output remember independent word-wrap choices across reloads.
- `file-annotations`: Ask in chat from a file selection adds a source-annotated quote to the current draft without sending it.

- `single-surface-controls`: both composers place workspace selection between machine and permissions inside the input card; context usage sits between model selection and Send, with no top workspace shelf.
- `retained-status`: workspace and PR controls remain inside the composer; shell/agent/plan attention uses the original conditional shelf, while the goal control remains beside the model selector.

- `empty-enter-steer` requests the first queued item when the composer is empty and the chat is idle or allows steering.
- `selection-menu`: chat Reply and Ask in side chat share the file-preview selection-menu surface; file menus offer Add comment and Ask in chat.
- `selected-queue-send`: sending one selected draft reserves its per-chat admission; an old idle edge cannot send remaining drafts.
- Editing a queued draft restores its attachments and protects text or file references already in the composer.
- `queue-geometry`: queued text and asset summaries stay on one line with shared radii and presence motion.
  Below 768px, [Compact mobile controls](../.holz/records/compact-mobile-composer-actions.json) use 32px composer buttons and 24px shelf actions with 2px shelf insets.
  Comfortable keeps 4px insets and 44px mobile shelf targets, and wider touch layouts keep 44px shelf targets in both densities.
- `subagent-placeholder`: the idle composer names the sub-agent in its placeholder. Other composer states keep their actionable prompts.
- `question-recovery` — The attention shelf restores missing questions and approvals in the open chat without a reload or a recovery banner.
  Each pending batch appears once, and late updates must preserve drafts and keep resolved questions closed.
- `header-usage`: [Usage](../.holz/records/triune-usage.json) shows current provider meters or a gauge when no usable window remains.
  Opening Usage keeps those meters visible while the popup verifies the account.
  Account changes, confirmed sign-out or failed verification hide the previous meters.
- `runtime-notices`: observed native warnings use the shared popover, exact Agent CLI navigation and UI-only Dismiss; unsupported native choosers remain in the CLI.
- `plan-status`: read-only pending and active entries share the unchecked box; active changes only its border and accessible status, while completed entries remain checked.
- `durable-queue`: accepted queued follow-ups survive closing every browser, preserving order, text, attachments, reply context, author and execution target.
  Until the server acknowledges the message, keep the original input recoverable in the submitting browser.

- `quiet-focus`: typing gives the composer a neutral halo and leaves its border unchanged.
  Tab to an action in the composer row to see the [variant 08 trial](../.holz/records/triune-keyboard-focus.json) replace the typing cue with a soft accent halo on the action.
  In light and dark modes, the Send and Interrupt fills reach the edge at rest and meet the halo without a gap on keyboard focus.
  Shelf and header actions retain the default inset outline.

- `prompt-link`: opening the new-session page with `?prompt=`
  fills an editable draft without starting a session. The consumed prompt is
  removed from the URL while other query parameters and the fragment remain.
  A new link replaces a parked draft; subsequent edits survive navigation.
- `offline-hosts`: the new-session host picker keeps other offline hosts collapsed,
  revealing five at a time in server recency order in a scrollable list. The selected
  offline host and desktop reconnect action stay visible. Closing the menu resets it.
- `pill-tooltip`: hovering the pill shows one tooltip with Harness, Model, and
  Connection rows (plus effort when the harness has it).
- `pill-tooltip-suppressed`: the tooltip stays hidden while the model picker is
  open and does not reappear when the picker closes.
- `pill-opens-config`: in a new or existing chat, click the model pill to open the [composer model menu](../.holz/records/composer-model-menu.json).
  On desktop, check **Account → Model → Reasoning** in adjacent columns where available.
  On a phone, open **Account or agent** and use **Back** to return without changing the current choice.
  Check that **Model** and **Reasoning** appear side by side as single vertical lists when both are available.
  Choose an [eligible account](harness-accounts.md), search its models, then select a model and check that only supported reasoning levels appear.
  Scroll a long catalog and verify **Search models** stays visible above the list and the footer stays fixed.
  Where supported, switch **Standard / Fast** on the left and open the permission mode dropdown on the right.
  Cancel a required confirmation and verify the applied setting remains selected.
  Complete a permitted change and reopen the menu to verify it persisted without an **Apply** step.
  In light, dark and Custom themes, open the pill and permission dropdown by mouse and compare [shared dropdown rows](../.holz/records/shared-dropdown-rows.json).
  Hover checked and unchecked choices in each available column and the permission list.
  Expect only the same neutral gray hover background, with no outline or accent on hover or mouse open.
  Move away and verify a neutral checkmark identifies the selected choice without a special fill.
  Navigate by keyboard and verify focus stays visible independently of the checkmark and disabled choices remain unavailable.
- `host-tooltip`: hovering the host chip shows a tooltip styled like the pill's
  with Host and Status rows, hidden while the host menu is open. States:
  connected, disconnected, asleep (resumable managed host), unknown, no host,
  and a launching or failed sandbox with its stage; before launch also a
  selected sandbox and connecting.
- `model-picker`: lists the host's live model catalog, highlights the current
  model, and keeps the selection. Long catalogs scroll inside a compact menu
  capped at 40% of viewport height, between 20rem and 36rem, and never taller
  than the available space.
  Ctrl+Shift+M opens it in both composers.
  States: catalog loading, delayed catalog,
  alias vs. full model ID, refused switch (the pill keeps the applied model),
  a managed sandbox launching before its host is bound (its provider's default catalog).
- `effort-picker`: reasoning effort for harnesses that support it (Codex, Claude,
  Pi, Devin). States: available, unavailable placeholder, max/ultra levels, refused
  change (the pill keeps the applied level).
  Both composers keep the model and effort order supplied by the harness, including new names such as `persistent`.
  A model with an empty list offers no reasoning levels.
  Use the picker to select a literal `default`, `off` or `reset` ID.
  Use `/effort default` or, where supported, `/model default` to clear the override.
- `project-session-defaults`: Project settings store a default agent and, for
  Claude Code, Codex, and Pi, a default model and reasoning effort; the
  new-session composer opened in that project (`/?project=<name>`) starts with
  them. The Fork dialog and CLI, API, and scheduled creates don't apply model
  or effort. States: no default, a Codex
  effort the pinned model lacks (or, with no project model, the remembered
  model lacks), an explicit composer pick, remembered Smart Routing, another
  agent chosen.
- `config-cycle-hotkeys`: Ctrl+Alt+M cycles models and Ctrl+Alt+E cycles effort
  in both composers (Ctrl on every platform). The relevant menu briefly opens
  with the selected choice highlighted, preserving draft and input focus. In an
  existing session, cycling stages choices locally and applies only the final
  choice after two seconds without another press. Enter applies immediately
  without sending the draft; Escape cancels. Wrapping back to the applied choice
  sends no change. Before launch, choices update the local launch configuration.
  Choices follow menu order and wrap, skipping unavailable options.
  States: default, model-specific effort, staged/pending/refused changes, read-only,
  unreachable, smart-routing effort disabled, terminal/editor focus untouched.
- `effort-terminal-mirror`: an effort change typed in the Codex terminal shows
  in the composer, and a composer pick is not reverted by later terminal turns.
- `new-session-controls`: The new-session composer and open chats share one popup for account, agent, model, reasoning, speed and permissions. There is no separate harness or agent picker.
  Accounts come first, each with its harness icon, then the configured agents.
  The button of a new session names the model and account, or the chosen agent and its model.
  When a native model catalog offers Auto, check the selection on a fresh chat with no stored model choice.
  Pick another model and confirm the explicit choice survives a catalog refresh and is used at launch.
  Check that a catalog without Auto keeps the existing model choices.
  For an unconfigured harness, **Set up** opens [guided setup](./native-harnesses.md#sub-features) where available.
  Check the visible choice and submitted settings after switching harnesses.
- `permission-mode`: the harness's native approval modes; the selected mode is marked.
  Codex uses **Next-turn permissions** for native execution, including Read Only, while current work keeps its captured permissions.
  The last native-observed setting owns the label; RPC acceptance and lost replies never optimistically replace it or roll it back.
  Use Stop separately for urgent restrictions; Triune action policies, including scheduled tasks, still apply.
  Native 0.164.0+ and an explicitly allowed built-in profile are required; unsupported versions and profiles fail visibly without terminal input.
  Versioned public/runner actions require explicit future scope and matching acknowledgements; cached clients never fall back to legacy mutation after rollback.
  Old clients fail visibly; future observations cannot populate their current-scope label.
- `permission-mode-hotkey`: Shift+Tab in the in-session composer for Claude,
  Codex, and Devin native sessions steps through every mode in the chip's menu,
  including Full Access and Dangerous, wrapping while the chip is clickable. States:
  slash/mention menu acting on Tab, chip disabled, session in a mode the chip can't switch back to
  (unknown Codex profile, Claude Don't ask; menu only), change in flight (Shift+Tab
  holds focus without sending another request; Tab still moves focus forward), change
  refused or failed (next press moves past it, or retries it when it is the only
  other mode), no other mode (native focus move, no
  `aria-keyshortcuts`).
- `mcp-launcher`: new, embedded and existing chat composers omit the MCP launcher selector and ignore saved per-launch MCP choices.
  See the [composer MCP decision](../.holz/records/composer-mcp-launch-selection.json).
- `slash-menu`: typing `/` opens commands and skills with keyboard navigation.
  The main composer lists its full built-in set and the session's skills; a live
  side chat offers a narrower menu — `/help` plus the session's skills. A built-in
  such as `/help` is handled locally; a recognised skill routes through
  `slash_command` so it runs on an in-process harness. A native terminal side
  chat shows no menu and sends slash text to the vendor TUI.
- `session-mcp-status`: selecting `/mcp` in a started session replaces the slash
  suggestions with the MCP servers enabled for that session and links to harness
  Settings with the session’s host preselected. Host-native entries are limited
  to the active harness, and a host lookup failure leaves known agent entries
  visible. It is absent before a session starts and from side chat. When the
  server has the MCP registry on, each registry service row also shows its
  account state. States: connected; sign-in required, with an inline **Sign in**
  that runs the popup sign-in and flips the row to connected, or a **Sign in
  from Settings** link for a service that needs a typed token or workspace URL;
  unavailable, for a service the account no longer sees; signing in; failed or
  cancelled, reported on the row with Sign in available again. A host-native
  server, including one pinned by an organization's managed Claude config,
  shows connected or sign-in required when the host's sign-in manager
  reports it (via `~/.triune/mcp-auth-status.json`, see
  `docs/MCP_AUTH_STATUS.md`); its **Sign
  in** opens the reported URL in a new tab and the panel re-reads the host
  inventory every few seconds until the row is connected. Custom agent servers
  carry no account state.
- `codex-plugin-skills`: typing `$` lists enabled Codex plugin skills in both
  composers, including cached plugins whose marketplace inventory is unavailable.
  Selecting a row inserts its namespaced identifier.
- `new-command`: `/new` opens a blank new-session composer in the same project;
  working-directory selection follows the project's defaults, not the old session.
- `attachments`: attach button, paste, and drop onto the transcript; chips can
  be removed. State: unsupported file type rejected without losing the message.
  A Codex echo with a matching submission ID keeps the sender’s attribution, original files and caption live and after reload.
- `dictation` inserts speech at the caret in new chats, existing chats and side chat.
  Every browser and the desktop app use streaming server transcription when advertised.
  The microphone button and ⌘/Ctrl+Alt+V toggle recording.
  The shortcut leaves terminal and code editor input alone.
  While listening, Enter keeps the dictated text and Escape discards it.
- `send-shortcut`: Enter or Mod+Enter, chosen in settings; only one gesture sends.
  Shift+Enter and Alt/Option+Enter insert a newline in both composers.
- `blocked-start`: hovering or focusing disabled Start explains the missing
  setup. Clicking, tapping, or trying to submit pins that explanation until
  dismissed or the missing setup is completed.
- `list-formatting`: typing `-`, `*`, `1.` or `1)` then Space at the start of a
  line indents it as a list item; the newline gesture continues the list
  (numbers increment) and ends it after an empty item.
- `focus-hotkey`: Ctrl+Shift+L focuses the in-session message box from anywhere
  in the session view (not on mobile).
- `new-session-hotkey`: ⌘+Shift+O on macOS or Ctrl+Shift+O on Windows/Linux
  opens and focuses the new-session composer in browsers. Native shells retain
  ⌘/Ctrl+Alt+N. Embedded apps require focus inside the app.
- `queue-and-steer` follows the [follow-up policy](#queued-follow-ups-and-steering) for ordinary messages.
  Side chats have their own queue strip.
- `reopen-status`: reopening a chat with a retained busy turn checks live status
  without waiting for transcript history. Confirmed idle clears the busy gate,
  and a newer turn takes precedence over a delayed snapshot.
- `browser-pointer-queue`: desktop Design-mode instructions follow the same queue
  and always-steer preference, keeping their element screenshots.
- `pi-compact`: `/compact` follows the normal queue/Always steer preference.
  Send now interrupts the turn and compacts. During compaction, queued messages
  wait in the web queue; immediate sends are retained by the Pi integration.
- `draft-persistence`: unsent text survives arriving messages and prompts.
  The [integration7 delivery](../docs/custom-fork.md#integration7-delivery) preserves unread storage after failed hydration, merges unrelated entry changes and retains edits/files under their captured account/server owner.
- `queue-lifecycle-candidate`: integration7 rejects superseded turn-status updates and retires empty queue observers while retaining active compaction and durable shutdown recovery.
- `delivered-send-recovery`: the composer clears when the local pending bubble or queue row takes ownership, so typing can continue during upload and server acknowledgement.
  A refused send returns to an empty composer or stays available for retry alongside a newer draft.
  If the HTTP acknowledgement is lost, a delivery receipt clears the untouched restored draft and its error card, live or on reconnect.
- `managed-first-input`: submitting a new managed session saves its first input
  and attachments before provisioning. Follow-ups sent during startup are saved
  in order too. They run even if the creating browser closes; reopening shows
  each message once.
- `launch-action-required`: when a managed launch requires user action, the session's chat
  transcript shows a yellow banner with the deployment's instructions. Provisioning
  continues, and the banner leaves when the launch moves on. Dismissing hides
  only that warning; a later one shows again.
- `import-bundle`: Create custom agent → Import bundle installs a `.tar.gz` agent
  bundle and selects it. States: import in flight (Cancel and Create locked),
  rejected bundle, imported agent missing from the refreshed list, and hidden on
  a server without agent install.
- Landing and existing chats use one workspace button with a host monitor, online dot and folder basename.
  Its tooltip identifies the host and full path, and its folder icon opens the same picker at narrow widths.
- The new-chat workspace picker uses one host list, with eligible **New Sandbox** and desktop **Use this machine** or reconnect actions in the list and **Add host…** at the bottom.
  Choose an ordinary host, then pick a folder and confirm with **Use workspace**.
- `workspace-worktrees`: the new-session workspace picker shows existing worktrees and new-branch controls for Git folders.
  Naming a new branch uses the browsed folder and clears any existing-worktree selection.
  Apply the choice with **Use workspace** or dismiss the dialog to keep the previous choice.
- `mobile-labels`: on narrow screens labels collapse to icons without
  overlapping the stop button.

### Queued follow-ups and steering

**Settings → General → Composer → Always steer** is [off by default](../web/src/lib/alwaysSteerPreferences.ts) and saved on this device.
This is the only preference for steering ordinary follow-ups.
With it off, a busy ordinary chat shows “Send a follow-up (queued)” and adds the sent draft to the queue shelf.
With it on and the queue empty, a direct send creates no shelf row.
The [composer](../web/src/pages/ChatPage.tsx) gives an explicit native child capability precedence over this preference.

| Action | Intended behavior during a running turn |
| --- | --- |
| Leave a draft queued | Wait on the shelf for turn completion, then submit the first draft once if eligible. |
| Always steer | Send to the chat and request steering when no earlier draft is waiting. Preserve existing FIFO order. |
| Send queued message now | Prioritize the selected draft where steering is supported. Other drafts wait for completion. |
| Stop (Interrupt) | Request cancellation of the active turn, including after steering. Keep unsent drafts. |

**Steering policy.** A turn may contain several model steps.
Where reliable, let the current step finish before applying a steer.
Other steering-capable harnesses may steer immediately, which can cut off a reply.
Harnesses without steering should use the [ordinary queue](../docs/session-continuity.md#queued-follow-ups).
Explicit reordering changes priority, and failed batch sends return ahead of newer drafts in batch order.
A draft awaiting manual retry blocks automatic delivery at the head.

**Verified scope.** The isolated Codex test observed a complete streamed response before the selected follow-up reached the next step of the same turn.
The [native launch defaults](../triune/harnesses/codex_native/launch_args.py) set `features.instant_interrupt` to `false` for newly launched Codex versions 0.159.0 and later when unset.
Explicit settings, older or unidentified versions and already running processes can behave differently.
The test does not establish steering timing or fallback behavior for other harnesses.

#### Where a message is

A message is in exactly one place, and it moves on only when something proves it.
The [owner decision](../.holz/records/message-delivery-places.json) applies to every harness.

| Place | What the user sees | Enters when | Leaves when |
| --- | --- | --- | --- |
| Composer | The draft | The user types or edits | Sent or queued |
| Shelf | The queued row, with **After this turn** on the next one to leave | **Always steer** is off and the agent is working | The turn ends or the user sends it |
| Chat, waiting | **Waiting for the agent to read this** | The message is sent | Read, or proven unread |
| Chat, read | The message without a mark | The agent’s own record or its started answer contains it | Never |

Turn changes, an interrupted turn, reloads and restarts prove nothing about reading, so the message keeps waiting through them.

| Harness | Proof that the agent read a message |
| --- | --- |
| Codex | Its record names the message. |
| Claude | Its recording contains the exact text. Equal texts count one by one in the order sent. |
| Other native terminals | Their recording contains the text, or its next prompt belongs to the oldest waiting message. |
| Others | The model started answering a turn that includes the message, or confirmed taking it mid-turn. |

Once the machine confirms that neither it nor the running agent has the message, a native message returns to the shelf as **Not read**.
If Stop catches Codex before it records the opening prompt, the runner can return that draft immediately.
The start receipt must identify the interrupted turn, and Codex's full record for that turn must contain no items.
**Stop session** ends the agent, so its unread messages return before the command completes, usually within a second.
If the machine cannot answer within five seconds, the message keeps its waiting mark until the session’s next start settles it.
On other harnesses the message already belongs to the conversation, so the machine gets it again instead.
For a returned message, open **Unread message actions** with an empty composer and choose **Edit in composer**.
Check the text and attachments before pressing Send.
Editing alone sends nothing, and only one of two open tabs can reclaim the same follow-up.
With a draft present, editing stays disabled and a pending approval remains available.
Choose **Discard follow-up** to remove the held message without sending it.
Pressing Enter in an empty composer skips held messages.
Ordinary drafts still send in order, including on clients that keep their queue locally.

## How to get to it (user POV)

- In a readable saved chat, watch **Usage** in the header during a turn, then open it for reported limits, reset times and session totals.

- Open Questions above the composer; choose a batch when several are pending, then use header arrows or Previous and the counted forward action.
- Submit from the final page; expand the resulting Answered card and use its header arrows to review every original question and answer.

- Existing or new chat: the main input card contains machine → workspace → permissions and model → context usage → Send; open workspace selection from the folder control.
**In-session composer** (open any session):

- Hover the model/effort pill to see the tooltip; click it to open configuration.
- Hover the host chip (status dot and machine icon) to see the host and whether
  it is connected; click it to open the host menu.
- In the model menu, choose a model, adjust reasoning where supported or change permission mode.
- With focus in the prompt, press Shift+Tab to step the permission mode without
  opening the menu; the draft and focus stay put.
- For a custom `claude-sdk` or `codex` agent session, open configuration and
  pick an effort rung; the ladder is the harness's declared family (anthropic
  or openai) and the pick persists on the session. Changing effort after a
  completed turn applies on the next conversational turn and keeps the history.
  Claude SDK `/compact` still operates on the existing client's context.
  `/effort default` restores the harness's default. This is the in-session
  dial, distinct from the new-session composer's effort choice.
- Press Ctrl+Shift+M (Ctrl on every platform) to open the model picker without
  the gear; press Ctrl+Shift+L to focus the message box.
- In a new native session on a managed sandbox, open the model picker while it
  shows **Provisioning sandbox…**: it lists the provider's default catalog, the
  rows the new-session picker offered, until the session's host or its own
  catalog can answer. A pick is saved for the launch.
- Press Ctrl+Alt+M or Ctrl+Alt+E to cycle models or effort; keep typing while
  the temporary menu shows the selected choice.
- For a Codex session, open the Terminal view and change effort there, then
  return to Chat.
- Type `/` in the message box; attach files with the button, by paste, or by
  dropping them on the transcript.
- Select `/mcp` to replace the suggestions with the MCP servers enabled for the
  session. A registry service that needs sign-in shows **Sign in**; click it
  and finish the popup, or follow **Sign in from Settings** for a token or
  workspace service. A host server that needs sign-in shows **Sign in** too,
  opening the page its host reported in a new tab. An empty list points to Settings; the command is absent
  on the new-session composer.
- For Codex plugin skills, type `$<skill-name>` in Chat and select the
  namespaced suggestion. The vendor terminal owns its own completion menu.
- Click the microphone button, or press ⌘/Ctrl+Alt+V, to dictate into the
  message box; press Enter to keep the text or Escape to discard it.
- With Always steer off, send while an ordinary chat is busy to see its queue shelf.
- Type `/n`, press Tab to complete `/new`, then Enter to open the new-session
  page in the same project. Selecting **/new** in Commands also opens it.

**Desktop browser pointer** (open a session in the desktop app):

- Choose **+ → Browser** to open a Browser soft tab, navigate to a page, enable
  Design mode, and click an element. Type an instruction in the floating popup
  and use Send or Enter.
- Find Always steer in Settings → General → Composer.

**New-session composer** (landing page, or New session):

- With no hosts or alternative launch options, type a draft and choose **Connect a host** to open setup directly.
  Cancel and [check the draft](../.holz/records/check-first-host-draft.json) and disabled **Start** button.
  On desktop, check that the composer explains why a host is required.
  Connect a host and confirm the draft survives as workspace, model and permission controls appear.
- Write a prompt or attach a file before choosing a working directory. Hover
  or focus disabled Start to see what is missing; click, tap, or press Enter to
  keep the tooltip open. Click elsewhere or press Escape to dismiss it. Choose
  a directory to clear the tooltip and enable Start.
- Open `/?prompt=Explain%20this%20code`. Check that the
  draft is filled and editable, no session starts until Send, and an embedded
  deployment stays under its mount path. Browser proof:
  `tests/browser_ui/chat/test_prompt_url.py`; router and draft edge cases:
  `web/src/shell/NewChatDialog.test.tsx` (`prompt URL handoff`).

- Start a managed session on a deployment that reports a required setup action. The session's chat
  transcript keeps showing **Provisioning sandbox…** and adds a yellow banner
  saying what to do. The terminal view doesn't show it.
- Open the host chip, expand **Offline hosts (N)**, then **Show more**. Check the
  same menu on mobile and with a managed sandbox available. Offline rows remain
  disabled; a remembered offline selection still requires an explicit switch.
- With the browser app focused, press ⌘+Shift+O (macOS) or
  Ctrl+Shift+O (Windows/Linux) to open and focus a clean new-session
  composer.
- Hover the model/effort pill to see the tooltip.
- Hover the host chip to see the selected host or sandbox and its connection.
- Choose **Set up** from an unconfigured harness’s picker row or composer notice.
  Confirm **Install** if needed, then complete any interactive sign-in or credential prompts.
- Pick a harness, then open its configuration for model, effort (Codex, Claude,
  Pi, Devin), and permission mode before the session exists. Ctrl+Shift+M also
  opens the agent/model picker here.
- Press Ctrl+Alt+M or Ctrl+Alt+E to cycle models or effort before launch.
  The menu previews the choice briefly while focus stays in the message box.
- With a managed sandbox selected and no connected host, the model picker lists
  the sandbox's default catalog when `/v1/info` advertises `default_models` (an
  unbound gateway with `sandbox.model_discovery`, or a provider hook): rows under
  the provider's label plus a "Default" row, for native and SDK agents.
  A failed listing shows its error and keeps Default launchable; a
  harness the catalog cannot serve keeps its ordinary list. When the provider
  reports `unsupported` (no model can serve the harness), the composer shows
  its reason and submit stays disabled; opening the picker (including by
  Ctrl+Shift+M) or its "Other..." harness submenu prefetches the shown harness
  rows' previews, and a harness row
  whose preview is `unsupported` renders disabled with that reason. Agent rows
  (bundle and your own) are never grayed out, since they can switch brains or
  bring their own provider; selecting one with no models still blocks submit,
  and a blocked brain harness is named in the message. A failed or timed-out
  preview never disables anything. This is distinct from a connected host's
  own catalog and from a bound (`inference_models`) target. Covered by
  `tests/e2e_ui/start_session/test_sandbox_gateway_models_without_binding.py`,
  `tests/e2e_ui/start_session/test_sandbox_model_selection.py::test_optional_gateway_preview_without_a_host`
  and `tests/e2e_ui/start_session/test_sandbox_model_selection.py::test_sandbox_harness_without_reachable_models_blocks_launch`.
- Open a project's actions menu in the sidebar → **Project settings**, pick
  Claude Code, Codex, or Pi as the agent, then set **Model** and **Effort**.
  Click **New session in project** and check the pill shows both.
- Attach files or type `/` before the first send.
- For a managed sandbox, submit a prompt and close the browser once the session
  URL appears, while provisioning is still in progress. Reopen that URL after
  startup and check that the first turn completed without another send. Repeat
  with an attachment and with the original tab left open.
- While the managed session is still starting, send two more messages from the
  in-session composer, then close the browser. Reopen after startup and check
  that all three reached the agent in order. Ordinary busy-session queueing
  resumes after the first input is delivered.
- Select a Codex host and workspace, then type `$<skill-name>` and select the
  namespaced plugin suggestion before starting the session.
- Open **Settings → Customize → Connectors** to manage connector accounts.
  Use agent, session or automation configuration to configure MCP services for that scope.
- Dictate with the microphone button or ⌘/Ctrl+Alt+V before the first send.
- Open the agent picker's custom agents, then Create custom agent → Import
  bundle: pick a `.tar.gz` agent bundle. It installs, closes the dialog, and
  selects the agent, which stays listed after a reload. A rejected bundle (for
  example a server agent's name) keeps the dialog open with the server's reason.

**Fork dialog** (Fork in the session header menu, or Fork from here on a
message, with a native target): the same model, effort, and permission mode
pickers, seeded from the source session when its harness family is kept.

**Mobile** (either composer): check that labels collapse where space is tight.
In an open chat on a short landscape phone, type a longer draft and check that the editor grows from one line.

**Subchat** (from an existing session): choose **+ → New subchat** for a draft, or type `/side <message>` to open the subchat and send its first message.
Typing only `/side` opens an empty subchat.

## Driving it with the repro environment


Preconditions: a running instance (`verify-env start`, then `verify-env
doctor`), the built web UI, and mock replies configured for any journey that
sends a message. Run e2e tests through the instance:

- Attention shelf and real question/plan forms: `tests/browser_ui/chat/test_triune_next_iteration.py::test_original_composer_shelf_requests_and_counts` covers desktop/mobile and retained drafts.
- For `question-recovery`, use `tests/browser_ui/chat/test_pending_question_recovery.py::test_incoming_shelf_question` and the missed-question cases in `web/src/hooks/SessionUpdatesProvider.test.tsx` as starting points.
  Check these cases on desktop and phone with the default settings.
  1. Type a draft and keep the chat open while a question arrives.
     Repeat with the live request withheld and again with the tab in the background.
     Verify that Questions shows one batch without a reload or banner and that typing continues in the same draft.
  2. Start a custom answer, then replay the request and deliver an older update that omits it.
     Check that the batch stays visible once and both drafts retain the latest edits.
  3. Answer on another device while an older update still lists the question as pending.
     Deliver that update after resolution and confirm the question stays closed.
     Send a new batch with the same wording and verify that only the new batch is actionable.
- Iteration6 queue spacing, unchecked active plan box, recoverable completed plan, row-edge popup gaps and narrow resource controls: `tests/browser_ui/chat/test_iteration6.py::test_queue_plan_popup_and_synthetic_safe_top_follow_density`.
- Plan marker semantics and active-border precedence: `web/src/shell/TodoPanel.test.tsx` and `web/src/components/ui/checkbox.test.tsx`; markers add no input, tab stop or spinner.
- Safe unified folder/file/chat mentions and caret reveal in both ordinary and quoted drafts: `tests/browser_ui/chat/test_current_refinement_iteration.py::test_iteration5_composer_mention_safety_and_local_caret`.
- After building the web UI, check chip spacing, typo recovery and dismissal with `heavy-job -- .venv/bin/python -m pytest -q tests/browser_ui/chat/test_composer_geometry_contract.py -k 'mention' --browser-ui-skip-build`.
- Run the [inline link scenario](../.holz/records/render-composer-links.json) against the matching web build to verify paste, removal, undo and exact prompt submission on desktop and phone.
  In a quoted draft, paste a link beside an existing `@` reference and confirm each chip can be removed independently.
  Type another URL and confirm it stays editable until Space, then paste a file to check attachment handling.
- Run the [editable Markdown component scenario](../.holz/records/check-composer-editable-markdown.json) for reveal, edit, collapse, undo, copy and submission.
  In a matching browser build, try the main, side and new-session composers at desktop and phone widths.
  Enter `> Run` followed by inline code, then paste a fenced block with blank lines and a 12-line text sample.
  Activate both previews with a pointer and with Tab then Enter, edit an interior line, and collapse each preview.
  Select the draft, copy it into a plain-text field and check the delimiters, indentation and blank lines against the source.
  Repeat beside a sourced quote and confirm that the quote source remains independently actionable.
- At desktop and phone widths, tab to a question choice and check for one inset outline on the outer row.
  Edit a free-form answer and check that only its row shows the accent border and neutral halo.
- `header-usage`: `tests/browser_ui/chat/test_status_indicators.py::test_header_usage_updates_without_opening_popup` uses synthetic observations and a matching web build.
  `test_usage_meters_stay_visible_during_account_check` samples opening frames on touch and desktop while holding the account response.
  Expect a provider event or turn completion to refresh the meter without waiting for a poll.
  At a reported reset, expect a refresh request and removal of the expired meter even if the response still contains the old window.
  Never treat a deadline as evidence of zero usage.
- Native Claude limits: `tests/browser_ui/chat/test_status_indicators.py::test_claude_plan_limits_arrive_live_and_survive_reload` covers a chat before its first report, a live report, a reload and an old report at phone and desktop widths.
  Capture, redraw, expiry and relaunch rules: `tests/harnesses/claude_native/test_claude_native_status.py`.
  Launching a chat on another login discards the previous login's saved limits.
- Check request timing with synthetic responses in `web/src/hooks/useRuntimeNotices.test.tsx` and `web/src/components/ConversationHeaderStatus.test.tsx`.
  Activate the chat, restore visibility or open Usage before and after the five-second freshness threshold.
  Expect a read for missing, invalidated or stale observations.
  With no events, check for polls every 30 seconds while busy and 60 seconds while idle, paused while hidden.
- Where account sharing is supported, compare synthetic sessions with matching, different and unknown provider accounts.
  Link a machine login and a named profile on another machine to the same subscription.
  Start a new named chat and check the meter after the runner confirms its account, before the first quota measurement.
  Restart the preview server with those runners still bound and check that shared values retain their original timestamps.
  A link alone, a retired runner or a mismatched Codex workspace must not establish a match.
  Check each window uses its newest measurement, even when the other chat is idle.
  Unlink one profile and verify the next read shows local values.
  Matching names alone must never share quotas.
  Check that session totals and notices stay with their originating chat in every case.
- With Usage available in the conversation header, hover on desktop and open Usage at desktop and phone widths.
  Expect a stable trigger size and a popup contained within the viewport.
- Real Codex and Claude CLI tool execution through the isolated server and browser: `tests/e2e_ui/agents/test_native_capability_shelf.py` covers questions, plans, approvals, live shells and delegation.
- Direct quote subchat, held host launch, clean drafts and history toggle: `tests/browser_ui/chat/test_workspace_iteration.py::test_quote_subchat_opens_before_launch_and_hides_inherited_history`.
- Existing destination drafts retain their text before the quote: `tests/browser_ui/chat/test_workspace_iteration.py::test_selected_quote_menu_reuses_app_controls_and_retains_destination_draft`.
- History boundaries and explicit-fork defaults: `web/src/lib/inheritedHistory.test.ts` and `web/src/components/chat/Transcript.virtualList.test.tsx`.
- Runtime notice scope, dismissal revisions and no native response on Dismiss: `web/src/hooks/useRuntimeNotices.test.tsx` and `tests/server/test_runtime_notices.py`.
- Selected-send lifecycle, failed restoration and retained-chat admission: focused scenarios in `web/src/store/chatStore.test.ts`; geometry: `web/src/pages/QueuedMessagesStrip.test.tsx` and `tests/browser_ui/chat/test_current_refinement_iteration.py`.
- Batch forwarding, explicit empty answers and reload drafts: `web/src/components/blocks/AskUserQuestionForm.test.tsx`; pending-to-answered header/pager and secret display: `web/src/components/blocks/QuestionBatchCard.test.tsx`.
- Durable canonical batch identity, stable-key answer mapping and trusted echo correlation: `web/src/lib/questionBatches.test.ts` and `tests/server/routes/test_question_receipts.py`.
- Automatic shelf timing, manual visibility, retained question drafts and conversation changes: `web/src/components/composer/ComposerAttentionShelf.test.tsx`.
- Gapless shelf composition, 200ms motion and retained popup drafts: `web/src/components/composer/ComposerShelf.test.tsx`, `web/src/pages/QueuedMessagesStrip.test.tsx` and `tests/browser_ui/chat/test_current_refinement_iteration.py`.
- Switch from Comfortable to Compact with two queued messages and a draft.
  Check that gaps shrink from 4px to 2px, phone shelf actions shrink from 44px to 24px and the draft remains.
- Open Plan, compare active/pending box geometry, complete the plan and reopen it through Conversation actions; active has only a distinct border and completion stays read-only.
- Accent question controls, Skip/Next and always-enabled partial/empty Submit versus Decline: `web/src/components/blocks/AskUserQuestionForm.test.tsx`, `tests/server/routes/test_codex_elicitation.py` and `tests/e2e_ui/agents/test_native_capability_shelf.py`.
- Initial-input identity and capability gating: `web/src/pages/ChatPage.test.ts`, `web/src/shell/NewChatDialog.flow.test.tsx`, and `web/src/store/chatStore.test.ts`.
- Child ancestry, turn-targeted steering and unsupported runtime states: `tests/runner/test_native_child_controls.py` and `tests/server/routes/test_native_child_controls.py`.
- Composer controls, PR/task retention and crowded phone geometry: `tests/browser_ui/chat/test_composer_acceptance.py`.
- New and existing composer control placement: `tests/browser_ui/chat/test_composer_geometry_contract.py::test_workspace_controls_live_in_the_card_action_row`.
- Workspace picker at phone width, cancel behavior and shared entry points: `tests/browser_ui/chat/test_workspace_selection_design.py`.
- Use the [new-chat host list scenario](../.holz/records/render-new-chat-workspace-host-list.json) to check direct host selection, Add host and explicit folder confirmation.
- New, existing and non-Git worktree choices: `tests/e2e_ui/start_session/test_start_session.py::test_start_session_add_worktree`, `tests/e2e_ui/start_session/test_start_session.py::test_start_session_select_existing_worktree` and `tests/e2e_ui/start_session/test_non_git_worktree_reset.py`.

```sh
verify-env run -- python -m pytest <test> --ui-skip-build --video=on \
  --output="$VERIFY_EVIDENCE/composer"
```

Tests under `tests/browser_ui/` stub every backend call and need no instance:
`uv run pytest <test> --browser-ui-skip-build --video=on --output="$VERIFY_EVIDENCE/composer"`.

- **`new-session-controls`:** Use the [harness settings browser command](./native-harnesses.md#driving-it-with-the-repro-environment). In a fresh chat, compare the chat-style picker with the existing chat control. Switch between harnesses with different approval modes and check the launch request for the selected harness’s mode.

- **`blocked-start`:** on a fresh new-session page with no working directory,
  enter a prompt or attach a file. Hover disabled Start, click it, then move
  away: its tooltip should stay visible. Check dismissal by outside click,
  Escape, or tabbing away from focused Start, plus Tab focus and Enter submission;
  no session should be created.
  Choose a working directory and check that the tooltip disappears and Start
  enables. Repeat with a phone viewport and touch input. Component coverage:
  `web/src/shell/NewChatDialog.test.tsx`.
- **`offline-hosts`:**
  `tests/e2e_ui/start_session/test_start_session.py::test_start_session_keeps_offline_host_selected`
  covers the connected-host and managed-sandbox variants with stubbed host responses.
  Repeat at a phone viewport; desktop reconnect exceptions also have component
  coverage in `web/src/shell/NewChatDialog.test.tsx`.
- **`pill-tooltip`, `pill-tooltip-suppressed`, in-session:**
  `tests/browser_ui/chat/test_composer_tooltips.py::test_pill_uses_one_tooltip_and_suppresses_it_while_picker_is_open`
  (runs with zero and one turn).
- **`pill-tooltip`, new-session composer:** no browser-level coverage; the web
  unit tests for the new-session dialog cover it. Manually: open the landing
  page, hover the pill, and expect the same styled rows as in a session, not a
  plain browser title tooltip.
- **`host-tooltip`, in-session:**
  `tests/browser_ui/chat/test_composer_tooltips.py::test_host_chip_tooltip_names_the_host_and_matches_the_pill`
  (connected, menu suppression, same surface as the pill); disconnected and
  asleep in `tests/e2e_ui/sessions/test_host_badge.py`; a provisioning sandbox
  handing over to its connected host in
  `tests/e2e_ui/start_session/test_managed_first_message_routing.py::test_managed_first_message_rebinds_live_stream_across_replicas`.
- **`host-tooltip`, new-session composer:** no browser-level coverage; the web
  unit tests for the new-session dialog cover it. Manually: open the landing
  page, hover the host chip, and expect the same card as the pill's tooltip
  with the host and its status, not a plain browser title tooltip.
- **`pill-opens-config`:**
  `tests/e2e_ui/chat/test_composer_pill_hover_matches_hit_area.py::test_composer_pill_highlighted_label_is_clickable`
- **`model-picker`, in-session:**
  `tests/e2e_ui/chat/test_claude_model_picker.py::test_claude_native_picker_updates_after_delayed_catalog`,
  `tests/e2e_ui/chat/test_claude_model_picker.py::test_claude_native_picker_highlights_the_reported_model`,
  `tests/e2e_ui/chat/test_claude_model_picker.py::test_claude_native_alias_selection_persists`.
  These cases patch browser session/catalog responses; they do not drive a
  native model change.
  A launching sandbox's provider catalog (Claude, Codex, and Pi) and its
  replacement by the host's or the session's own catalog:
  `tests/browser_ui/chat/test_model_catalog.py::test_launching_sandbox_offers_its_provider_catalog`,
  `tests/browser_ui/chat/test_model_catalog.py::test_bound_host_catalog_replaces_the_launch_preview`,
  `tests/browser_ui/chat/test_model_catalog.py::test_session_catalog_replaces_the_launch_preview`
- **`model-picker`, in-session with a real Claude terminal (nightly):**
  `tests/e2e_ui/chat/test_claude_model_picker.py::test_claude_native_picker_repeated_pins_reach_the_real_terminal`
  selects pinned Opus through the gear, repeats it through the model pill,
  then returns to Sonnet through Ctrl+Shift+M. Each uses the real browser,
  server, owned isolated host, runner and Claude CLI. Subsequent mock requests
  retain the wire model's exact generation; native status and `requestedModel`
  retain the selected `[1m]` suffix, and the correlated API request includes
  the `context-1m` beta. Chat and the persisted transcript each contain the
  reply once, with no model-change error. Requires Claude Code and tmux. Use
  a clean container when machine-managed Claude settings override the mock
  endpoint; this does not establish live gateway compatibility.
- **`model-picker`, new-session composer:**
  `tests/e2e_ui/start_session/test_model_flows_prelaunch.py::test_claude_default_entry_names_the_true_default`,
  `tests/e2e_ui/start_session/test_native_picker_cli_parity.py::test_codex_picker_offers_the_clis_catalog_and_default`
  (real host and Codex CLI; custom, bundled, and hidden defaults on desktop and mobile),
  `tests/e2e_ui/start_session/test_codex_catalog_availability.py::test_codex_prelaunch_label_reflects_catalog_availability`
  (desktop and mobile; populated catalogs without a default, empty catalogs, and probe failures),
  `tests/e2e_ui/start_session/test_composer_transition.py::test_selected_model_survives_delayed_create`
- **`model-picker`, `effort-picker`, both composers:** run `tests/browser_ui/chat/test_native_start_picker.py::test_native_picker_preserves_catalog_and_rejects_unapplied_effort` against the matching built SPA.
  Choose a model with a provider-qualified ID, select `persistent`, and reopen the menu.
  Verify that a refused effort change leaves the applied choice checked and suggests a supported level.
  Run `tests/browser_ui/chat/test_native_start_picker.py::test_codex_picker_switches_incompatible_effort_atomically` for Codex switches.
  The model and staged effort travel together.
  Selecting only a model that cannot use the prior effort restores the new model’s default in that same request.
  If a saved choice disappears from a new chat’s catalog, choose an available replacement before sending.
- **`effort-picker`, new-session composer:**
  `tests/e2e_ui/start_session/test_codex_effort_prelaunch.py::test_new_codex_session_gear_offers_reasoning_effort`
- **`project-session-defaults`:**
  `tests/e2e_ui/sessions/test_project_settings_model_default.py::test_project_effort_default_seeds_new_session`
  (real host and Claude CLI against the mock model),
  `tests/e2e_ui/sessions/test_project_settings_model_default.py::test_project_settings_model_and_effort_defaults_round_trip`;
  ladder and precedence cases in `web/src/shell/ProjectSettingsDialog.test.tsx`
  and `web/src/shell/NewChatDialog.projectPrefill.test.tsx`.
- **`effort-picker`, SDK in-session composer:**
  `tests/e2e_ui/chat/test_sdk_effort_dial.py::test_claude_sdk_session_offers_the_effort_dial`
  covers selection, persistence and reload. The stale-catalog cases in
  `web/src/store/chatStore.test.ts` cover saving while catalog refresh stalls.
  The effort-transition cases in `tests/inner/test_claude_sdk_executor.py` and
  `tests/inner/test_codex_executor.py` cover subsequent turns and default reset.
  Manually, complete a turn, change effort, then send a follow-up; inspect the
  mock provider request to confirm the new effort and prior conversation.
- **`model-picker`, `effort-picker`, refused change:** the rollback cases in
  `web/src/store/chatStore.test.ts` and the composer case in
  `web/src/pages/ChatPage.composer.test.tsx` (`pnpm --dir web test`). A pick
  during Codex startup waits for the terminal, then applies. If startup does
  not become ready within the recovery budget, the pill keeps the previous
  selection; server/runner coverage is in
  `tests/server/integration/test_codex_model_change_after_idle_reap.py`.
  Real Claude refusal coverage (nightly):
  `tests/e2e_ui/chat/test_claude_model_picker.py::test_claude_native_refusal_preserves_a_newer_same_model_selection`
  pauses only its owned CLI while a browser model change is pending, then
  repeats that selection in a newer silent API write with a different effort.
  The real request returns 503 and an actionable error card; the pending
  indicator clears, the reported model stays unchanged, and the newer saved
  model/effort survive. Cleanup kills the paused CLI, so this case does not
  prove a retry after refusal.
- **`effort-terminal-mirror`:**
  `tests/e2e_ui/chat/test_codex_effort_terminal_composer_mirror.py::test_codex_terminal_effort_change_reaches_composer`,
  `tests/e2e_ui/chat/test_codex_effort_terminal_composer_mirror.py::test_composer_effort_pick_survives_terminal_turns`
- **`permission-mode`:**
  `tests/e2e_ui/chat/test_claude_model_picker.py::test_claude_native_permission_mode_switch_persists`
- **`permission-mode-hotkey`:** in session with a real Claude CLI,
  `tests/e2e_ui/chat/test_claude_native_permission_switch_from_dont_ask.py::test_shift_tab_cycles_permission_mode_from_composer`.
  The E2E is nightly; Codex and Devin have component tests but no dedicated
  shortcut E2E in the suite.
  Component tests cover the in-flight, refused, downgraded, next-lap, menu-reset,
  Codex/Devin full cycles, slash-menu, viewer, read-only
  and unreachable states in `web/src/pages/ChatPage.composer.test.tsx`, mention-menu
  priority in `web/src/pages/ChatPage.mention.test.tsx`; mode ordering and
  wraparound are in
  `web/src/lib/permissionModeCycle.test.ts`.
  `web/src/shell/NewChatDialog.test.tsx` checks that Shift+Tab on the landing
  page leaves the launch mode unchanged and does not prevent focus traversal.
- **`model-picker`, `effort-picker`, `permission-mode`, Fork dialog:** the
  permission-mode picker has component coverage in
  `web/src/shell/ForkSessionDialog.test.tsx`; drive the model and effort
  pickers by hand: fork a Codex session, pick another effort in the dialog, and
  expect the new session's pill to show it. See [sessions](./sessions.md).
- **`mcp-launcher`:** check desktop and phone with a visible registry service and a saved legacy launch choice.
  Verify the selector is absent in new, embedded and existing chat composers and fresh launches ignore browser preferences and restored draft choices.
  Check that Connectors, agent and session configuration, automation configuration and `/mcp` in a started chat remain available under their existing gates.
- **`new-command`:**
  `tests/browser_ui/chat/test_slash_menu.py::test_new_command_opens_landing_in_current_project`
  covers Enter, Tab then Enter, and clicking the command, with first-class,
  legacy-label, off-sidebar, partial-sidebar, and no-project sessions.
  `tests/browser_ui/chat/test_slash_menu.py::test_new_command_respects_unfiled_sidebar_row`
  covers explicit removal from a project;
  `tests/browser_ui/chat/test_slash_menu.py::test_new_command_project_lookup_error_is_visible_and_retryable`
  covers failed lookup and retry without using a stale project name.
  `tests/browser_ui/chat/test_slash_menu.py::test_new_command_deleted_project_opens_unfiled`
  covers deleted projects with dangling session membership.
  No running agent is needed.
- **`slash-menu`:**
  `tests/browser_ui/chat/test_slash_menu.py::test_slash_menu_tracks_real_focus_and_wrapping_keyboard_navigation`,
  `tests/e2e_ui/chat/test_side_chat_slash_command.py::test_side_chat_slash_menu_and_skill_invocation`
- **`session-mcp-status`, in-session composer:** component coverage lives in
  `web/src/pages/ChatPage.composer.test.tsx`. Manually open a started session,
  select `/mcp`, and expect the effective MCP names and descriptions under
  **Enabled for this session**. Repeat with no MCPs and expect the empty state
  and Settings link; confirm `/mcp` is absent on the landing page and side chat.
  Native host entries must match the active harness; a host error is shown
  without hiding MCPs declared by the bound session agent. While the host loads,
  its loading status stays visible alongside agent entries; a session without a
  known host shows unavailable status rather than an empty inventory. Click
  **Go to Settings** and confirm the session’s harness and host are selected.
  Registry states: `web/src/components/SlashCommandMenu.test.tsx` covers the
  row labels, the Sign in / Signing in… / error renderings and the Settings
  link; `ChatPage.composer.test.tsx` covers the catalog join (sign-in from the
  panel through to Connected, cancellation with retry, the Settings link for a
  token service, an unavailable service, a catalog read failure, and no
  registry read when the server has it off or no row needs it);
  `web/src/hooks/useMcpRegistry.test.tsx` covers the sign-in hook's abort and
  confirmation paths, and a reopened panel shows no state from the previous
  open. Host account state: `tests/host/test_mcp_inventory.py` (the status
  file), `tests/host/test_frames.py` (what survives the tunnel),
  `tests/server/routes/test_mcp_servers.py` (the route) and
  `ChatPage.composer.test.tsx` (row state, the new-tab Sign in, polling).
  Manually, on a host whose sign-in manager writes the status file, expect a
  host row to read **Sign-in required** with a Sign in that opens the reported
  page, and to flip to **Connected** within 5s of the file changing. With the
  registry on, attach an OAuth service
  that is not connected, select `/mcp`, expect **Sign-in required** and
  **Sign in**, complete the popup and expect **Connected**; cancel it instead
  and expect the message on the row with Sign in still offered.
- **`codex-plugin-skills`, both composers:**
  The first catalog includes authorized local and bundled skills plus any usable
  cached Codex plugin skills for the same workspace, harness, agent version,
  and filter.
  On a cold catalog, the open composer shows local skills immediately and
  checks for plugin results about every two seconds for up to 30 seconds while
  the host signals pending.
  An older host's response is treated as complete.
  Keep the completion menu open and confirm a matching plugin skill appears
  without retyping the prefix or losing the draft.

  `tests/e2e_ui/chat/test_codex_plugin_skills.py::test_plugin_skill_in_both_composers_after_inventory_failure`
  installs an enabled local plugin using the real Codex CLI, moves away its
  marketplace, and verifies that each composer shows its local match while the
  fallback probe waits, then adds the plugin match after release. It restores remembered
  host/harness/workspace choices; it does not test picker interaction or send
  a model turn. Run through the instance with recording enabled as above.
  Requires Codex; a missing CLI is a skip, not a verified journey.
  Run the model-free process contract separately:

  ```sh
  uv run --no-sync pytest tests/harnesses/codex_native/test_skill_discovery.py --reruns 0
  ```

  Repeat with `TRIUNE_CODEX_PATH` pointing to the CI-pinned CLI and the
  installed CLI. This covers the loaded catalog, numeric prereleases, preferred
  `local`, disable/re-enable, and uninstall with stale cache. Manually refresh
  both composers after disabling the plugin and confirm its skill disappears.
  Catalog/process checks do not prove browser rendering or live-model invocation.

- **`attachments`:**
  `tests/browser_ui/chat/test_composer_attachments.py::test_attach_supported_files_and_remove`,
  `tests/browser_ui/chat/test_composer_attachments.py::test_file_dropped_on_the_transcript_attaches`,
  `tests/browser_ui/chat/test_composer_attachments.py::test_landing_rejects_unsupported_type_and_keeps_message`
- **`dictation`, in-session composer (own environment):**
  `tests/e2e_ui/chat/test_dictation.py` streams a fake microphone through the
  server's fake transcription engine, which only the test's own server enables;
  run it with plain `uv run pytest`. It covers the button, the hotkey, Enter
  keeping the text, Escape discarding it, and insertion at the caret.
- **`dictation`, engine selection**
  `web/src/components/ComposerMicButton.test.tsx` checks server streaming with Web Speech present, failed probes, permission denial, interrupted takes and browser-only deployments.
  `tests/e2e_ui/chat/test_dictation.py::test_server_dictation_bypasses_browser_recognition` checks new chats, existing chats and side chat with standard and prefixed browser APIs.
  Each must receive the server transcript without starting browser recognition.
  On the landing page, start with ⌘/Ctrl+Alt+V and press Escape to restore the previous draft.
- **`send-shortcut`:**
  `tests/e2e_ui/chat/test_composer_submit_shortcut.py::test_submit_with_mod_enter_persists_and_is_the_only_send_gesture`,
  `tests/e2e_ui/chat/test_composer_submit_shortcut.py::test_alt_enter_inserts_newline_in_both_composers`
- **`list-formatting`, both composers:** no browser-level coverage; the list
  cases in `web/src/components/composer/ChatComposer.test.tsx`
  (`pnpm --dir web test`). Manually: type `1.` then Space and expect ` 1.`;
  type an item, press Shift+Enter and expect ` 2.` on the next line; press
  Shift+Enter on the empty item and expect the marker removed. With Enter as
  the send gesture, plain Enter still sends a list; with Mod+Enter chosen,
  plain Enter continues it.
- **`model-picker` and `focus-hotkey`, keyboard:** no browser-level coverage;
  component tests `web/src/hooks/useModelPickerHotkey.test.tsx` and
  `web/src/hooks/useFocusComposerHotkey.test.tsx`. Manually: in a session and on
  the landing page press Ctrl+Shift+M and expect the model picker open; in a
  session click the transcript, press Ctrl+Shift+L and expect the message box
  focused. In a session whose gear is disabled (read-only or unreachable),
  Ctrl+Shift+M does nothing.
- **`config-cycle-hotkeys`, both composers:** component coverage in
  `web/src/hooks/useComposerConfigCycleHotkeys.test.tsx`,
  `web/src/pages/ChatPage.composer.test.tsx`, and
  `web/src/shell/NewChatDialog.test.tsx`. Manually: enter a draft, press
  Ctrl+Alt+M several times and observe the model preview advance and wrap;
  press Ctrl+Alt+E and observe effort change. In a session, press either shortcut
  three times quickly: no change request should occur during the burst, then
  only the final choice applies two seconds after the last press. Repeat with
  Enter to apply immediately, Escape to cancel, and a full wrap to send no change.
  Verify model then effort cycling applies both final choices. Wait for the
  preview to close without moving focus or changing the draft. Repeat before
  launch; reload the session to check persistence. The fork dialog has no composer cycle shortcuts; mobile
  without a physical keyboard continues to use the pickers.
- **`queue-and-steer`:**
  `tests/e2e_ui/chat/test_queue_steer.py::test_steer_sends_queued_message_while_busy`,
  `tests/e2e_ui/chat/test_composer_bulk_steer.py::test_bulk_steer_retries_the_whole_queue`
- **`browser-pointer-queue`, desktop:** manually hold an agent turn open, then
  send a normal composer follow-up and two pointer instructions (Send and Enter).
  With Always steer off, all three stay queued and the popup says "Queued for
  agent." After the turn ends, verify FIFO delivery and each pointer screenshot.
  Repeat in a fresh session with Always steer on: both entry points send while
  busy and the pointer popup says "Sent to agent." If older messages are already
  queued, new pointer instructions must join them even with Always steer on.
- **`pi-compact`:** in a Pi session, start a long turn, type `/comp`, press Tab,
  then Enter. With Always steer off, confirm `/compact` queues; use Send now to
  interrupt and compact. With Always steer on and an empty queue, Enter should
  compact immediately. During compaction, send a follow-up in each mode: normal
  queue mode keeps its queue row; Always steer hands it to Pi. Both should run
  once after compaction. Repeat the queued flow while viewing another session.
- **`draft-persistence`:**
  `tests/e2e_ui/chat/test_draft_survives_incoming_messages.py::test_mid_typing_answer_survives_arriving_prompt`
- **`delivered-send-recovery`, in-session composer (desktop and mobile):**
  `tests/e2e_ui/mobile/test_composer_after_unacked_send.py::test_composer_stays_empty_after_delivered_but_unacked_send`
  runs with a phone viewport. Run the same lost-ack journey at a desktop viewport
  for the desktop entry point. The restore/delivery ordering and preservation of
  user edits are covered in `web/src/pages/ChatPage.composer.test.tsx`.
  `tests/e2e_ui/mobile/test_offline_send_failure_card.py::test_failure_card_clears_once_reconnect_recovers_the_delivered_send`
  cuts the browser's network while the server holds the send for a runner
  relaunch, then checks the failure card clears when the reconnect shows the
  delivered turn.
- **`managed-first-input`, new-session composer (own environments):**
  `tests/e2e_ui/start_session/test_managed_first_input_tab_close.py::test_managed_first_input_runs_after_browser_closes`
  closes the entire browser during provisioning, on both the creating replica
  and another replica. It requires a persisted reply before opening a fresh
  browser, then checks reload for duplicates.
  `tests/e2e_ui/start_session/test_managed_first_message_routing.py::test_managed_first_message_rebinds_live_stream_across_replicas`
  keeps the tab open and requires two live turns across the replica handoff.
  `tests/e2e_ui/start_session/test_managed_initial_attachment.py::test_managed_initial_attachment_survives_browser_close`
  covers attachments with an SDK agent and the real native Codex CLI (Codex and
  tmux required).
  `tests/e2e_ui/start_session/test_managed_startup_followups.py::test_startup_followups_survive_browser_close`
  sends three messages during provisioning with both harness types, closes the
  browser, and verifies ordered input delivery and a fresh-browser reload.
  These tests use real servers, host, runner and browser; only
  cloud allocation and model output are local substitutes. Backend coverage in
  `tests/server/integration/test_managed_startup_inputs.py` checks native
  transcript ownership, bundle uploads, recovery, access revocation and deletion.
- **`launch-action-required`, session chat transcript:**
  `tests/browser_ui/chat/test_status_indicators.py::test_action_banner_follows_the_launch`
  shows the snapshot's instructions in the banner and clears it when the stream
  moves on. Component tests in `web/src/pages/ChatIndicators.test.tsx` cover
  dismissals, and
  `tests/server/integration/test_host_session_binding.py::test_managed_launch_action_required_reaches_snapshot_and_stream`
  covers the server. Nothing in this repo emits the stage, so a live check needs
  a deployment that does.
- **`new-session-hotkey`:**
  `tests/e2e_ui/sessions/test_new_session_hotkey.py::test_new_session_hotkey_from_focused_composer`
- **`import-bundle`:** no browser-level coverage; the web unit tests for the
  Create custom agent and new-session dialogs cover it. Manually: open the agent
  picker's custom agents, then Create custom agent → Import bundle, and pick a
  `.tar.gz` of an agent directory. Expect the dialog to close with the agent
  selected, and the agent still listed after a reload. A bundle named like a
  server agent keeps the dialog open with the server's reason.
- **`mobile-labels`, new-session composer:**
  `tests/e2e_ui/mobile/test_composer_model_label_stop_overlap.py::test_new_session_composer_collapses_labels_to_icons_on_mobile`

- Empty-composer queue submission after reload with original attachment bytes: `tests/browser_ui/chat/test_queued_attachment_chips.py::test_queue_send_controls_preserve_restored_fifo_and_attachment`.
- An accepted mid-turn message leaves the awaiting-agent section when its saved queue receipt arrives through heartbeat recovery, even if the consume event was missed: `tests/browser_ui/chat/test_queued_input_receipts.py::test_awaiting_agent_message_settles_after_heartbeat`.
- [Message place checks](../tests/browser_ui/chat/test_message_delivery_states.py) follow messages from the shelf through waiting to read on desktop and phone.
- [Scenario matrix](../tests/server/integration/test_message_delivery.py) proves one place at a time for Claude, Codex, other terminals and headless harnesses through Stop, lost connections and restarts.
- [Unread message checks](../tests/browser_ui/chat/test_queued_input_receipts.py) cover later turns, reload, delayed receipts, matching text, pending approval, ordinary queue delivery and two tabs recalling one attachment.
- Queue recovery, attachment restoration, deletion and ordered dispatch through a real reload: `tests/e2e_ui/chat/test_queued_message_reload.py::test_queued_messages_survive_reload_with_attachment_and_delete`; identity races, write ordering and unavailable storage: `web/src/lib/queuedMessagePersistence.test.ts`.

### Follow-up checks

- [Interrupted first message](../tests/browser_ui/chat/test_landing_send_recovery.py) closes the last page before the create response.
  Check delivery before restoring the submitted text and original file in an empty composer.
- [Direct sends](../tests/browser_ui/chat/test_direct_send_recovery.py) lose the server reply or reload mid-request.
  Keep the quote and original bytes separate from a newer draft, and honor a late receipt before allowing another send.
- [Offline queue](../tests/browser_ui/chat/test_queued_input_receipts.py) changes the machine, harness or login while a draft with an attachment waits in browser storage.
  Verify that the draft stays private and can be reopened for review, including when a switch races submission.
  An unchanged destination should receive one copy.
- [Browser fallback](../tests/browser_ui/chat/test_final_answer_queue.py) queues during streaming with the capability absent and counts session event submissions after completion, steering and a workspace change.
- [Client state](../web/src/store/finalAnswerQueue.test.ts) checks repeated completion signals, stale status and a newer turn overtaking a read.
- [Server queue](../tests/server/integration/test_message_queue.py) exercises the queue API directly, including missed completion, selected steering and repeated idle events.
- [Closed browser](../tests/e2e_ui/chat/test_server_queue_delivery.py) submits text and a file while a turn is running.
  Check the queue from a fresh browser, close both clients and let the first turn finish.
  Verify exactly one follow-up reached the model and the original attachment bytes are available on return.
- [Native steering](../tests/e2e/test_codex_native_steer_interrupt_e2e.py) checks the full streamed answer precedes the follow-up in the next model request, then targets Stop at the same turn.

### Integration7 persistence and queued-input candidate

The [delivery evidence](../docs/custom-fork.md#integration7-delivery) records the activated source and its verification limits.
Storage checks: `web/src/lib/queuedMessagePersistence.test.ts`, `web/src/lib/sessionDrafts.test.ts`, `web/src/store/chatStore.test.ts` and `web/src/shell/NewChatDialog.flow.test.tsx`.
Lifecycle and observer checks: `tests/server/integration/test_message_queue.py` and `tests/server/integration/test_managed_startup_inputs.py`.

- In a disposable profile, fail hydration, type and attach a file, then restore storage: unread saved bytes survive and a failed save never reports success.
- Save different conversations from two clients, then reload: both drafts and exact attachment bytes survive.
- Delete an observed draft in one client, then save unrelated work from the stale client: deletion persists; editing the deleted draft reports a conflict and retains the local copy.
- Change account/server during hydration, including remove, clear or promote actions, then return: text/files reappear only for their original owner.
- Send a selected queued message during a running turn: old idle/failure events cannot release other drafts; the selected turn's completion releases them in order.
- Delete the last queued row or finish compaction: empty observation retires; an enqueue racing cleanup remains observed and shutdown preserves pending durable inputs.

Same-ID edits still use the last serialized writer; storage failure preserves unsaved bytes only in the current process.
There is no new cross-tab live refresh or cross-device synchronization.
Runner/scaffold approvals reserve a durable exact attempt before delivery; only a receipt matching the pending Future and process identities permits resolution.
Lost replies retry receipt lookup rather than verdict delivery, while accepted count/mirror cleanup and receipt release recover across server restart.
Local/native waiter resolution remains separate; missing receiver evidence keeps the original attempt held for explicit disposition.
`tests/server/test_runner_approval_delivery.py`, `tests/server/test_approval_delivery_store.py` and the receiver API suites cover these boundaries with synthetic authenticated transport.

## Gotchas

- A refresh reads available observations and cannot guarantee a new provider measurement.
  A shared provider name alone does not establish account identity.

- [Iteration6 activation and browser evidence](../docs/custom-fork.md#iteration6-source-status) are recorded separately from the delivered integration7 improvements.
- Mobile main and side-chat composers use an 8px Comfortable/4px Compact bottom gutter; the shell owns safe-area clearance once.
- Header/shelf popups match the outer row-edge gap to the visible control inset on their actual opening side, including after collision flips.
- Questions submit and decline whole elicitation batches; navigation and choice selection never submit independently.
- Secret answers reach the provider unchanged, but canonical receipt history records only answered/redacted state and never saves secret drafts locally.
- Question receipt identities use the sanitized request, so secret defaults influence neither stored text nor submission digests.
- Receipt and echo correlation require trusted submission identity; matching answer text or a repeated `question_0` key is insufficient.
- Pending-input pages use a response/position index while preserving status, order, tenant scope and retry semantics; `tests/stores/test_pending_conversation_inputs.py` covers both single and split databases.

- The launch action banner appears only on deployments whose launch code
  reports it; Triune's own sandbox providers never do. Its text comes from the
  deployment, so check the wording there rather than in the web UI.
- Session choices and server-stored project defaults are separate from local
  YAML and the shared-preference foundation; see
  [Preferences and config defaults](./preferences.md) for those boundaries.
- Chat `/new` is local navigation, not a message to the agent. Native TUI
  `/new` is unchanged.

- The in-session and new-session composers are different surfaces. A change to
  the pill, tooltip, configuration menu, or effort picker in one does not reach
  the other. Verify both, plus the mobile layout. The Fork dialog repeats the
  model, effort, and permission-mode pickers for native targets; check it too.
- "New session" in a test name can mean a session with no turns yet, not the
  landing page. Check which surface the test opens.
- Tooltip changes need a hover after the picker closes, not only on first load.
  A tooltip that returns after clicking away is a regression.
- Effort exists only for some harnesses. Check at least one harness with effort
  and one without, since the pill and tooltip rows change.
- Ctrl+Shift+M and Ctrl+Shift+L use Ctrl even on macOS, unlike the ⌘/Ctrl+Alt
  chords. All of them yield to a focused terminal or code editor, so press them
  with the transcript or composer focused.
- A refused model or effort change rolls the pill back to the applied setting.
  There is no separate error control to inspect.
- Codex effort can change from the terminal as well as the composer. Confirm the
  terminal command actually landed before blaming the mirror.
- The mock environment configures Claude and Codex only. Other harnesses'
  catalogs need real CLIs or credentials.
- Dictation always captures the client device's microphone, regardless of the selected host.
  A successful `/v1/info` response without server dictation enables Web Speech where supported.
  The microphone and shortcut stay unavailable during a pending or failed probe or when neither engine exists.
  Permission denial and server errors never trigger another recognition service.
  Retry uses the same advertised mode.
  On the server path, the meter shares the microphone stream.
  Listening begins with the first audio frame.
  An unsupported capture path disables recording and explains why.
  A stalled capture releases the microphone and reports a problem.
  An interrupted Stop keeps the latest partial words without duplicating them, resending them or replacing other edits.
  Escape removes untouched dictation and preserves manual corrections in new chats and replies.
