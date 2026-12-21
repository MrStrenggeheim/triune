# Harness accounts

Triune supports manual selection of several native CLI login profiles per harness on a capable personal Linux host outside managed sandboxes.
Choose a profile for a new Codex or Claude chat or switch an idle chat for its next turn.
On the next turn, Triune replays committed conversation context to the provider under the newly selected login, including when switching back to Default.
The chat keeps its workspace, transcript, and history available through `@`.
See the [owner-approved interaction](../.holz/records/harness-account-selection.json) for the scope of the picker and Usage controls.

## Sub-features

- `manage-profiles` adds a named profile, opens its sign-in terminal, or deletes its local sign-in and retires the profile.
- `prefer-profile` stars the account used initially for new chats in this browser, scoped to the Triune server, user, host, and harness.
- `pick-at-launch` selects Default or a named profile through Account in the existing model/harness picker.
- `switch-between-turns` selects Default or a named profile through the model/harness picker or the Usage shortcut after chat activity ends.
- `profile-unavailable` handles failed inventory requests, disconnected machines, and profiles removed after selection.
- `profile-isolation` gives Default and each named profile a separate login and never copies credentials between profiles.
- `shared-chat` restricts account access and changes to the chat owner.

## How to get to it (user POV)

- To prepare a profile, open Settings → Harnesses, choose the personal machine, then open Codex or Claude and go to **Settings** → **Accounts**.
- To change the initial account for new chats on this target, star Default or a named profile in **Accounts**.
- To start a chat, select the machine and native harness in the new-chat composer, then open the model/harness picker and choose **Account** to override the preference for that chat.
- To switch an existing chat, settle all activity and use **Account** in the model/harness picker or in **Usage** in the chat header.

Both model/harness pickers show one `Account: <name>` row above the models wherever account controls are eligible.
The row opens account choices when there are multiple choices and switching is allowed.
Like Git commit selection, it opens a separate flyout to the left on desktop and leaves the model rows stationary.
On phones, it opens an account page inside the menu, with **Back** to return to the models without changing the account.
Selecting an account updates the name and closes the account submenu while the model/harness picker stays open and usable.
Selection and **Back** both restore focus to the Account row.

An eligible chat is unarchived, with a ready workspace and no active turn, startup, background work, pending terminal operation, queued input, approval, or question.

## Driving it with the repro environment

Use a matching built SPA with a synthetic personal Linux host that advertises `harness_accounts: true`, has no managed sandbox provider, and has a configured `codex-native` or `claude-native` harness.
Use disposable profile directories and simulated login and provider responses for host or runner checks.

The browser contract lives in `tests/browser_ui/chat/test_account_profiles.py`.
Use `new-chat-landing-accounts-trigger` and `chat-accounts-trigger` in the same scenario at desktop and phone widths.
Check the flyout position and unchanged model row positions on desktop, then check **Back** and focus restoration on the phone account page.
On both, verify selection updates the Account row, restores its focus, and leaves the model controls usable.
Run it against an existing matching build with `heavy-job -- .venv/bin/python -m pytest -q --browser-ui-skip-build tests/browser_ui/chat/test_account_profiles.py`.
A browser run with mocked API responses establishes how the UI handles the contract.
Use the following checks for any journey or process boundary the browser case leaves open.

| Check | Action and evidence |
| --- | --- |
| Manage profiles | Add a named profile and sign in with a fixture. Remove it and verify that the host deletes its local sign-in, retires the profile, and leaves Default and sibling profiles usable. |
| Star preference | Star a named profile and reopen a draft for the same target. Check isolation across browser profiles, servers, users, hosts, and harnesses. Star Default to reset the preference. |
| Host eligibility | Check that a capable personal Linux host shows account controls. Use a legacy host, an unsupported platform, or a managed sandbox fixture to check that the controls are unavailable. |
| Launch and scope | Choose a named profile in Account and send once without files and once in a new chat with an attachment. Check the ID in JSON and multipart creation respectively. Change machine or harness in a draft and confirm the previous target's ID is cleared. Start a chat with Default and check that creation omits the ID. |
| Switch and continue | Switch an idle chat in the model/harness picker and send a follow-up. Verify the selected provider login receives committed context and the chat ID, workspace, transcript, and `@` history stay intact. Switch back to Default using Usage and repeat. |
| Profile isolation | Use distinct synthetic sign-in markers for Default and two named profiles. Confirm each launch uses its selected login and no marker is copied between profiles. Repeat for both harnesses. |
| Unavailable profile | Remove the selected profile, including when it is the last named profile, or make inventory unavailable. Check that launch or continuation fails visibly and preserves the binding. When the machine is reachable, check whether Usage lets the owner select Default and resume. |
| Active workload | Attempt to switch during a turn, with queued work, and while an approval or question awaits a reply. Confirm the switch is blocked and the selected ID stays the same, then settle the work and retry. |
| Shared chat | Open a shared chat as a synthetic collaborator and confirm account controls are absent in the model/harness picker and Usage. Check that the collaborator cannot read or change the binding through the session API and that the owner's recorded selection remains intact. |

### API observations

| Operation | Contract |
| --- | --- |
| List named profiles | `GET /v1/hosts/{host_id}/harnesses/{harness}/accounts` returns `{accounts: [{id, name}]}`. |
| Add a profile | `POST /v1/hosts/{host_id}/harnesses/{harness}/accounts` accepts `{name}` and returns `201` with `{id, name}`. |
| Remove a profile | `DELETE /v1/hosts/{host_id}/harnesses/{harness}/accounts/{account_id}` returns `204` after deleting the local sign-in and retiring the profile. |
| Sign in | The existing WebSocket at `/v1/hosts/{host_id}/harnesses/{slug}/login?account_id={id}` opens login for the selected profile. |
| Create a chat | JSON and multipart creation accept the optional `harness_account_id` string. |
| Read or switch a chat's account | `GET` and `PUT /v1/sessions/{id}/harness-account` use `{harness_account_id: string \| null}`. `GET` returns the selection and `PUT` accepts and returns it. `null` selects Default. |

## Gotchas

- The implicit **Default** uses the machine's existing login for that harness and has no row in the named-profile API.
- Named profiles have 32 lowercase hexadecimal IDs and a user-entered nickname set at creation.
- The profile key is scoped to the machine and harness even when nicknames match.
- Named profile controls require an owned Linux host that advertises the capability and runs outside managed sandboxes.
- The star affects new drafts on the matching target. Existing chats keep their selected account until the owner changes it.
- The account switch can also be blocked by a chat that shares the same runner.
- The host may reject removal while the profile is in use.
