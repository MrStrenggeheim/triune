# Harness accounts

Each Triune user can name a Codex or Claude subscription once and link a separate local profile on each supported personal Linux machine.
Only the name, harness, preference and profile references follow the user.
Each sign-in stays on its machine within its harness.
Choose a profile for a new Codex or Claude chat or switch an idle chat for its next turn.
On the next turn, Triune replays committed conversation context to the provider under the newly selected login, including when switching back to the machine login.
The chat keeps its workspace, transcript, and history available through `@`.
See the [owner-approved interaction](../.holz/records/harness-account-selection.json) for the scope of the picker and Usage controls.

## Sub-features

- `manage-profiles` creates an identity from a new or existing local profile and links profiles on other machines.
- `prefer-profile` sets one preferred identity per Triune user and harness for new chats.
- `sign-out` ends one machine’s CLI login while preserving the profile, links and preference.
- `unlink-profile` detaches one machine, preserving its sign-in and deleting the identity only after its last link disappears.
- `remove-profile` deletes a local sign-in and retires the unlinked profile.
- `pick-at-launch` selects any account of any harness in the composer popup, which lists all accounts with their harness icon and the configured agents below.
- `switch-between-turns` selects another account through the composer popup or the Usage shortcut after chat activity ends.
- `switch-harness` moves an idle chat between Claude and Codex in place when an account of the other harness is chosen.
- `profile-unavailable` handles failed inventory requests, disconnected machines, and profiles removed after selection.
- `profile-isolation` gives the machine login and each named profile a separate login and never copies credentials between profiles.
- `shared-chat` restricts account access and changes to the chat owner.

## How to get to it (user POV)

