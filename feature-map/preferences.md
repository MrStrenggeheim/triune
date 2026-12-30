# Preferences and config defaults
<!-- Modified for Triune. -->

Users can save local model and harness defaults, override them for a project,
and choose how an individual session runs. Native startup arguments also come
from local configuration. Shared workspace preferences have a resolver
and an opt-in server API for durable edits and conflicts. The cloud CLI explicitly saves or imports a portable snapshot. Later edits stay
local; automatic client sync and shared/machine scope controls remain deferred.

## Sub-features

- `server-release-notice` — Open the web app with a newer stable release available, choose Later, reload, then review the release in General → Server updates.
  The [browser checks](../tests/browser_ui/chat/test_release_notice.py) cover desktop and phone.
  [Release notifications and managed updates](../docs/custom-fork.md#review-a-published-server-update) use separate permission checks.

- `default-models`: A configured harness’s settings hold its default model where supported. Explicit choices override project defaults, then the harness-specific global default.
- `subscription-identities`: The [account star](./harness-accounts.md) chooses a subscription for new chats across browsers per user and harness.
  Clearing it selects the machine login and preserves the harness and model defaults.
- `unavailable-model`: a configured model missing from the current catalog uses the harness default; project settings can explicitly select Harness default without a catalog or inherit the global choice.
- `new-chat-defaults` — Settings → General → New chats saves harness, account, model, reasoning, speed and permissions across devices.
  An explicit choice takes priority, followed by project settings, agent defaults, General, the legacy browser preference and Last used.
  Last used follows the previous harness and its starred account.
  A fixed account in General takes precedence over the star.
- `default-agent` — General identifies any legacy browser preference still in use.
  Changing a harness model preserves a legacy browser agent preference.
  The default and last-used agent belong to the signed-in user and server path.
  A confirmed single-user installation can import the previous browser choices.
  On a shared installation, switching users must never select the other user’s private agent.
- `last-used-agent`: With Last used selected, the app remembers the agent after a successful session create. A picker change or rejected create leaves the remembered agent as it was.
- `auto-title`: General → Sessions controls automatic session titles.
- `startup-destination`: Appearance → On startup defaults to Continue last session, using the saved layout owner on cold home launch; explicit links/New chat win and inaccessible owners fall back without state loss.

- `accent-surfaces`: In each mode, only Accent, Tint, Background and Contrast determine [Custom colors](../.holz/records/appearance-custom-theme-roles.json).
  The starting preset initializes the controls.
  Custom uses Muted violet’s neutral text colors as a starting point, so existing Custom text may change.
  Stock palettes keep their colors.
- `flat-transcript`: assistant prose stays unboxed, tool groups use compact disclosures and code has one technical frame.
- `usage-report`: the [full Usage report](../.holz/records/settings-usage-report.json) lives in Settings on desktop and mobile when `usage_page` is enabled.
- `conversation-usage`: the chat header shows observed provider usage independently of Notices. The composer ring owns context usage.
- `runtime-notices`: scoped provider warnings and messages use the chat header; healthy quota snapshots remain in Usage and never imply an answerable request.
- `pwa-installation`: the browser build links a standalone Triune manifest with deployment-aware identity, launch URL, scope and 192/512px icons whose URLs carry a content hash, so installed apps are offered icon changes; root and deep-link entry points share the same manifest.
- `editable-shortcuts`: the existing Keyboard shortcuts entry opens a searchable Command/Keybinding/When/Source editor with scoped overrides, conflict replacement, removal/reset and delivery limits for reserved browser keys or older native shells.

- `user-defaults`: set, list, and remove defaults on this machine; cover empty
  config, invalid keys, legacy scalar harness settings, and custom config homes.
- `project-defaults`: project YAML overrides user YAML for the model and the
  default harness; cover absent files, explicit clears, and scalar harness
  selection. Server selection and per-harness commands and arguments are read
  only from user YAML, and `config list` names any ignored project entries.
- `launch-choice`: explicit invocation choices take precedence over defaults;
  keep configured startup arguments ordered before invocation arguments.
- `inspect-host-defaults`: inspect the selected host's startup settings and
  installed plugins, including unavailable or older hosts.
- `session-choice`: choose a harness/model for a new session or change a
  supported setting in an existing session; keep the two composers distinct.
- `shared-scopes`: resolver only; requested values and their sources remain
  distinct across shared, machine, project, and session scopes.
- `shared-operations`: opt-in server API; read/save all four groups, retry an
  edit, remove a preference, inspect competing edits, and resolve them explicitly.

- `configuration-copy`: review, save, show and import model defaults, harness
  selection/arguments and launcher plugin opt-outs; preserve local-only values.
- `configuration-onboarding`: offer save/import once per interactive login
  context; declining is remembered and headless startup never prompts.

- `settings-navigation` returns to the previous settings section or workspace without losing a draft.
- `server-access` shows the sign-in mode and initial setup state to administrators.
- `customize` groups host, harness, connector, skill, plugin, vault and custom agent settings.
- `vault` stores private items and requests approval for individual uses.
- `connectors` distinguishes managed accounts from personal server addresses.

## How to get to it (user POV)

**Local CLI and files:** `triune config set --global model=<model>` or
`harness=<harness>` saves a user default. Omit `--global` to save in the current
project. Use `triune config list` to inspect the files and
`triune config unset [--global] model` to remove a value. Startup commands
and argument lists are configured in the user file's per-harness mappings;
`config list` names any project-file entries it ignores.

**Launch:** run `triune run` with an agent/default agent and optional model
or harness flags, or use a native command such as `triune codex` with
pass-through arguments. The native entry points and prerequisites are listed in
[Native harnesses](./native-harnesses.md).

**Web and desktop:** the new-session composer, in-session configuration menu,
native terminal controls, and fork dialog have separate selection paths; see
[Composer](./composer.md).
Open **Settings → Harnesses**, choose the machine’s tab, find the Claude or Codex card and choose **General** to see general settings and read-only startup configuration directly.
Under **Customize**, **Skills** and **Plugins** show [all available inventories](./native-harnesses.md) grouped by machine and harness.
Use **Filters** to narrow either list.
**Connectors** shows MCP servers for the selected machine.
The former `?tab=skills`, `?tab=plugins` and `?tab=mcps` links should preserve the machine and harness when redirecting.
Confirm that viewing inventory leaves existing permissions unchanged.
On a phone, open each page from a direct link and check the requested controls appear above the fold.
Use **Back to Settings** to return to the directory.
Choose defaults for new chats in Settings → General → New chats.
In Harnesses, open a harness’s **General** settings to change **Default model** where supported. Both apply to every machine.
The [account star](./harness-accounts.md) on a profile row changes only the preferred account for that harness.
The model selector uses the [composer’s borderless treatment](../.holz/records/harness-gallery-and-new-session-controls.json).
Open General → Sessions to change automatic titles.
Use the [harness settings browser command](./native-harnesses.md#driving-it-with-the-repro-environment) for this Settings journey.
For manual acceptance, check that the default harness selector appears only in General.
Compare the model selector with the composer at rest, hover each one and use Tab to check for visible keyboard focus.
On a phone, tap the model selector and confirm its options open.
Choose a default harness, save a supported model in its settings and open a fresh chat outside a project to check both defaults.

**PWA installation:** install from the configured home path; the explicit manifest preserves that canonical address, including `/triune` without a trailing slash.
Verify its processed identity, launch URL, scope and icon responses from home and deep chat routes with `tests/server/integration/test_base_path.py`.
Existing browser-profile identity and an installed enclosing portal may require separate manual checks; correcting Triune does not change another app's scope.

Open **Settings → Appearance** and find **Color theme** to choose a preset or edit Accent, Tint, Background and Contrast.

**Startup destination:** Settings → Appearance → On startup offers Continue last session and New chat.

**Subchat counts:** Settings → Appearance → Layout → Show subchat counts is off by default and persists on the current browser profile.
Continuation checks the saved layout owner's access before restoring it; direct routes, qualified home links and deliberate New chat navigation take precedence.
This browser preference participates in settings export/import; Reset appearance restores Continue last session without erasing saved layouts or drafts.

Open **Settings → Usage** for the full report.
The **Usage** entry follows Appearance in the General group, and the primary sidebar has no Usage item.
Legacy `/usage` links replace the current history entry with `/settings/usage`, preserving the deployment base path, query and fragment.

The chat header Usage button shows the window and percentage above one meter, or stacks two meters with the shorter window first.
It prioritizes the highest reported usage per duration and shows at most two durations.
With no usable observation it shows the gauge.
Open the chat's Usage popover to see its reported allowances and reset times before session totals.
Hover, focus or tap the information icon beside Session tokens to check whether descendants are included.
Open the composer ring for context tokens, capacity and percentage used.
Expand Token breakdown for per-model input/output/cache accounting or Observation details for provider metadata; these details start collapsed.
Unknown capacity, accounting and quotas remain unavailable; a passed reported reset never confirms recovered availability, and provider credits are not converted into USD.
Notices preserve provider messages and warnings, with UI-only Dismiss and Open Agent CLI where that action exists.
Inactive retained views pause notice/quota polling, and revoked access hides cached observations.
Conversation information retains the existing identity, session, MCP, policy and server/host version controls.

Focused coverage: `web/src/hooks/useRuntimeNotices.test.tsx`, `web/src/components/ConversationHeaderStatus.test.tsx`, `web/src/workbench/ConversationView.header.test.tsx`, `web/src/shell/ChatHeader.test.tsx` and `tests/server/test_runtime_notices.py`.
For candidate-browser acceptance, open Usage with healthy quota data and no Notices, inspect a warning without a question, switch chats and hide/reveal a pane, then open Information to verify its existing controls.
Check the same popup in a narrow dark view: its content remains opaque and sharp, with no horizontal overflow or backdrop filter on the popup surface.

**Shared operations API:** on an isolated server configured with
`shared_preferences_authority_id`, use `GET /v1/preferences/shared` and
`POST /v1/preferences/shared/operations` with the server's normal authentication.
The [API guide](../docs/shared-preferences-api.md) covers requests, conflict
resolution, identity, and limits. These endpoints do not adopt preferences into
launchers or turn on sync. Embedded apps opt in with `create_app(preference_store=...)`;
omitting an auth provider uses the reserved `local` user namespace.

**Cloud configuration CLI:** `triune config cloud --server URL show`, `save`,
`import`, and `onboard`. Save/import show a preview and require confirmation
(`--yes` accepts explicitly). A launcher can supply `--plugin-opt-outs PATH`
before the subcommand to include its existing JSON preferences. `onboard` is an
interactive launcher hook; self-hosted startup does not invoke it automatically. See the
[configuration guide](../docs/cloud-configuration.md). Automatic prompting and
plugin management by an external launcher require a separate integration.

**Shared scope controls:** the CLI and UI do not yet offer automatic following,
saving machine overrides, removing a machine override,
resolving conflicts, or continuing with temporary defaults. The API above can
save shared defaults and resolve conflicts. Add CLI/UI routes and their journey
tests here as those controls are implemented.

## Driving it with the repro environment

Preconditions: use an isolated config home and project; never edit your usual
config to verify this recipe. The CLI subprocess tests below own their
environment and use a local mock model where needed. They need no browser or
shared repro instance. For the linked browser/native recipes, follow their
`verify-env` and harness prerequisites.

- Startup choice, explicit destinations, retained layout and draft, export and appearance reset: `tests/browser_ui/chat/test_iteration6.py::test_startup_restores_owner_and_respects_explicit_destinations`.
- Missing-owner fallback: `tests/browser_ui/chat/test_iteration6.py::test_startup_missing_owner_falls_back_without_erasing_layout`; hook and settings import semantics: `web/src/workbench/useStartupConversation.test.tsx` and `web/src/lib/settingsPortability.test.ts`.
- With a matching build, save an owner layout and reopen plain home to check that owner returns.
  Choose New chat or an explicit link and expect that destination instead.
- In Theme settings, change Accent, Tint and Background separately and inspect the active controls, passive chrome and canvas in a chat. Repeat in Light and Dark, reload to check the saved colors, and choose a stock preset to check its original palette.
- Move Contrast from 50 to both ends of its range and check that text remains readable while surface separation, borders and existing shadows change with fixed geometry.
- Run the [Custom theme browser scenario](../.holz/records/render-appearance-custom-theme-roles.json) against the freshly built SPA.
- In Light and Dark, match all four Muted violet settings from GitHub and from Muted violet itself.
  Compare the sidebar, app bar and keyboard focus with the preset while Custom stays selected.
  At Contrast 51, verify identical Custom text, surfaces and focus colors across both starting presets after reload.
  Return to 50 and verify exact Muted violet colors.
- Check the [Inbox and selection background decision](../.holz/records/inbox-and-selection-background.json) on desktop and phone in Light and Dark.
  Expand and collapse an Inbox card, select text in a file viewer, then select a chat reply and open **Send to…**.
  Change only Custom Tint and repeat.
  The application bar should change color while the cards, toolbar and destination picker keep their fills.
  Run the [focused browser scenario](../.holz/records/render-inbox-and-selection-background.json) against the freshly built SPA.
- Browser theme-color follows resolved application-bar paint: `web/src/components/theme/ThemeProvider.test.tsx`; browser/native chrome appearance requires separate device acceptance.

**Local defaults and launch (own environment):**

```sh
uv run --no-sync pytest tests/e2e/triune/test_config_defaults_e2e.py --reruns 0 -q
```

This verifies config write/list/unset across processes, rejection of an unknown
key without persisting it, and a default-agent launch with a mock reply.

**Project and invocation compatibility (component tests):**

```sh
uv run --no-sync pytest tests/test_config.py tests/test_harness_startup_config.py \
  tests/cli/test_cli.py --reruns 0 -q
```

- `user-defaults`, `project-defaults`: the config loader tests cover file
  precedence and clears; CLI tests cover writes, removal, inspection, and scalar
  harness migration. Removing a project value allows the user default to apply.
  The adopted-preference matrix also covers aliases such as `claude` for
  `claude-sdk`: project per-harness entries never replace user arguments,
  and a session choice can still override.
- `launch-choice`: CLI dispatch tests check explicit choices and Pi argument
  ordering. The native startup tests check Claude/Codex pass-through arguments
  remain unmerged until the runner, so the configured base is applied once.
  These are component checks, not real vendor-terminal launches.
- `inspect-host-defaults`, `session-choice`: use the linked Native harnesses and
  Composer recipes for the actual settings, terminal, new-session, in-session,
  fork, and mobile surfaces. Their results do not establish shared-preference
  persistence or isolation across machines.

**Configuration copy (own environment, real CLI and HTTP server):**

```sh
uv run --no-sync pytest tests/e2e/triune/test_shared_preferences_e2e.py \
  -k configuration --reruns 0 -q
uv run --no-sync pytest tests/test_configuration_profile.py \
  tests/server/test_preference_requests.py --reruns 0 -q
```

The process journey saves from one isolated home, imports into another, restarts
the server and imports a later revision. Check that host commands and credentials
remain local, ordered arguments and opt-outs copy, backups exist, and local edits
do not follow automatically. The component matrix covers decline, malformed
files, stale cloud/login/local previews, write failure recovery, harness aliases,
one-time prompts and noninteractive no-network startup. Managed authentication,
external launcher startup and plugin housekeeping require that launcher's
integration recipe.

For a human check, use temporary homes and `TRIUNE_CONFIG_HOME` directories
against an isolated enabled server. Strip ambient `TRIUNE_*` and `DATABRICKS_*`
settings and use a private harness temp root. Record the exact source revision,
interpreter, server identity/auth mode and database; use synthetic settings.

- Save a model from A, decline import in B and confirm B's bytes, mtime and mode
  are unchanged with no backups. Accept and check portable values, preserved
  local commands/credentials/host, private backups and the import receipt. Edit
  and save A again: B must stay unchanged until another explicit import. Restart
  the server on the same database and confirm `show` still returns the snapshot.
- Drive `config cloud --server URL onboard` directly in a real terminal or PTY
  with terminal stdin and stdout. Cover both import-existing and save-first
  choices with fresh login contexts. Check remembered accept/decline, silent
  repeats with zero requests (also with the server stopped), a changed login
  context prompting again, and noninteractive stdin/stdout/both doing nothing.
  Supply `--plugin-opt-outs PATH` when checking a launcher's opt-out file.
- For two-machine proof, run the server on the remote machine's loopback address
  and forward it from the laptop: `ssh -N -o ExitOnForwardFailure=yes -L
127.0.0.1:LOCAL_PORT:127.0.0.1:REMOTE_PORT USER@REMOTE` (replace placeholders).
  Use the forwarded port on the laptop and the server port remotely. Save on
  the laptop, decline/accept remotely, then repeat after a server restart and
  another laptop save. Two homes on one host are not two-machine coverage.
- Record commands, output, exit codes and before/after state; identify pasted
  terminal output separately from captured transcripts. Check `show` excludes
  credentials and commands. A missing server or failed connection should report
  the configuration/connection error without advising `triune stop`.

Direct `onboard` and SSH tunneling verify the self-hosted CLI path. They do not verify
deployed OAuth, workspace routing/identity, managed rollout gates, or automatic
launcher startup and plugin housekeeping. Record those gaps separately, along
with live conflict/rollback faults and any databases not exercised.

**Shared scopes (component coverage only):**

```sh
uv run --no-sync pytest tests/test_preferences.py tests/test_config.py --reruns 0 -q
```

The matrix checks precedence for all four groups, explicit disabled plugins
and empty argument lists, removal of overrides, and rejection of mismatched
workspace/account/machine contexts. The YAML-to-launch test checks source
explanations, project precedence, and unchanged files. No real client currently
adopts these layers. Before activation, add cross-machine, restart, conflict,
offline, native-plugin, and managed-startup journeys with explicit coverage for
each user entry point.

**Shared operations (own environment, real server processes):**

```sh
uv run --no-sync pytest tests/e2e/triune/test_shared_preferences_e2e.py --reruns 0 -q -rs
```

This drives two isolated CLI servers sharing a SQLite database through actual
HTTP requests (or another isolated backend via `TRIUNE_TEST_DB_URI`). It checks
conflicting edits, explicit resolution, retries, deletion, and persistence after
restart. Key/value and authentication matrices stay in the store and route tests.
It also walks small pages across replicas, resumes a cursor after restart,
and rejects continuation after another edit; a stable traversal has no missing
or duplicated preferences.
No services or providers are mocked; no model is called. This verifies the local
self-hosted API, not managed deployment or actual native application of preferences.
The store matrix can also run on PostgreSQL, MySQL, and CockroachDB when
`TRIUNE_TEST_DB_URI` names an isolated backend. CI's external-database lanes
run `tests/stores`; the real-process test is an explicit run on those backends:

```sh
uv run --no-sync pytest tests/stores/test_preference_store.py \
  tests/server/routes/test_preferences.py tests/test_preference_sync.py --reruns 0 -q
```

The [store matrix](../tests/stores/test_preference_store.py) covers bounded
pages, concurrent edits, limits, atomic rejection, and stable retry receipts.
The [route matrix](../tests/server/routes/test_preferences.py) covers authenticated
and no-auth embedding, identity validation, and HTTP status mapping. The
[protocol tests](../tests/test_preference_sync.py) own key/value validation.
Use the process recipe above for replica and restart transport.

For later slices, continue live verification of each newly connected path on an
isolated deployment. Record the candidate/runtime versions, configuration,
observed results, any mocked services, and remaining entry-point gaps.

- Real chat accent and flat rendering across desktop light and phone dark: `tests/e2e_ui/chat/test_accent_flat_chat.py::test_chat_uses_selected_accent_and_flat_surfaces`.

- Global agent setting and project precedence: `tests/e2e_ui/sessions/test_global_agent_default.py::test_global_agent_default_yields_to_project`; explicit choices and unavailable defaults are covered by `web/src/shell/NewChatDialog.projectPrefill.test.tsx`.

### Settings navigation

Start with an unsent chat draft and open **Settings** from the sidebar.
Check the [Settings navigation decision](../.holz/records/external-settings-back.json) at both widths.
Use `tests/browser_ui/chat/test_unified_workspace.py::test_settings_back_preserves_focused_view_and_draft` for the return path and `tests/browser_ui/chat/test_harness_settings_journeys.py::test_phone_settings_deep_link_opens_detail` for phone links.

| Entry | Expected result |
| --- | --- |
| Phone, `/settings` | Only the section list appears. Scroll down and choose a section. |
| Phone, section | One header and the selected page replace the list. Use **Back to Settings** to return to the same list position. |
| Phone, direct link | Open `/settings/accounts?host=one#profiles` and verify the redirect to `/settings/harnesses?host=one#profiles` retains the query and fragment and offers **Back to Settings**. |
| Phone, browser history | From the list open **Appearance**. Browser Back restores the list and Forward reopens Appearance. |
| Desktop, directory | From **General**, open **Appearance**, scroll and reselect it to return to its heading without moving the directory. |
| Desktop, browser history | Scroll again, select **General** and use browser Back and Forward to [restore each visit’s position](../.holz/records/check-settings-controls.json). |

Leave Settings using the [workspace Back control](./unified-workspace.md) and check that the draft survives.

### Server access

Check the General group in the Settings directory for **Triune account** when the server supports sign-in.
Native clients with a server picker also show **Switch server** there.
An ordinary user should see neither the Admin heading nor its management links.
Eligible administrators retain their Members, Policies and Sharing controls.

On desktop or mobile, open **Settings → General → Server access** as an administrator.
Check the sign-in mode and first administrator setup status.
The section is read-only and hidden from other users.

| Server mode | First administrator | Links |
| --- | --- | --- |
| Built-in accounts | First-run setup opens before Settings when pending | Manage members, My account |
| Single sign-on (OIDC) | No built-in setup | View members, My account |
| External header authentication | No built-in setup | None |
| Single user | No built-in setup | None |

Open the member link to check that only built-in accounts offer member changes.
Open **My account** to see your sign-in details.
If the server information request fails, the section reports that information is unavailable.

### Customize

Open Settings on a phone and desktop.
Verify Customize lists Hosts, Harnesses, Connectors, Skills, Plugins, Vault and Custom agents in that order.
Check the selected machine, harness and access restrictions in `tests/browser_ui/chat/test_harness_settings_journeys.py::test_customize_inventory_preserves_machine_harness_and_access`.
Fresh servers enable harness setup and custom agents by default.
Installing a harness still requires confirmation and account access still requires authorization.
With `TRIUNE_FEATURES=-harness_install,-custom_agents_settings_ui`, verify the installer and Custom agents are unavailable while the other pages remain accessible.

### Vault

Open Settings → Customize → Vault on desktop and phone using an isolated test account.
Use synthetic passwords and API keys only.
Create a password of at least 15 characters and add a login and an API key.
Confirm search finds names and usernames without matching secret values or notes.
Check that saved values stay masked until revealed.
Switch between Vault and a private chat without a second password prompt.
Check that a reload, transport reconnect, sign-out or manual lock requires another unlock.
Use Vault options to change the password and download an encrypted backup.
Restore the backup with the password used to create it on an account without a vault.
For an existing vault, verify that restore requires both passwords, explicitly replaces private items and keeps the current password.
Confirm that the private backup excludes connector accounts.
Delete an item and confirm its removal after unlocking again.
Keep screenshots, analytics, traces and logs free of credentials.

#### Use a login in chat

Save a test login with its HTTPS address and open a private chat.
Ask the agent to read the authenticated field from the saved site.
Check that the approval appears above the composer without a reload, including after switching tabs and returning.
Verify the destination, action and returned fields before approving.
For a JSON authentication check, confirm that **Visible in chat** lists both HTTP status and `authenticated`.
HTTP status alone cannot confirm the value of a response field.
Deny the first request and check that the destination receives nothing.
Approve a new request and verify that the agent receives only the selected result.
Confirm the request cannot run twice and a login for another origin cannot be used.
Repeat on a phone and after a reload.
Credentials stay out of chat messages, shell arguments and activity logs.

#### Website sign-in

Save a disposable login with the full HTTPS sign-in page, including its path on port 443.
Open the login, choose Sign in and verify the account and destination before approving.
Cancel once and verify that no credentials are sent.
Check that a saved API key or a login without a valid website never offers sign-in.
Only approve sending the login to the isolated VPS browser for the displayed account and page.
Check the result in the private browser.
Use manual sign-in for sites that require JavaScript, a one-time code field or another password form.
A submission cannot establish whether a website accepted the login.
Click Close browser to end the session.
When the server cannot provide an isolated browser, confirm that manual copy stays available and no credentials leave Vault.
Inspect Recent activity for the encrypted sign-in request and destination.
Website sign-in grants no chat, agent or scheduled task access.

### Connectors

Open Settings → Connectors on desktop or mobile, even on a server without managed services.
On servers with encrypted account storage, verify a custom HTTPS token is bound to the confirmed destination.
Check that only approved chats and tools can use it and that revocation stops future calls.
Open Add and search for an official provider or choose a custom HTTPS MCP server.
Check that each official provider has its icon beside its name on light and dark backgrounds.
An unrecognized custom address shows a plug.
Check that the same managed service has the same icon in Settings and the new chat picker.
Check the provider's authentication instructions before saving.
Reopen Settings and confirm the saved entry survives a reload.
Change a custom endpoint and remove the entry when finished.
Check that a URL containing credentials or a query cannot be saved.

On a server with managed services, test tool discovery separately.
Choose an available service under MCPs in a new chat.
Verify the tools in the launched session before relying on them.

In an editable session, open Agent info → Manage MCP servers and choose a saved connector under custom servers.
Review its endpoint, supply any required headers, save and restart the session.
Editing or deleting a saved entry leaves existing session copies unchanged.
Native sessions can also select saved public HTTPS endpoints from MCPs or Manage MCP servers.
Verify that a personal entry shows the correct host and stays off in the next new chat.
Choose only trusted endpoints, since all their discoverable tools are available to the chat.
Personal selections send no account credentials and stop working after the address changes or the entry is deleted.
For providers requiring sign-in, use a managed service.
In Codex, request an operation by name and confirm the selected tool is found even when its schema is deferred.

## Gotchas

- The older per-setting operations API needs receipt retention/compaction and bounded
  account-deletion batches. At 10,000 consumed operations, new edits and conflict
  resolutions stop permanently; reads and identical retries still work. The
  configuration snapshot uses one bounded row and has no receipt history.
- Requests have bounded bodies and worker admission. Managed rollout and task
  ownership still require deployment wiring; the self-hosted process recipe does not
  validate managed authentication or MySQL concurrency.
- Managed deployment, Universe wiring, Arclet startup, automatic outbox/reconnect,
  and native plugin isolation remain unverified follow-ups.
- `--global` means this machine's user YAML, not a shared workspace write.
  Reading or editing YAML does not opt into shared preferences.
- `config list` displays user and project defaults under their file paths;
  seeing both rows does not mean both values are active.
- Server-stored project defaults used by the new-session composer are separate
  from local `.triune/config.yaml`. The stubbed browser requests in
  `tests/e2e_ui/start_session/test_project_config_prefill.py` exercise the former,
  not reading host YAML or syncing workspace preferences. The model and effort
  defaults are `project-session-defaults` in [the composer map](./composer.md).
- A missing setting, an explicit project clear, an empty argument list, and a
  disabled plugin have different meanings. A project harness, scalar or
  `default`, only selects the default; per-harness fields stay user-owned.
- Startup commands and credentials stay local. Selecting a harness or copying
  its arguments does not install the binary or make referenced paths available.
- Read-only plugin inventory is not proof that enable/disable preferences can
  be applied independently in concurrent workspaces. Session import review is
  also separate from the future preference-import flow.
- Resolver tests and feature-map contract checks do not prove browser behavior,
  native policy enforcement, remote provisioning, or sync convergence.

- Snapshot import replaces the included portable settings; missing model/default
  values clear those settings. An absent plugin block leaves opt-outs unchanged.
  Launcher `disable_all` freezes automatic management; it does not disable all
  installed plugins.
- Arguments copy verbatim: review them for credentials and machine-specific paths.
  File writes are individually atomic with backups and best-effort rollback.
  Concurrent external config writers and process death between two files are not
  a cross-file transaction; stop other configuration edits while importing.
- On Unix, the pinned FileLock leaves an empty `config.yaml.import.lock` after
  release. Its presence does not mean an import is still running. Leave it in
  place so concurrent import processes coordinate on the same lock file.