- Open **Settings → Harnesses**, choose the machine’s tab and find the Codex or Claude card.
- Each tab lists only the accounts linked to or stored on that machine.
- Choose **Manage accounts** from harness details or the composer’s Account menu to reach the same card on that machine’s tab.
- **Manage accounts** on a chat’s sign-in error opens the tab of the machine that chat runs on.
- Older `/settings/accounts` links redirect to `/settings/harnesses` with the query and fragment intact.
- Check setup in the card header and sign-in on each account row separately.
- Find one flat row per identity or unlinked profile, with its name shown once and no subtitle or disclosure arrow.
- Read the sign-in status under the account name and choose **Sign in** when offered.
- Open the account’s **…** menu for **Check sign-in** or **Sign in again** where available.
- If a Claude check times out, retry **Check sign-in** before assuming your subscription has expired.
- If Claude reports that you are signed out, choose **Sign in** and finish the provider's sign-in flow.
- To use a different subscription for a draft, choose it in the model picker and check that the draft and model are still selected.
- Star the other account on its harness card if you also want it for future chats.
- Use the same menu to rename the account, unlink it from this machine or remove an unlinked local profile.
- Renaming and the star apply on every machine. Every other action affects only the selected machine.
- Start the first machine sign-in from the harness card, **New Chat → Set up** or **+ Add harness**.
- Enter **Account name (optional)** or leave it empty to use the suggestion, then choose **Continue** for [guided sign-in](#guided-sign-in).
- Wait for readiness verification before checking the saved name on the harness card.
- Without a saved name, look for **Claude Personal** or **Codex Personal** and use **Rename** to change it.
- Choose **Add account** on the desired harness card. It uses the selected machine.
- Accept the suggested name or enter another name, then choose an existing local profile or sign in to a new one.
- To use a saved account on another machine, open that machine’s tab, choose **Add account** and pick it under **Account**. Then select a local profile or sign in there.
- A profile that was never named appears only on its own machine. Use **Rename** there to save it as an account first.
- If the starred account has no link on the selected machine, use **Link here** or **Clear preference** in the notice above the rows.
- Accounts whose machines were all removed appear under **Accounts from removed machines** below the machine panel, with the star, **Rename** and **Remove**.
- Check that the original machine keeps its credentials and that matching names never link accounts automatically.
- Star the identity to use it for new chats across machines, or clear its star to return to the machine login.
- Clearing the star restores the machine login for new chats in every browser, even with an older browser preference.
- Choose any unlinked local profile manually in the picker.
- To start a chat, select the machine, then open the composer popup and choose an account. The account decides the harness.
- To switch an existing chat, settle all activity and choose another account in the composer popup or in **Usage** in the chat header.
- An account of the other harness keeps the chat, its history and its closest permission mode. Triune asks first where Codex's closest mode is broader, and names model, speed or connector choices that end.
- Switch back immediately and after sending a turn.
  Each switch rebuilds a fresh native recording from committed context in the same Triune chat.
  Start in Codex Read Only, switch to Claude Plan and return as soon as the switch completes.
  Verify that the picker and composer become available without a reload even if the browser reconnected while the new runner started.
  A later workspace change must keep its own controls disabled until that operation settles.
  Verify that Codex returns to Read Only and the next request contains one copy of each earlier turn.
  The saved transcript stays intact even when the target's context window limits replay.
  Verify that unsent text survives and the returned model list belongs to the selected account.
  Switching to Codex or changing its account starts at Standard speed, even when the profile defaults to Fast.
  Switching harnesses clears chat-specific connector selections.
- For a compatible agent that requires another chat, **Fork…** opens the fork form with that agent.
  If a switch fails, the notification also offers **Fork…** where supported.
  Check that opening the form creates nothing, shows the chosen account and keeps that login bound to its original machine.
  An unavailable login must block creation or launch until it can be verified.

In both composers, open the [model pill](composer.md) on desktop and choose from the leftmost column, which lists the accounts and then the agents.
Switching requires multiple choices and an eligible chat.
The menu stays open with models available to the selected account.
On phones, tap the **Account** row to open the account page.
Use **Back** to keep the current account or select another account to update the row.
Both actions return to the models and restore focus to **Account**.

An eligible chat is unarchived, with a ready workspace and no active turn, startup, background work, pending terminal operation, queued input, approval, or question.

### Renew or sign out

Open the account’s **…** menu and choose **Sign in again** to renew the login on one machine.
For a signed-in profile, choose **Sign out** and check the account name, machine and CLI before confirming.
Signing out of the original machine login also signs you out of that machine’s Codex CLI or Claude Code CLI outside Triune.

| Action | Expected result |
| --- | --- |
| **Cancel** | The login stays active and Triune sends no sign-out request. |
| **Sign out** | Only the chosen profile on that machine changes to **Not signed in** and offers **Sign in**. |
| **Sign in** | Complete [guided sign-in](#guided-sign-in) again using the same profile. |

The harness card, profile, links and preferred account stay in place.
Other profiles and machines keep their logins.

### Guided sign-in

Check the machine and account before you start.
On a phone or desktop, choose **Open** followed by the provider hostname, or use **Copy link** to open the link in your browser.
Keep the [sign-in dialog](../.holz/records/guided-harness-sign-in.json) open while you switch apps.

| Harness | Where to enter the code |
| --- | --- |
| Codex | Choose **Copy code** in Triune. Sign in to ChatGPT and enter the one-time code in the browser. |
| Claude | Sign in to Claude in the browser. Copy the returned code into **Code from Claude** in Triune and choose **Submit code**. |

Wait for Triune to verify the sign-in.
If the link never appears, choose **Show terminal** to inspect the same attempt.
In the account dialog, choose **Cancel** to dismiss sign-in or **Retry** after an interruption.
In **Settings → Harnesses** or **New Chat** setup, choose **Cancel** to stop the attempt and retry from setup.
The **Back** arrow at the top of **+ Add harness** returns to the filtered harness list.

## Driving it with the repro environment

Preconditions: use a matching built SPA with two synthetic personal Linux hosts advertising `harness_accounts: true`, no managed sandbox provider and a configured `codex-native` or `claude-native` harness.
Use disposable profile directories and simulated login and provider responses for host or runner checks.

The browser contract lives in `tests/browser_ui/chat/test_account_profiles.py`.
Exercise both composers at desktop and phone widths.
On desktop, switch between accounts with different catalogs and verify the model list updates in place.
On phones, check **Back**, selection and focus restoration separately.
Run it against an existing matching build with `heavy-job -- .venv/bin/python -m pytest -q --browser-ui-skip-build tests/browser_ui/chat/test_account_profiles.py`.
A browser run with mocked API responses establishes how the UI handles the contract.
Use the following checks for any journey or process boundary the browser case leaves open.

| Check | Action and evidence |
| --- | --- |
| Phone sign-in | Use simulated prompts and intercepted links as in `tests/browser_ui/chat/test_mobile_harness_login.py`. Check that the controls fit, Cancel disconnects Codex and only Submit code sends the pasted Claude code. |
| Retry | Cancel during setup from New Chat, Harnesses and + Add harness. Start again and verify that a late response from the first attempt cannot complete the second. |
| Account rows | Check desktop and phone with matching account names. Distinguish rows by harness. Verify rows carry no machine names and show status without button styling. |
| Accessible names | Check **Preferred for new chats on every machine**, **Actions for** and **Sign in to** identify the account. |
| Sign-out scope | Link Work on Desk and Lab. On Desk’s tab, cancel, then confirm. Check the CLI warning for the original login only. Verify Lab’s tab still shows Signed in and the star remains selected. |
| Independent status | Keep a named profile signed in while the original login needs credentials. Check both statuses and verify the harness card stays visible. |
| Stale selection | Change a binding while an action is open. Verify the action cannot target the replacement profile. |
| First sign-in | Try both setup dialogs with a simulated terminal. Confirm interruption leaves no new identity. Verify the name after successful readiness. |
| Machine login | Rename the machine login. Check both pickers and Usage use the saved name and session creation omits the profile ID. |
| Manage profiles | Add a named profile and sign in with a fixture. Unlink it before choosing Remove. Verify that only the target host retires that profile and deletes its local sign-in. |
| Explicit links | Link two different profile IDs to one identity. Leave another profile with the same name unlinked. Verify each machine selects its linked ID. |
| Preference | Star an identity in one browser. In a second browser with an older local preference, verify the same user sees the server star. Clear it and verify new drafts use their machine login in both browsers. |
| Offline machines | Set each linked host offline with `harness_accounts: false`. Verify identities can still be renamed and local sign-in actions are unavailable. |
| Missing host | Remove the last linked machine from the inventory. Check **Accounts from removed machines** can remove the identity without contacting a machine. |
| Unlink | Unlink one machine and check that its profile remains usable. Unlink the last machine and check that the identity disappears. |
| Host eligibility | Check that only capable personal Linux hosts offer local profile actions. Try a legacy host, an unsupported platform and a managed sandbox. |
| Launch and scope | Choose a named profile in Account and send once without files and once in a new chat with an attachment. Check the ID in JSON and multipart creation respectively. Change machine or harness in a draft and confirm the previous target's ID is cleared. Start a chat with the machine login and check that creation omits the ID. |
| Switch and continue | Switch an idle chat in the model/harness picker and send a follow-up. Verify the selected provider login receives committed context and the chat ID, workspace, transcript, and `@` history stay intact. Switch back to the machine login using Usage and repeat. |
| Switch harness | Move an idle Claude chat to a Codex account and back. Check that a Manual chat asks first, that Plan becomes Read Only without asking, that a refused consent changes nothing, and that each side knows every earlier message. |
| Profile isolation | Use distinct synthetic sign-in markers for the machine login and two named profiles. Confirm each launch uses its selected login and no marker is copied between profiles. Repeat for both harnesses. |
| Unavailable profile | Remove the selected profile, including when it is the last named profile, or make inventory unavailable. Check that launch or continuation fails visibly and preserves the binding. When the machine is reachable, check whether Usage lets the owner select the machine login and resume. |
| Active workload | Attempt to switch during a turn, with queued work, and while an approval or question awaits a reply. Confirm the switch is blocked and the selected ID stays the same, then settle the work and retry. |
| Shared chat | Open a shared chat as a synthetic collaborator and confirm account controls are absent in the model/harness picker and Usage. Check that the collaborator cannot read or change the binding through the session API and that the owner's recorded selection remains intact. |

### API observations

| Operation | Contract |
| --- | --- |
| List identities | `GET /v1/harness-identities` returns the user's named identities with `id`, `name`, `harness`, `preferred` and `profiles` containing host and account IDs. |
| Create identity | `POST /v1/harness-identities` takes `{host_id, harness, account_id, name}` for an existing profile or machine login. |
| Link | `POST /v1/harness-identities/{id}/profiles` takes `{host_id, account_id}`. |
| Rename or prefer | `PATCH /v1/harness-identities/{id}` accepts `name`, `preferred` or both. |
| Unlink | `DELETE /v1/harness-identities/{id}/profiles/{host_id}` removes only metadata. Each metadata mutation returns the updated identity list. |
| List named profiles | `GET /v1/hosts/{host_id}/harnesses/{harness}/accounts` returns `{accounts: [{id, name, signed_in?}]}`. |
| Check login | Send a bodyless `POST /v1/hosts/{host_id}/harnesses/{harness}/accounts/{account_id}/check` and inspect `signed_in`. |
| Check the Claude machine login | `POST /v1/hosts/{host_id}/harnesses/claude-native/accounts/default/check` verifies the CLI login independently of provider readiness. |
| Add a profile | `POST /v1/hosts/{host_id}/harnesses/{harness}/accounts` accepts `{name}` and returns `201` with `{id, name}`. |
| Sign out | `POST /v1/hosts/{host_id}/harnesses/{harness}/accounts/{account_id}/logout` with `{"confirm": true}` returns `{"signed_in": false}` on success. Use `default` for the original machine login. |
| Remove a profile | `DELETE /v1/hosts/{host_id}/harnesses/{harness}/accounts/{account_id}` returns `204` after deleting the local sign-in and retiring the profile. |
| Sign in | The existing WebSocket at `/v1/hosts/{host_id}/harnesses/{slug}/login?account_id={id}` opens login for the selected profile. |
| Create a chat | JSON and multipart creation accept the optional `harness_account_id` string. |
| Read or switch a chat's account | `GET` and `PUT /v1/sessions/{id}/harness-account` use `{harness_account_id: string \| null}`. `GET` returns the selection and `PUT` accepts and returns it. `null` selects the machine login. |

## Gotchas

- The machine login has no row in the named-profile API.
- A timeout or invalid CLI response leaves Claude sign-in unverified.
- A missing or unverified machine login still permits an explicitly selected named profile to pass its own sign-in check.
- An explicit `account_id: null` links the machine login to an identity.
- A missing link blocks implicit selection, even if a local profile has the same name.
- Named profiles have 32 lowercase hexadecimal IDs and a suggested or user-entered nickname set at creation.
- The profile key is scoped to the machine and harness even when nicknames match.
- Named profile controls require an owned Linux host that advertises the capability and runs outside managed sandboxes.
- If the preferred identity has no usable local profile, check that launch stays blocked until the user chooses another account or resolves the problem.
- Existing chats keep their selected account until the owner changes it.
- The account switch can also be blocked by a chat that shares the same runner.
- The host may reject removal while the profile is in use.
