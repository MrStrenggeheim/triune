# Triune product guide
<!-- Modified for Triune. -->

Triune is a standalone product maintained in [MrStrenggeheim/triune](https://github.com/MrStrenggeheim/triune/tree/main) on `main`.
The [upstream project](../NOTICE) and subsequent Apache-licensed changes form the inherited baseline at `4646d0bbd9492eed3bff0e95d39f8ac85d1b1eb8`.
Upstream authorship, copyright and license notices remain intact.
The owner's new work uses PolyForm Noncommercial 1.0.0; see [LICENSE](../LICENSE) and [LICENSING.md](../LICENSING.md) for the exact scope and retained Apache material.

## Run it

Follow the README for [local](../README.md#run-on-your-machine) or [remote SSH](../README.md#run-on-a-remote-server-ssh) setup, or use the existing Docker server stack.
The installer follows published releases or builds `main` when you request source.
To test a development branch, [build that checkout](../README.md#manual-installation-and-development) with its matching backend, SDKs and frontend.
Run `triune server`, `triune host` or `triune run` with the `triune` CLI.
Native harnesses need their own installation/login, `tmux` and, on Linux, `bubblewrap`.
The browser/server recipe does not need Rust, Ruby or iOS tooling.
See [contributor setup](../CONTRIBUTING.md#development-setup) when changing code.

## iPhone and iPad companion

Run the [iOS app](../web/ios/README.md#development) against a server serving the matching web client.
The app and page negotiate native controls automatically after the workspace access checks.
An older client without that bridge keeps the web controls.
The [Release server requirements](../web/ios/README.md#store-connections) still apply even when all workspace controls use the web view.
Agents continue to run on the connected host.

## Native history on restart

The [client continuity contract](session-continuity.md) separates reading a chat, preparing its runner and submitting an identified input.
Check the same [navigation, reconnect, delivery and branch examples](../shared/session-continuity.cases.json) in each client.

All registered harnesses use the [shared resume decision](../triune/harnesses/resume_policy.py) when restoring prior context.
Triune starts fresh for empty history, reuses verified state and otherwise imports the committed history within the target budget.
An adapter that cannot recover required context must report why it stopped.
Uploads and terminal registrations alone do not invalidate a checkpoint.
An edited earlier message, changed native file or unknown history requires validation or a rebuild.
Successful history reduction stays internal to the runner.
The original transcript remains available when the model receives only a portion of it.
The [resume checks](../feature-map/native-harnesses.md#verify-history-restoration) cover the fallback and its size limits.

## Custom feature map

| Area | Repository documentation |
| --- | --- |
| Finder file moves, folder destinations and uploads | [Workspace Explorer](../feature-map/workspace-explorer.md) |
| Docked views, per-chat layouts and pins | [Unified workspace](../feature-map/unified-workspace.md) |
| iPhone and iPad controls, dock splits and web fallbacks | [Mobile workspace](../feature-map/mobile-workspace.md#native-iphone-and-ipad-workspace) |
| Shareable links to previews and messages | [Short links](../feature-map/unified-workspace.md#short-links) |
| Composer workspace trigger, turn recovery and model controls | [Composer](../feature-map/composer.md) |
| Markdown editor mount lifecycle | [Markdown editor](../feature-map/markdown-editor.md) |
| Chat completion alerts, desktop lock handling and phone push | [Notifications](../feature-map/notifications.md#chat-completion-alerts) |
| Feature verification entry points | [Feature map](../feature-map/README.md) |
| Sidebar All chats search and optional archived results | [Contextual search](../feature-map/context-search.md) |
| Runner memory isolation prototype | [Disposable memory lab](../deploy/local/lab/README.md#triune-integration-acceptance) |
| Session import and verified fork replay baselines | [Session compaction](session-compaction.md) |
| Shared appearance and interaction rules | [Holz records](../.holz/records) · [Technical interactions catalog](../design-system/triune/interactions.json) |

## Configuration and updates

For managed services, `triune-ctl status` shows health and host registration.
Set `TRIUNE_PUBLIC_URL` to print the public address with the status report.
The helper omits that line by default.

### Guided personal setup

In this source revision, `triune start --server "" --access ask` offers Local, SSH and Tailscale.
For a specific choice, pass `--access local`, `--access ssh` or `--access tailscale`.
Plain `triune start` keeps the configured target and does not prompt for sharing.
The matching `scripts/install_oss.sh` accepts `--start` after installation and an optional `--access` choice.
Use a matching source revision with `--repo` until the release includes these flags.

Local access uses the printed browser link.
For SSH, supply the destination you use on your computer.
Run the printed command there and keep that terminal open.
Use a local or SSH setup for unattended launches.
Redirected output retains the server address, log path and stop command.

For Tailscale, use a fresh personal server at the root path on a private machine.
Sign in to Tailscale on both devices, enable MagicDNS and HTTPS, and allow your user to run [Serve](https://tailscale.com/docs/features/tailscale-serve).
Limit tailnet access to your own devices.
Anyone who can reach this workspace can use its files and terminal without another login.
[Certificate logs](https://tailscale.com/docs/how-to/set-up-https-certificates) include the device’s DNS name.
Triune checks the available port (443 or 8443), shows the proposed address, then waits for interactive confirmation.
It starts a foreground Serve route for this host and checks the web app and WebSocket before reporting success.
Stop the host with `triune stop` to end the route.
If a check fails, inspect `tailscale serve status` or use SSH.
For accounts or an existing deployment, see the [operator guide](../deploy/tailscale/README.md).

### Server access and speech

Administrators can inspect the [server access mode](../feature-map/preferences.md#server-access) and initial setup state under Settings → General.
Authentication mode is configured by the server operator.
The first-run screen remains restricted to an accounts installation without an administrator.
Personal account and server-switching controls appear in the General group where supported.
Only administrators see the Admin group.

All composers use [server dictation](../designs/server-dictation.md) when the server advertises it.
The local release runtime includes the speech dependencies.
Install model files separately with `scripts/fetch-dictation-models.sh` as the service user, or point the engine at configured model directories.
The default download recognizes English.
Verify both `dictation_available` and an actual spoken phrase before relying on the installation.

### Workspace features

Sidebar grouping, Usage, Canvas, Custom agents, desktop terminal splits and automatic import review are release defaults.
The [feature inventory](../triune/server/feature_flags.py) applies to both preview and packaged installs.
An explicit negative entry in `TRIUNE_FEATURES` still disables the corresponding feature.

Open [Custom agents](../feature-map/custom-agents.md) from the sidebar or Settings on a server that supports installing agents.
Use [docked views](../feature-map/unified-workspace.md) to compare conversations side by side.
Open [Canvas](../feature-map/sessions.md#how-to-get-to-it-user-pov) as a workbench tab alongside conversations and other views.
Earlier four-chat layouts were local to each browser.
Their conversations remain in the session list.

Smart Routing requires a routing backend and managed sandboxes require a configured launcher.
Check `smart_routing_enabled`, `smart_routing_sources`, `managed_sandboxes_enabled` and `sandbox_providers` in the running server's `/v1/info` for availability.

Native Auto lets the selected CLI choose a model within its own service.
It works independently of the server's Smart Routing capability.
New chats can use the Auto model reported by the selected host when there is no explicit model preference.
An explicit harness default still delegates to the CLI's normal configuration.

### December 3 workspace and delegation changes

Finder shares one search field across Find files, Changes and Search content.
An assistant answer with a captured Codex patch offers **View changes**, which opens Finder on that turn.
Finder’s **Chat** comparison covers the last 20 human prompts, grouping each prompt’s continuations and captured edits together.
Workspace Find and Replace open Finder; revealing a file follows the configured pane-placement preference.
The file header keeps the full host and path accessible, exposes save status, and preserves dirty-editor guards when reloading or switching editing surfaces.
Child activity and native wait events appear separately from the parent's work.
A runner-owned parent can finish its turn while independent children continue; their completions use durable System inputs to resume the parent.
When a native Codex child finishes after its parent has gone idle, Triune starts a follow-up turn and keeps the parent's earlier final answer in the transcript.
The transcript hides confirmed System wake receipts for successful child results, including when the child card is outside loaded history.
The durable receipt remains available by ID.

## Triune installation and updates

Switching from earlier identifiers requires a [manual cutover](managed-updater-migration.md).
Use the `triune` package, `TRIUNE_*` settings and matching Triune clients and SDKs.
Keep the default `~/.triune` state directory and Docker’s generated `.env` private.

The browser build links a Triune web app manifest with standalone display and existing brand icons.
The server rebases its identity, launch URL and scope to the configured deployment prefix, retaining the canonical home address without a trailing slash.
For `/triune`, all three manifest values are `/triune`, keeping Knowledge's `/knowledge/` outside Triune's scope.
Existing installations with another inferred identity may need reinstalling; a separately installed portal with scope `/` still overlaps applications on this origin.
The VS Code extension uses `triune.serverUrl` and `triune.open`.
Reconfigure saved settings and keybindings when switching extensions.
Docker stores database and artifact data in its existing named volumes; see the [deployment guide](../deploy/docker/README.md).

For an installer-based update, let running work finish, stop the local instance with `triune stop`, and rerun the Triune installer from the root quickstart.
For checkout-based updates, stop it and run `git pull --ff-only` on `main` from `https://github.com/MrStrenggeheim/triune.git`.
Repeat the quickstart's dependency-install and frontend-build commands, then start it again.
Upstream PyPI, Homebrew and desktop downloads do not contain Triune.
Historical design notes describe upstream proposals using Triune terminology.
Use this guide and the maintained feature recipes for current commands.

`deploy/local/` contains the original operator's VPS release-management tools.
They are not required by either quickstart and still assume that operator's systemd installation.
Portable release automation, additional platform certification and the wider productionization audit are deferred.
Local activation snapshots live session runtimes, stops the services, verifies the new release and restores those conversations instead of waiting for them to become idle.
Running tasks request continuation through the existing recovery path; unanswered questions and approvals are never automatically accepted.
Session recovery retries retain the healthy release without repeating its service restart, while code/startup failures keep the existing backup and rollback behavior.
An uncertain continuation checks the original receipt without resending the turn.
When no runner claimed recovery, a completed manual question and reply with the same response ID supersede the restart without confirming a handoff.

### Runner scope prototype

For a disposable Linux deployment with systemd 255 or later and cgroup v2, set `TRIUNE_RUNNER_SCOPE_SLICE` to a named slice and `TRIUNE_RUNNER_SCOPE_MEMORY_MAX_BYTES` to an explicit finite byte count in the host daemon's environment.
Run the host under the same user manager so it can move the host's child process into a scope in its delegated subtree.
Each launch uses direct spawn and gets a unique transient scope under the selected slice with its own `MemoryMax`.
The runner checks its cgroup before starting work and exits with a diagnostic if placement failed.
Omit both settings for ordinary startup.
See the [disposable guest acceptance checks](../deploy/local/lab/README.md#triune-integration-acceptance) for the required lifecycle and workload evidence.

### Completion Web Push

Install the `web-push` extra in the server environment, for example with `uv sync --extra web-push` in a source checkout.
Use a single server instance behind HTTPS and provision a persistent VAPID key pair through `TRIUNE_VAPID_PRIVATE_KEY` and `TRIUNE_VAPID_PUBLIC_KEY`.
Set `TRIUNE_VAPID_SUBJECT` to a contact URI for the push provider.
The public key uses the unpadded base64url encoding of the uncompressed P-256 public point.

The notification database lives beside the local chat database by default.
Set `TRIUNE_COMPLETION_NOTIFY_DB` to a persistent, writable SQLite path to override it.
Keep the database and private key with the server's private state.
The optional dependency includes a source-only package, so the binary-only published installer keeps phone push off unless the extra is provisioned separately.

### Review a published server update

When the web app opens, it asks the server about new stable Triune releases.
The server checks the public GitHub release feed and caches successful results for six hours across users and tabs.
The request sends no chat content or Triune credentials.
The app checks again every six hours and keeps working if GitHub is unreachable.
Use **Check for updates** in General settings to check sooner.
The server reuses the last result for manual checks made within two minutes of a GitHub request.

A newer stable version opens a dialog showing the installed and available versions and any published notes.
Choose **Later** to dismiss that release in this browser.
You can reopen it from **Settings → General → Server updates**.
On a standard installation, follow the release link and use the update procedure for your installation above.
Opening the dialog never installs software.

On a supported managed deployment, a signed-in administrator can choose **Update & restart** when the installer confirms the release is ready.
The browser keeps the current workspace mounted while it checks the install status.
Automatic installation requires an explicit server capability for idle-only installation.

The managed target uses the existing single-host `agent` systemd services, active release virtual environment and local SQLite database at `/home/agent/.triune/chat.db`.
Provision the matching operator checkout in `/home/agent/projects/triune`, its Python environment, runtime pins, `uv`, and working session recovery credentials.
Provision a persistent tmpfiles rule for the shared deployment lock if the host does not already create it at boot (`f /run/lock/stable-updates.lock 0644 root root -`).
Keep the existing lock inode when provisioning a running installation.
The published installer uses binary wheels and the exact versions in `deploy/local/runtime.txt`.
Install root-owned copies of `deploy/local/triune-stable-update` and `deploy/local/triune-release-control` with mode 0755 under `/usr/local/sbin`.
Install the root-owned `deploy/local/triune-release-update.service` under `/etc/systemd/system` and reload systemd.
Use `visudo` to grant the fixed command with an empty argument list:

```sudoers
agent ALL=(root) NOPASSWD: /usr/local/sbin/triune-release-control ""
```

The server probes that same command without starting the unit.
The unit holds the existing stable deployment lock through staging, activation and rollback.
The operator account downloads and previews the wheels using the local runtime pins.
A browser install requires a signed accounts or OIDC administrator session over the configured HTTPS origin.

The managed updater checks commit ancestry during discovery and before installation, even when two builds share a version number.
It reads the comparison status on page two because [GitHub includes file changes only on the first page](https://docs.github.com/en/rest/commits/commits#compare-two-commits).
This keeps large patches out of the 1 MiB response limit.

Docker, source checkouts and quickstart installations continue to use their existing update procedures.
Published installation is manual.
The unit takes an exclusive lock on the installation directory before checking inactivity and retains it through the replacement server’s health check or rollback.
Manual requests, scheduled dispatch, queue delivery, native runners and terminal connections take shared admission while they can start work.
Bound sessions, missing session metadata, unknown session status, pending user input and unfinished scheduled runs block installation.
The active server and candidate preview must both acknowledge the drain.
An interrupted published stage requires operator review before another activation.

### Verify local packages

`deploy/local/triune-custom build` starts the packaged server with an empty temporary database and verifies the initialized chat schema.
Routine checks for downloaded releases use the same isolation, including when a build is cached.
The deployment backup and rollback checks still apply.

Before deploying a schema change, run `deploy/local/triune-custom rehearse RELEASE` from the candidate checkout with the verified release directory name.
This explicit rehearsal opens the operator's `~/.triune/chat.db` read-only and uses SQLite backup to include committed data from its write-ahead log.
It runs only the candidate's database initializer on the temporary snapshot and checks the resulting schema.
Allow enough temporary storage for a database copy and migration.
The command removes the copy on normal exit, including handled failures.
It leaves the live database, release selection and running services alone.

### Publish an activated build

For locally built releases, after health checks and session recovery succeed, the updater prints the owner question to its journal and atomically records a pending decision under `~/apps/triune/publication-decisions/<release-id>.json`.
A replay for the same build preserves its recorded decision.
For builds installed from GitHub, the same success hook writes a separate receipt under `~/apps/triune/published-activations/<release-id>.json` and reports the exact tag as already published in the journal and status command.
Leave decisions pending until the owner explicitly requests publication or decline.
Do not prompt the owner when a release activates or a session starts.
On request, use `triune-custom publication-status` to verify the exact release ID and commit for `MrStrenggeheim/triune`.

| Owner decision | Maintainer command |
| --- | --- |
| Pending | `triune-custom publication-status` |
| No | `triune-custom decline <release-id>` |
| Explicit yes for this version | `triune-custom publish <release-id> --owner-approved` |

Run the helper as the local operator with GitHub CLI maintain/admin access and SSH push access to the canonical repository.
Publication takes the systemd updater's lock and checks the active pointer, activation receipt, full source commit, manifest, installed runtime inventory and three wheel hashes.
It pushes only the `triune-v<version>` tag and its reachable Git history, prepares a draft, and publishes after GitHub reports matching digests for all three wheels and `SHA256SUMS`.
GitHub also supplies its standard source archives for the tagged commit.
The local receipt stays on the deployment host.

**Downstream install contract**

- Read published releases from `github.com/MrStrenggeheim/triune` with tag `triune-v<version>`, for example `triune-v0.1.0`.
- Each version is published once: bump the version before publishing another build.
- The release body contains three lines: `Activated Triune build <version>-<first 12 hex characters of commit>`, `Commit: <40 lowercase hex characters>` and `Manifest SHA-256: <64 lowercase hex characters>`.
- The tag's peeled commit must match the full commit. The manifest hash identifies the producer's private build record.
- Exactly three nonempty wheel assets use `<distribution>-<version>-py3-none-any.whl`, each at most 128 MiB. The distributions are `triune`, `triune_client` and `triune_ui_sdk`.
- The fourth asset, `SHA256SUMS`, contains exactly three ASCII lines sorted by wheel basename. Each line contains a lowercase 64-character SHA-256, two spaces, the basename and a terminating LF.
- Verify GitHub's `sha256:<hex>` asset digest for all four downloads and each wheel digest from `SHA256SUMS`. The installer must resolve its own runtime dependencies.

Retry the same approved command after a connection failure, including a lost reply after publishing.
The helper reuses matching assets and verifies an existing publication.
A conflicting tag, release, unexpected asset or absent remote digest requires maintainer inspection before retrying.
If activation has advanced, ask about the new release.
The service journal and status command surface the question; a timer cannot answer it.

The published release unit invokes the root-owned `/usr/local/sbin/triune-stable-update`.
Follow the [managed updater checks](managed-updater-migration.md#managed-updater-checks) before an authorized rollout.

### VPS storage maintenance

The operator reviews disk use after successful activation and when closing a development task.
The updater creates rollback snapshots and previews retention after successful activation.
Automatic pruning requires explicit administrator opt-in after the installed updater passes rollout verification.

- **Installed releases.** Keep only the targets of `current`, `previous` (the rollback build) and `pending` under `~/apps/triune/releases/`.
  Also keep unverified builds, builds completed after `current`, owner pins and any build still used by a service, child process or session recovery.
  Superseded builds are removed; publication decisions do not keep them, because only the active release can be published.
  Recheck links, process paths, open files and active builds under the deployment lock before removing an older release.
  Revisit skipped releases after their last consumer exits.
- **Activation snapshots.** Each successful backup under `~/apps/triune/backups/` includes a point-in-time copy of chat history.
  Keep the latest three complete snapshots and the newest complete snapshot from each of the preceding four UTC calendar weeks.
  Preserve snapshots needed for rollback, recovery or unique history outside that window.
  Verify a restorable retained copy and obtain the owner's decision on historical coverage before deleting any snapshot.
  Use the [retention dry run](managed-updater-migration.md#retention-dry-run) to review keep and removal-candidate reasons from an explicit inventory.
- **Worktrees.** At task close, inspect `git worktree list --porcelain`, local changes, untracked and ignored files, commit reachability and active users of the path.
  Preserve unique commits, patches and task evidence in their owning project before retiring a checkout.
  Remove clean, released worktrees with `git worktree remove` and leave dirty or referenced trees for their owner.
- **Test scratch.** After the probe process exits, retain its results and logs in the task's artifact directory and remove its generated test home or preview database.
  Recheck process references before clearing interrupted runs.

Measure free space with `df -h /` before and after cleanup.
Hard links shared by installations, worktrees and dependency caches can make separate `du` totals exceed the space recovered.

### VPS operating-system security upgrades

`deploy/local/security_upgrade_window.py` implements the operator's 72-hour deferral window for OS security upgrades.
Use the [VPS security-upgrade rollout](vps-security-upgrade-rollout.md) for preflight, installation and rollback.
The wrapper runs the Triune activity probe as `agent` using the active release environment and leaves upgrade execution to apt.
The first verified active-session deferral starts the clock in `/var/lib/triune-security-upgrade/first-deferral`.
The existing 15-minute retry schedule applies while the probe defers maintenance.
The marker resets when apt returns success and its unattended-upgrade stamp advances.
An unreachable server or invalid activity response defers the upgrade.
This policy applies to the apt service on the operator VPS.

### Stop local installations

`triune stop` targets the current state directory’s host daemons and its verified local server.
`triune stop --all` lists verified Triune processes for the current user with their state directories and asks for confirmation.
For processes managed by systemd, Triune prints the matching `systemctl` command and leaves them running.

## Development

### Client compatibility

Maintain compatibility for supported Triune applications, the command line and the [published SDK interfaces](../sdks/README.md).
Check session creation, submitted messages and files, streaming, errors and recovery through those clients when changing the server.
Keep existing client versions working through their supported upgrade window.
An internal HTTP endpoint or stream event does not acquire a public compatibility guarantee because a Triune client uses it.
Coordinate internal changes with client updates and preserve separately documented public contracts.

### Contribution workflow

Keep feature behavior, shared UI rules and setup instructions in this repository.
Record tasks in Triune's GitHub issues or the operator's supplied checklist; personal agent instructions and private KBs are optional.
Before submitting a change, run the relevant existing checks and the required Git hooks.

## Durable inputs and interactive outputs

Unread native follow-ups share one hint below the working indicator and return to ordinary transcript order on exact consumption receipts.
Permission controls retain their selected mode label; only a running Codex turn adds a short next-turn note in hover and menu guidance.
The Goal control follows Plan in the attention shelf, and an active goal keeps that shelf available.
Tool readers cap input/output boxes at 320px or the smaller owning-view allowance, retaining expansion and full copying across updates.
Notification feed descriptions expand from two lines; preview footers follow Comfortable/Compact density, and dedicated previews reuse one type-aware header.
The packaged runtime tool catalog centralizes selection guidance, actual availability and filesystem-scope distinctions across supported harness delivery channels.
Native input and upload receipts retain observed identities and turn ownership; child execution metadata comes only from actual native records.

Composer drafts retain their text, attached bytes and captured context across reloads in viewer-scoped browser storage.
Recalling a queued draft restores its uploaded files and preserves an occupied composer.
Triune stores [accepted follow-ups](session-continuity.md#queued-follow-ups) on the server so they can run with all browsers closed.
Before acceptance the browser keeps a scoped recovery copy when storage is available.
Older servers without durable queue support still require a running client for queued delivery.
On reconnect, Triune waits for outstanding questions, approvals and machine switches to settle before replaying missing inputs.
You can still answer a question or send a new message when the chat allows it.

Uploaded HTML can render inline with an explicit `triune-artifact` code fence containing `{"file_id":"uploaded-id","title":"Optional title"}`.
The private preview accepts inline SVG and Vega-Lite data graphics directly in assistant Markdown.
See the [inline figure contract](../feature-map/artifacts.md#inline-figures-private-preview).
Codex receives uploaded text files inline. Its identified composer echo restores the original file cards and typed prose for chat history.
The isolated viewer supports local interactions and bounded state while preserving the [original artifact for source, copy and download](../feature-map/artifacts.md#original-source-and-downloads).
Its More menu opens a Triune view tab or an isolated new window.
The first-party artifact kit supplies Appearance-aware native controls without external CDNs.
Native checkbox, mixed-state checkbox, range and progress controls retain their form behavior and restored state.
Its versioned assets and manifest ship beneath `artifacts/kit/`; see the [artifact feature map](../feature-map/artifacts.md).
Inline HTML scrolls when it reaches 60% of the visible owning view.
Inline Mermaid diagrams fit the chat width and that same height cap, with borderless frames and overlay actions.
Select diagram labels directly in chat or expand the diagram in a quick preview for zoom and fit controls.
Standalone file, editor and expanded previews retain their own scroll area without that cap.

The packaged UI capability catalog and `sys_ui_capabilities` describe available rendering formats, tools, scopes and fallbacks.
Harness adapters deliver product guidance through their supported startup/discovery channels while preserving author configuration.
Mermaid diagrams use one shared Appearance-aware theme and retain source, expansion and download controls.
Native shapes, depth washes, contrasting labels and contextual label backings carry through SVG export.

## File editing and navigation

An assistant can present either a workspace path or an uploaded chat file as a Markdown chip or a native `triune-file` card in the final answer.
Both formats mark chat uploads with a paperclip after the label.
Hover or focus the file to see its source chat or workspace location.
Choose **Copy link** from an attachment chip or card to open the saved file from another chat or browser tab.
The link retains the source chat's access requirements.
Clicking the filename opens the shared file viewer according to the user's placement setting.
Workspace files show the host and path. Read-only chat files show the chat name and filename.
Clicking a chat image or video opens the same gallery for that chat’s media.
Images fit the whole stage and can pan clear of its controls when zoomed.
The filmstrip shows still frames for videos, which play with their native controls when opened.
Each file offers one download action. The video player handles workspace recordings and their optional chapter annotations.
Settings → Appearance → Layout → **Open new views** controls placement for implicit file and tool opens. Beside uses a neighboring pane or creates one right split.
File headers keep one copyable Host/path, Comments, Diff and the three-dot menu; comments ownership is chosen inside the comments sidebar.
The file diff places its layout toggle at the right of the Git/Chat comparison row when the pane supports side-by-side viewing.
Notification and workspace-picker density follows Appearance, and notifications can hide read entries while preserving active Undo actions.
The composer counts active agents and pending decisions separately. Failed dispatches use the [notification feed](../feature-map/notifications.md), and their shelf rows clear on confirmed delivery to the parent.
The new-session workspace picker exposes worktree selection and creation in its Git-only panel.
Finder offers **Find files**, **Changes** and **Search content** in one mode switch.
Changes restores the pane’s comparison and opens changed files in its diff.
The Git and Chat comparison rows apply Uncommitted and Last 20 turns. Their chevrons open revision or human-prompt choices.
The [Latest commit target](../feature-map/workspace-diffs.md) follows repository HEAD while a range keeps its selected base SHA.
Switching modes preserves the folder, query and filters.
Refreshing a content search preserves excluded matches for replacement.
Find and Replace share an input clear button that refocuses its own field.
Finder Content mode supports inline preview, apply and undo.
Linked GitHub pull requests support older `gh` versions without optional summary fields or `--slurp`.
See the unified-workspace feature map for source mappings and desktop/mobile acceptance checks.

## Performance and retained views

### Conversation ownership and negotiated recovery

Claude's display hook and saved transcript use independent message IDs.
When a complete preview uniquely matches the saved assistant output, its hook ID travels with the saved row so the browser can retire that exact preview.

A visible chat that still shows activity checks session status when transcript replay completes and every 60 seconds while it still appears busy.
The workspace declares the union of visible conversation IDs after a layout commit.
Each tab holds one membership per authorized visible conversation; moving a pane preserves its membership and reader state.
Chat controls target their conversation's registry entry, and subchats filter inherited history before the shared row projection.

Servers with the SQLite change journal advertise feed version 2.
Set `TRIUNE_TRANSCRIPT_FEED=canary` for per-browser opt-in, `2` for a negotiated default, or `1` for compatibility mode.
During a canary, `localStorage.setItem("triune:transcript-feed", "2")` before connecting enrolls the browser.
Set `TRIUNE_TRANSCRIPT_CANARY_CHAT` to enroll tabs opened directly on one named conversation.
The previous client and SSE paths remain available to compatible clients.

The versioned feed sends the initial window once, applies contiguous journal revisions for appends and amendments, and fences retired memberships by subscription ID.
A slow referenced tool result can hydrate separately from its ordered header.
Codex MCP calls retain stable call and result identities; shell inventory publishes independently of chat previews.
The local journal is additive and its changes commit with their corresponding item mutations.
Identified browser commands have workspace-, conversation- and actor-scoped receipts.
A repeated request returns its accepted result; an ambiguous downstream outcome requires reconciliation.
Once an enrolled run qualifies, a release-specific mode file can enable feed 2 on subsequent handshakes without restarting sessions.

An optional timed observation run requires both `TRIUNE_STREAM_OBSERVE_UNTIL_MS` (UTC epoch milliseconds) and `TRIUNE_STREAM_OBSERVE_DIR` (private directory).
Expiry stops new collection automatically.
Browser receipts contain digest IDs, stages, positions, revisions and viewport order; the server batches physical write measurements outside the critical section.
Use synthetic content for screenshot checks.


Views retain drafts, buffers, undo state and terminal lifecycles while inactive presentation and view-owned polling pause.
Hidden chat memberships detach without discarding retained state and reconcile missed items when shown again.
On servers advertising `transcript_stream:1`, one updates WebSocket per browser tab carries list watches, independently authorized transcript memberships and presence.
Visible multiplex memberships survive window blur; hidden view leases detach, while legacy SSE retains origin-slot and focus arbitration.
The server produces structured events once for WebSocket and SSE adapters, and the browser parses WebSocket events without converting them back into SSE bytes.
Membership queues bound events, serialized bytes and residence time; physical writes have a deadline, and expensive authorization or list reads run outside the physical writer.
Each membership reuses a passed stream authorization until a grant, admin-flag or runner-binding change is signalled, and re-checks at least every 5 seconds.
Revocations through the permission store cut a membership before its next frame; unsignalled changes, such as direct row deletion, apply within 5 seconds.
Ready senders take FIFO turns; the authorization handoff after a writer wait is capped at one second and a physical socket write at five seconds.
List watches recompute only rows named by the session change signal, at most four times per second, with a 30-second full rescan; list frames carry a per-socket `revision`.
Archive and restore notify the changed rows after commit, and a subchat move notifies the moved row and its old and new parents.
Orphan repair on list reads and Stop settles a stale running or waiting session only while it is still bound to the runner observed offline.
The 8 MiB serialized-event budget covers maximum tool output including JSON escaping.
For larger saved items, the browser negotiates an ordered reference on WebSocket or SSE and retrieves the complete body by session, item ID, position and SHA-256 before advancing its checkpoint.
The exact read repeats session and referenced-source authorization, streams 64 KiB chunks and rejects changed content.
Saved items reconcile by exact ID and committed conversation position; pending previews retain explicit anchors until their own committed identity replaces them.
Missing positioned activity updates insert once in canonical order; loaded cards enrich in place, while unpositioned legacy updates retain bounded recovery and truthful failure notices.
Reconnect resumes from position, revision and stream-epoch cursors: trusted same-epoch recovery point-reads tracked old-card changes and replays the appended tail.
Failed multiplex subscriptions retain increasing retry delays until validated synchronization completes; opening a local response alone does not reset backoff.
Readiness heartbeats wait for an already-requested history synchronization instead of restarting it; live checkpoint gaps still trigger recovery after synchronization completes.
An explicit binding/attempt synchronization owner accepts only validated replay completion and bounds incomplete synchronization independently of heartbeat traffic.
Ancillary resource snapshots no longer hold the live tail; canonical replay still preserves its captured high-water boundary and rejects incomplete recovery.
Content-free convergence diagnostics correlate received, accepted and displayed identities across reloads, with bounded retention and authenticated viewer scope.
Chat and subchat project pending inputs and settled work in the same chronological order, with inherited rows filtered by the saved fork boundary.
Established rail sessions reuse the full scoped conversation surface and composer.
The first question in a pending rail tab creates its fork.
Interrupt confirmation belongs to the runner and the observed turn; a failed or uncertain request keeps the conversation readable and offers a scoped status check before another attempt.
Displayed samples come from committed visible DOM rows; they do not equate store publication with screen presentation or claim physical display timing.
Fallback history reads cancel on focus return, hiding or disposal and have a fifteen-second deadline, so pending snapshots cannot prevent live observation from resuming.
Pending snapshots retain accepted input identities independently of position; reconnect merges their local copies and consumes each exact receipt once, preserving repeated intentional inputs.
The bounded mutation journal coalesces changed identities; expired/untracked mutations and untrusted cursors still require an authoritative reset.
Reset replaces committed membership while preserving drafts, uploads and unmatched previews; unchanged heartbeats cause no history reads or replay.
Revision tracking is process-local and workspace-scoped; writes bypassing its mutation hooks require explicit invalidation or reset.
Older servers use SSE after bounded capability negotiation of 750ms; host-routed sessions retain their existing SSE routing.
Descendant activity reads project only required scalar metadata and labels in batches, preserving authorization, ordering, nulls and incomplete-coverage semantics.
Matched backup measurements retain exact response hashes and query counts while eliminating general row hydration and execution-override decoding for descendants.
Visible panes and two recent hidden layout groups stay mounted briefly; older recoverable views retire while their saved layouts remain intact.
Editors, terminals and other views with local state remain resident until they can be restored safely.
Stable resource boundaries and scoped subscriptions avoid updating unrelated chats when switching layouts or opening files.
File links add their tab before original capture completes; editing starts after the original is retained through the authenticated capture route.
Snapshots use binary artifacts with small versioned metadata, while existing captures remain readable.
Rich editor/preview modules load when used, and substantial JSON responses negotiate gzip without changing streaming or download protocols.

## Agent communication

Cross-chat agent communication and independent workers are enabled by default.
Settings → General → Agent communication stores a personal choice on the server and applies it to new actions immediately.
It does not disable ordinary subagents or cancel accepted work.
Peer cards show the trusted sender and source chat through the shared compact expandable message card.
Verified historical peer delivery failures appear once on the associated receipt or at the original notice position when that receipt is outside the visible history.
Orchestration defaults to the current chat and separates agents from shells, including completed work, with stable row order during background activity, a shared category filter and supported Stop controls.
Newly created agents appear after their older siblings under the same parent.
Its alternative Host/workspace source uses the existing combined selector and limits inventory to the chosen root.
Task rows retain dispatch-specific instructions and results; their buttons open the child or its originating Orchestration in tabs.
Cards, peer messages, Orchestration and shelf rows share one current agent name, independent short task and latest proven Instruction/Reply preview from authorized caches.
One canonical activity card tracks each child agent and updates in place across steering and lifecycle events, retaining its stable key and absorbed source aliases.
The latest preview follows exact child-source positions and explicit finality; progress and unknown assistant finality never become Reply.
Captured reports retain their assignment identity and attributed Markdown presentation.
Late report capture updates the existing stored item and loaded transcript; steering preserves the original task identity.
Orchestration rows open on click, render scoped Markdown and align natural-width status badges outside the colored surface.
Routine coverage diagnostics stay internal, and choosing Host/workspace starts from the selected chat's captured location.
The original composer shelf reuses existing question, approval, shell, agent and plan components without dropdown chevrons.
Queue and attention shelves share a gapless density-aware stack, with 200ms entrance/exit and immediate reduced-motion behavior.
Each moving shelf paints one continuous surface beneath the next layer's rounded corners.
Settled shelves auto-hide without deleting plans or resources; the conversation menu can reopen the shelf, plan or Orchestration.
New questions and approvals restore automatic attention; manual visibility remains local to the retained view and resets on remount.
Each actual question batch has one needs-input entry and one card that becomes its answered receipt.
Pending and answered in-chat cards retain drafts and header pagination; expanded answered bodies show only the answer.
Shelf question popups show the bold question, answers and one row of Previous, Decline and counted Skip/Next/Submit actions, bounded by composer width.
Optional provider categories precede the original question; submissions and correlated native echoes do not create duplicate human-message cards.
Submit and Decline apply to the batch, retaining supported partial or empty answers.
Agent and shell popups reuse Orchestration's two-line rows, supported Stop status pills and exact-resource side-opening controls.
Shell rows expand into commands attributed to that terminal launch across turns.
Finished commands without a recorded shell appear in a separate collapsible history.
Orchestration reuses the chat command row and gives each execution separate Input and Output boxes.
Persistent terminals and live commands retain individual controls.
Only trusted human submissions use human message styling; framework recovery and other injected input retain explicit source wrappers.
Peer copies say sent to in the source chat and from in the receiving chat, with authorized destination/source links.
Dock tabs, sidebar controls and header actions share the [inset keyboard outline](../.holz/records/triune-keyboard-focus.json).
Text fields and the composer use the [shared focus halo](../.holz/records/triune-shadow-roles.json) while editing.
Hovering a clipped sidebar session title reveals its ending at a steady speed.
Touch tabs switch on one tap; stationary holds open their context menu, and held movement starts the existing dock placement preview.
The dragged tab follows the pointer while neighboring tabs make room in either pane.
Workbench sessions and tabs use the same pickup threshold and keep the original grab point as the pointer moves.
A dragged session shows its row over the sidebar, the destination tab over the strip and a square chat schematic over a pane.
Crossing between faces briefly fades in the destination at the grab point. Reduced motion switches immediately.
All three show the session’s sidebar name, with one titled tab on the schematic.
The strip reserves the measured tab width, including controls and truncation.
Pane placement and chat file drops tint and blur only the area inside their rounded dashed outline, leaving the 12 px gutter clear.
Finder keeps folder contents visible through outline-only targets.
Owners can nest ordinary sidebar sessions by dropping on the parent row’s center.
Dropping a nested session on the Sessions header or in the free space below its final row moves it to the top level.
Tree guides and drop outlines stay with their sidebar rows throughout the drag.
Sidebar placement preserves runtime lineage, and Undo restores the previous placement.
Appearance uses compact density controls and schematic file destinations.
Media batches wrap to message width, cap each row's preview height at 256px and keep each footer on a single row.
Native Codex command lifecycle events populate Shells.
An asynchronous question can stay open after the turn ends or the page reloads, and you can keep chatting.
Restarting both server and runner can end the underlying request.
When the original question expires without an answer, the card says **Expired · unanswered**.
An inactive approval link with no evidence of a verdict says **No longer pending**.
Ask the agent to repeat any decision that is still needed.
If the same request returns, its controls become available again.
After upgrading, reload older tabs and reconnect hosts running older Triune versions.
An older forwarder may reuse native request numbers after a restart.
When in doubt, verify the current request in the chat before acting on an old approval link.
New managed Codex homes enable the native plan tool unless the user already configured it explicitly; actual plan updates populate the shelf.
Real Codex and Claude CLI journeys verify questions, approvals, task updates and delegation with an isolated scripted provider; this is transport/browser evidence, not a live-model claim.
Native child composers and steering are gated by current parent-runtime capabilities; readable history alone never enables input.
Claude native children and Codex runtimes without an external targeted-input API remain read-only rather than silently launching a replacement conversation.
Codex inputs carry their canonical message identity through the native echo so agent messages retain provenance and human quotations remain ordinary messages.
Peer file references require the captured sender scope and access to both chats and the source filesystem.
Ask Subchat creates a durable fork at the selection and opens its named tab before runner initialization finishes.
Quote-created drafts contain a quote card and source annotation.
Every durable subchat starts with inherited history behind Show history, while explicit forks retain their normal full-history view.
The sidebar shows ordinary forks as independent sessions with a source link, and recursive Archive follows subchat placement and native delegation.
An archived child leaves the expanded active branch immediately and returns if the archive fails.
The sidebar loads root windows and active ancestry separately, and fetches child pages on expansion.
Session rows show a spinner while the session tree has agent work or a reported running background task, including when its subchat list is expanded.
Closed delegates cannot keep an idle parent spinning after a restart.
Opening a session preserves the sidebar list's scroll position.
Settings → Appearance → Layout can show subchat counts, which are hidden by default.
Sidebar pages and updates batch conclusive latest-error evidence for authorized rows; ambiguous evidence uses the existing transcript fallback.
Collapsed branches use compact authorized descendant facts from the list and updates stream, with partial coverage when the projection exceeds its read budget.
The Sessions More menu sorts its list by Updated or Created, collapses its open branches or groups, and selects sessions for bulk actions.
Project folders and session rows share the sidebar surface and trailing action layout.
Tab and Shift+Tab follow the visible row order, including the trailing subchat expander.
Codex skill menus show authorized local results while the host refreshes plugin inventory in the background.
The first new child question follows the existing automatic naming preference without using copied parent questions or overriding manual names.
An inherited source is not serialized into the model input a second time, and quote captures retain navigation metadata without unrelated tool arguments or output.
The working shimmer crossfades static highlights through opacity, preserving reduced-motion behavior without repainting a moving text background every frame.
Administrators can set `TRIUNE_FEATURES=-session_orchestration` to disable the capability for the deployment; that startup override requires a restart.

## Search and activity refinements

Contextual sidebar and palette results share authorized newest-first queries, actor/date headers and one-line highlighted excerpts.
All/Final/User uses the existing toggle; Final includes user messages and confirmed final agent replies.
Search opens collapsed owners and original source when needed, preserving manual scrolling and drafts rather than reporting valid matches unavailable.

Task, peer, final-reply and System cards share the compact accent-edge composition, Workflow navigation and static right/down disclosure.
Their timestamp/copy/link footer slots are omitted for now; ordinary human and assistant message actions remain unchanged.
Expanding a shared card retains its leading icon, status and controls in a stable header while the complete body opens below.
Completed-turn work includes native task and reply cards; missing live activity items recover from authorized canonical history.
Each child keeps one stable activity card and assignment-specific final reports, with progress excluded from automatic replies.
Child cards reuse the tool-call expander and command, file and subagent counts; questions, approvals and final parent answers retain separate boundaries.
Exact source reveal opens both tool and Worked folds while preserving canonical card aliases.
Framework wake dispatch preserves System authority, including Claude's correlated native prompt receipt; internal inbox instructions do not add a redundant visible message.
Reusable native children create task cards from committed assignments rather than empty session creation, preserving each assignment and its final report.

Selected queued sends retain lifecycle ownership so old idle events cannot release other drafts.
Queued previews keep text and bounded attachment summaries on one line and retain complete text/files through Edit.
Shelf outer radii match the composer; inner control radii derive from the shared radius and equal edge insets.
Active plan entries use the same unchecked box as pending, with the shared active border and accessible In progress text; completed entries stay checked and read-only.
Sidebar/rail/palette scrollbars are hidden without removing scrolling.

Offline shell history stays passive and readable, with typed authorization/routing failures preserved and safe notifications.
Shared shell labels retain acknowledged Stop and distinguish unknown outcomes from known success.
Exceptional provider Notices and a compact Usage control live in the conversation header.
Usage shows one reported allowance with its percentage or two stacked meters.
Native Claude chats read their five-hour and weekly limits from the data Claude Code sends to its status line.
Claude Code sends them for Pro, Max and Ultra logins once it has contacted the service.
Native Claude and Codex chats can share the latest measurement for each window across machines linked to the same subscription.
Codex requires matching provider account and workspace routing, which it can confirm before its quota read.
A named Claude runner can confirm its host-verified profile before reporting limits.
Claude machine logins wait for their own report because setup readiness alone cannot confirm the active account.
On restart, the server rechecks up to 64 recent session references per owner against the current links and original runner observations.
Older sessions without a verified reference wait for a new report before sharing.
Reports at least five minutes old show their age and mute the meter unless it carries a warning.
The same data carries a session cost but no session token total, so Usage says that tokens are unavailable.
Open Usage for provider limits, resets and session totals, or the composer ring for context consumption.
Interactive popup surfaces use opaque theme colors so their text and controls remain readable in dark mobile views.
Information retains agent/session details, MCP controls, policies and version diagnostics.

## Connector catalog

[Settings → Connectors](../feature-map/preferences.md#connectors) keeps personal HTTPS MCP endpoints separate from administrator-managed services.
Personal entries store a name, title and endpoint per workspace and user.
Adding a catalog entry never contacts the endpoint or grants access.
Editable session agents can copy a saved entry into their MCP configuration.
Native agents use the [managed gateway](../designs/MCP_REGISTRY_GATEWAY.md) for per-chat selection.
The existing `/settings/mcp` route also opens Connectors.

Run `node web/scripts/sync-connector-icons.mjs` with Node 24 and FFmpeg on the path to refresh icons for the [official catalog](../web/src/lib/connectorCatalog.ts).
The script tries the documentation host's favicon by default and supports explicit product artwork for sites with a generic or incompatible favicon.
Review the generated PNGs in `web/public/connector-icons` on light and dark backgrounds before committing them.
Triune serves the icons locally and uses a plug for unrecognized endpoints or missing images.
Opening the catalog or typing a custom address sends no icon requests to external services.

## Iteration6 source status

Iteration6 activated as `0.20.0-9dc3656856a6` from `9dc3656856a63f341c77311c267285f5ba370236` on 2026-11-16 at 23:10:34 UTC.
The activation receipt verifies healthy service interpreters, 634 exact candidate3/wheel assets and three restored runtimes.
Evidence lives under `artifacts/iteration6-20261116/`: `activation.json`, `verification-summary.json` and `browser-preparation/followup/aggregate-results.json`.

| Request | Source behavior |
| --- | --- |
| `MOBILE-SAFE-TOP-6` | Match native top paint, browser theme-color and standalone status paint to the resolved application bar; reserve safe insets once. |
| `MOBILE-COMPACT-SHELF-6` | Use 4px/2px Comfortable/Compact shelf spacing and 8px/4px mobile composer gutters, retaining 44px shelf controls and continuous moving paint. |
| `STARTUP-DESTINATION-6` | Appearance → On startup defaults to Continue last session: restore the saved layout owner on cold home launch; explicit links and New chat win. |
| `PLAN-ACTIVE-BOX-6` | Pending and active share an unchecked box; active changes only its border, preserves status text and remains read-only. |
| `POPUP-VERTICAL-ANCHOR-6` | Match the popup's row-edge gap to the visible control inset on the actual opening side, retaining collision handling. |
| `MOBILE-IMAGE-GESTURES-6` | Pinch from 1× to 8× and pan within bounds; only fresh gestures starting at Fit navigate or dismiss. |
| `SIDEBAR-STATUS-ROLLUP-6` | Collapsed parents include currently revealable descendants; expanded parents remain own-only, under the original two status-group priorities. |
| `MOBILE-PLUS-SIZE-6` | Restore the top-bar Open button's 28px mobile face with transparent hit expansion; desktop spacing and tab-strip plus retain their existing roles. |
| `ACTIVITY-RECOVERY-6` | Insert missing positioned activity once; recover tracked old-card changes by authorized point reads, retaining full reset when mutation coverage is unavailable. |
| `RESOURCE-ROW-RESPONSIVE-6` | Ellipsize resource text, collapse narrow status labels to accessible icons and move message-card controls below text when needed. |

The status groups remain blocking problem > needs input > draft, and running/starting > unread; each empty group collapses independently.
Viewing a subchat in a foreground split clears its automatic unread dot even while the parent pane has focus.
New subchat tabs use the title shown in their breadcrumb and follow later session renames.
Rollup excludes children outside the current revealable section, including filtered, archived and delegation-only metadata; incomplete membership or personal/error evidence stays unknown.
Startup falls back to New chat when the saved owner is unavailable, preserving its layout and draft.

Acceptance is mapped in [Unified workspace](../feature-map/unified-workspace.md), [Composer](../feature-map/composer.md), [Sessions](../feature-map/sessions.md), [Chat activity](../feature-map/chat-activity.md) and [Chat attachments](../feature-map/chat-attachments.md).
Nine unique iteration6 browser cases and two separate transcript-sync cases passed across retained candidates; overlapping source checks are not additional unique coverage.
Native-inset emulation and Chromium touch injection do not establish physical iOS/Android, keyboard or installed-PWA behavior.

## Integration7 delivery

The following eleven items activated as `0.20.0-5638ac603960` from source `5638ac603960f19ce0012dccae8b29352b4bf539`.
Activation at 23:46 UTC verified both service interpreters, all 635 tested/package assets and restoration of three active runtimes.
Evidence: `artifacts/overnight-20261116/activation.json`, `verification-summary.json` and `loading-audit/candidate2-cold-comparison.json`.

| Request | Delivered behavior |
| --- | --- |
| `LIST-REFETCH-7` | Batch affected list query keys for child sort updates; retain broad reconciliation for root sorts and structural membership changes. |
| `LIST-COST-7` | Omit compressed execution-only fields from list, watched-row and descendant reads; normal session reads retain full state and authorization. |
| `FOCUS-LEASE-7` | Change focused send ownership without rebinding observation for continuously visible panes; detach after the last visible owner leaves. |
| `LAYOUT-WRITES-7` | Save a title batch once across shared, saved and pinned layouts; skip unchanged titles and repeated focused-tab selection. |
| `TAB-OBSERVERS-7` | Keep overflow/alignment observers attached across selection and ordinary renders while preserving immediate geometry updates and cleanup. |
| `MERMAID-LAZY-7` | Load the engine inside the first asynchronous diagram render; preserve existing serialization, fonts, appearance, source and export. |
| `DRAFT-HYDRATION-7` | Require successful hydration before scoped saves; failed reads preserve unread durable work and retain new edits/files locally. |
| `DRAFT-MERGE-7` | Merge per-entry changes in one IndexedDB transaction; preserve unrelated drafts and reject stale edits to observed deleted IDs. |
| `DRAFT-SCOPE-7` | Retain hydration edits, files, removals and promotions under their captured account/server owner; publish only the active owner's state. |
| `QUEUE-LIFECYCLE-7` | Reject superseded lifecycle publications before queued-input admission; selected sends retain their own turn ownership. |
| `QUEUE-OBSERVERS-7` | Retire empty observers, retain pending compaction observation and recover enqueue races; shutdown stops replacement delivery tasks. |

Implementation evidence: `artifacts/overnight-20261116/{list-refetch/handoff.json,backend-audit/implementation-handoff.txt,frontend-audit/implementation-handoff.json,frontend-audit/geometry-handoff.json,loading-audit/IMPLEMENTATION.md,persistence-fixes/REPORT.txt,race-audit/implementation/HANDOFF.txt}`.
The parent owns the combined build, browser acceptance and release checks.

- Same-ID draft edits use the last serialized writer; no live cross-tab refresh or cross-device synchronization is added.
- Unavailable storage retains unsaved bytes in this process only; closing it cannot promise durability.
- Scoped refetches retain cancellation, root-wide reconciliation and access revocation; component work counts do not prove production latency or heap savings.
- Deferred Mermaid loading shifts cost to first use; engine-load failure retains the existing error/source UI, with recovery verified after asset restoration and reload only.
- Ownerless transcript-model retirement remains an open decision; saved layouts, reader state, drafts, send state and editor/terminal ownership retain their existing protection.
- `APPROVAL-RECEIPT-7` was excluded from integration7; its later protocol is described below.
- Branch-query/index changes delivered separately in stability8 below.

## Stability8 delivery

Release `0.20.0-7f207db84d8a` activated on 2026-11-17 at 00:03:01 UTC with 635 exact UI assets and three restored runtimes.
`BRANCH-QUERY-8` adds the covering label index and bounded inverse-branch reads; installed SQLite revision `bq1a2b3c4d5e` and the index were verified.
`SHELL-VALIDATION-8` runs pure shell validation off the event loop while preserving capture ordering, cancellation and both redaction passes.
The 55 branch and 42 shell checks passed before packaging; bounded timing and thread samples establish no general production speedup or hard GIL limit.
Evidence: `artifacts/overnight-20261116/stability8/{verification-summary.json,activation.json,installed-index.json}`.

## Receipt privacy follow-up

New question receipt IDs derive from the sanitized request, excluding secret defaults from persisted digests as well as receipt text.
Structured and legacy-preview cases preserve provider-bound data; existing saved receipts are unchanged.
This correction is independent of the unfinished `APPROVAL-RECEIPT-7` delivery protocol.

## Native ingestion metadata follow-up

`NATIVE-INGEST-9` uses fresh light metadata for message resource provenance and optional subagent-return ancestry checks.
Full session reads and each original authorization/binding check remain; no request-wide conversation cache or native transport batching is added.
The synthetic 20-item probes retain identical receipts, item hashes, positions and SQL counts while reducing unused execution decoding.
Alternating point-read CPU controls show the clearest benefit with large policy metadata and a small overhead for empty state; no production latency claim is made.
Evidence: `artifacts/overnight-20261116/native-ingest/{HANDOFF.txt,measured-merits.json}`.

## Highlighting payload follow-up

`INITIAL-CHUNKS-9` leaves Shiki themes and WASM behind their existing dynamic imports, retaining the shared core/engine group and Streamdown compatibility rule.
Sealed cold-browser samples download 1,953,366 fewer decoded JavaScript bytes with the same 122 initial requests; core still evaluates and first use fetches the required data.
The payload reduction establishes no latency improvement; desktop/phone highlighting, failure/reload, diagram entry points and Monaco initialization were checked separately.
The unchanged baseline's TipTap mount failure remains a separate investigation.
Evidence: `artifacts/overnight-20261116/initial-chunks/{handoff.md,counts.json}`.

## Exact approval delivery follow-up

`APPROVAL-RECEIPT-7` reserves a durable attempt before forwarding a runner/scaffold verdict and requires a receipt tied to the exact pending Future and process identities.
Retries query that original receipt; acceptance commits its redacted question receipt and count changes before publishing resolution.
Receipt-release progress survives restart and retries metadata cleanup without resending answers; local/native waiters retain their separate resolution paths.
The additive `ad1b2c3d4e5f` migration follows `bq1a2b3c4d5e`; unknown delivery remains held rather than inferred from text, time or a generic HTTP success.
`APPROVAL-UNKNOWN-REVIEW-17` adds Delivery unknown to the shared approval card, with a metadata-only review dialog and Recheck delivery on desktop, mobile, Inbox and standalone approval pages.
Recheck uses the existing authenticated elicitation GET with the original attempt ID; only its exact trusted receipt settles the hold, and access or runner changes during the request keep it held.
The action never resends an answer, grants a new decision or removes an unknown hold; parent integration and release verification remain pending.
An empty reconnect snapshot keeps unknown delivery held; a stale copy of the same attempt cannot reopen a card after its resolution event.
Independent source review and 105 combined integration checks passed; synthetic ASGI/restart proofs do not establish live-provider or multi-process hard-kill behavior.
Evidence: `artifacts/overnight-20261116/race-audit/implementation/APPROVAL-HANDOFF.md` and `approval-review/FOLLOWUP.md`.

## Conditional view loading

`LAZY-PR-10` shares one lazy PR implementation across docked views, the compatibility rail and the mobile drawer.
`LAZY-AUTOMATIONS-10` defers the docked scheduling page while retaining its existing direct route and resident search, filter and dialog state.
Both use the shared chunk-error boundary with automatic reload disabled locally, keeping unrelated editors and composer drafts mounted when an asset is unavailable.
Manual Refresh remains a deliberate document reload; sole-copy editor changes and unsent PR comments are not promised to survive it.
The isolated PR candidate defers 337,122 decoded bytes but increases initial requests from 122 to 134; the Automations candidate separately defers 85,113 bytes.
These isolated byte deltas must not be summed as the combined release result; the exact combined bundle has its own acceptance evidence.

`BACKEND-COST-10` omits unused execution metadata during descendant prompt discovery, preserving fresh traversal, paging, tenant scope and durable approval restoration.
Synthetic active traversal removes 48 execution-column conversions and 24 policy/notices parses with identical response bytes and SQL counts.
Snapshot unit doubles now explicitly model empty durable journals and saved-input queues; actual ledger behavior remains covered by SQLite/ASGI approval tests.
Evidence: `artifacts/overnight-20261116/{cold-followup/lazy-pr/handoff.md,lazy-automations/handoff.md,backend-cost10/HANDOFF.txt,stability10}`.

## Streaming and pending-input work

`STREAM-CONTENT-11` uses an explicit entry-owned operation for already placed native preview content, retaining the immutable item/tool index and canonical placement.
Membership changes, pending-input changes, replay/reset, canonical edits and final replacement retain the general normalization path.
The 5,000-item, 100-flush probe reduces normalization/index rebuilding from 100 calls to one and full item-map copies to zero; array copies and renderer discovery scans remain linear.
The existing multiplex browser scenarios now also exercise optimistic input, repeated indexed updates, replay, a skipped chunk and authoritative final replacement.

`TITLE-ROUTING-11` runs the fresh background-title runner lookup off the event loop while retaining the captured workspace and event-loop HTTP dispatch.
Its injected 80 ms SQLite-delay control reduces the heartbeat pause from 84.7 to 5.6 ms; this is a boundary check, not production latency evidence.

`PENDING-QUERY-11` adds an index matching pending-input filtering and submission order, preserving existing indexes, queue states, cursor semantics and tenant predicates.
Migration `pq1a2b3c4d5e` follows `ad1b2c3d4e5f`; existing split conversation databases ensure the same index at startup.
The synthetic 30,000-row store probe avoids the previous full-history scan; index storage and write maintenance are the tradeoff.
Evidence: `artifacts/overnight-20261116/{stream-content/HANDOFF.md,title-routing/handoff.json,pending-query/implementation-manifest.json,stability11}`.

## Transcript discovery reuse

`PROJECTION-ANALYSIS-12` reuses routing-chip and subagent-card discovery across certified native-preview content replacements.
Each immutable raw transcript array receives an opaque structure stamp; only the validated content helper propagates it, and the stamp retains no source-array or parent links.
Per-surface bubble caches reuse discovery only, while structural changes receive fresh stamps and cacheless projection remains a cold oracle.
An eight-update, 261-block warmed probe reduces 6,264 repeated discovery visits to zero after initial analysis, with identical output and positive invalidation checks.
Canonical filtering, prefix/lifecycle guards, continued-turn marking and source-array copies retain their existing work; no bounded whole-rendering or production latency claim follows.
Evidence: `artifacts/overnight-20261116/projection-analysis/{comparison.json,candidate-files.json}` and `stability12/`.

## Reused native child runner ownership

`CHILD-RUNNER-13` reconciles an existing Codex child's runner binding when its current parent runner registers the same native thread again.
`CLAUDE-CHILD-RUNNER-15` extends the same transactional checks to an ordinary Claude child's exact native subagent identity.
The registration must carry trusted authority for the parent's current binding; the store checks the persisted parent/native identity and unchanged child binding before writing only the runner field.
Ordinary native children retain their conversation, dispatch and transcript identity; side chats and independently hosted children do not acquire this shared-runner authority.

### Direct Codex asides

Managed stock Codex 0.169.1 terminals can mirror a direct `/side` question and reply into its browser child.
The terminal relay observes only that aside and preserves the existing launch and sandbox policies.
If observation stops, the browser keeps the captured reply and shows **Terminal only** in the transcript and parent activity view.
Only a confirmed Codex event can settle the turn, and an exact completed item can replace its saved partial in place.

## Native input replay identity

`INPUT-LIVE-DEDUP-16` reconciles optimistic sends with canonical user items at live insertion, reset and late HTTP acknowledgement.
Server-matched native messages retain an optional `input_stable_id` alongside their native item ID; external producers cannot assert that alias, and ambiguous FIFO settlement cannot create it.
A native item can carry a separate server-recorded queue settlement so heartbeat recovery clears the corresponding pending bubble while preserving the saved message's attribution.
A bound runner’s submission ID settles only the matching input in that conversation, even when Codex has expanded attached files into text.
Exact identities preserve separate intentional identical sends, uploaded files and stable rendering keys without matching browser message text.
`RESOURCE-UPDATE-RECOVERY-16` keeps ordinary terminal metadata in canonical replay while excluding it from missing-subagent recovery.
The shared transcript browser journey and focused store/server cases cover these boundaries; see [canonical transcript acceptance](../feature-map/unified-workspace.md#canonical-transcript-and-navigation-acceptance).
The existing exact-runner checks still gate shell observations and provenance-bearing events.
This repairs reused-child shell inventory after parent runner replacement; it does not infer general transcript completeness or repair historical rows by guessing identity.
Source, authorization/concurrency evidence and activation are recorded separately in `artifacts/overnight-20261116/{event-rejections,stability13,sibling-child-audit,stability15}`.

## Exact history cursor lookup

`CURSOR-LOOKUP-14` projects the primary-key timestamp alongside position when resolving an exact item ID.
This lets SQLite seek through the existing primary-key prefix instead of scanning a covering position index, retaining the same tenant/conversation predicates, cursor errors and page results.
The private 1,000/10,000-item cases use 38 VM instructions at both sizes versus approximately 4,000/40,000 before; deployed read-only plans confirm the same index choice.
The change adds no index, schema migration, planner hint or response cache, and does not establish a production latency improvement.
Cold synchronization still performs an authoritative full-history reset when no cursor exists; a bounded initial window requires a separate membership/count/recovery contract.
Evidence: `artifacts/overnight-20261116/{history-read-audit/REPORT.md,history-read-audit/implementation/comparison.json,stability14/cursor-plan-before.json}`.

## Codex next-turn permissions

`PERMISSION-INTERRUPT` replaces terminal permission injection with the loaded native runtime's structured settings RPC.
The picker configures native execution for subsequent turns, including while another turn runs; Stop remains a separate user action for urgent restrictions.
Scheduling uses the calling turn’s applied permission scope and checks all configured Triune guardrails.
See [agent scheduling](AUTOMATIONS.md) for binding and approval behavior.
The runtime handshake must report Codex 0.164.0 or newer, and native profile discovery must explicitly allow the selected built-in profile.
The native forwarder's observed configuration owns labels and restart arguments; delayed PATCH replies cannot overwrite newer observations.
Timeouts after dispatch report an unknown outcome without rollback, relaunch, automatic resume or guessed menu input.
Unknown custom profiles clear the built-in preset label instead of retaining a misleading previous value.
Source validation and isolated CLI/TUI/browser evidence are recorded in `artifacts/reliability-audit-20261117/permission-control/`; activation is separate.

### Permission protocol compatibility

The public and runner mutation route is `POST /v1/sessions/{id}/codex/next-turn-permissions/v1`.
Requests explicitly name protocol `codex-next-turn-permissions/v1`, scope `subsequent_turns` and the preset `mode`.
Both hops validate acknowledgement protocol, scope, mode and accepted status; neither falls back to a legacy PATCH or runner event.
Legacy `approval_mode` PATCHes and `codex_approval_mode_change` runner events are rejected before native mutation, even when an extra scope marker is supplied.
This remains safe when a cached client outlives a server rollback or a remote runner is older.
Future observations use `session.codex_next_turn_permissions_v1` and `triune.codex_native.next_turn_permissions_v1`; the old current-scope label/event receives only an Unknown invalidation.
Actual `86aca953c` server/runner probes returned 404 for the new route without side effects; its unknown runner event returned 200, while a marked legacy event still attempted Escape.
Compatibility evidence and the integration delta from the functional candidate are under `artifacts/reliability-audit-20261117/permission-control/compatibility/`.

## Session layout, transcript and settings

The Settings footer becomes Back while Settings is open.
Back or Escape returns to the previous view with its layout and draft retained.

Settings → Harnesses installs DeepSeek Harness on the selected host and stores its API key there.
Unix hosts update npm-managed harnesses in their existing installation and report which executable needs manual attention when another installer owns it.
See [Harness acceptance](../feature-map/harness-acceptance.md) for the runtime and prerequisite.

The composer popup lists accounts by harness and places configured agents below them.
New chats, each agent and each automation can save harness, account, model, reasoning, speed and permissions.
Omitted fields inherit their values.
The `/v1/execution-defaults` endpoint stores each user’s choices separately from the shared agent.
The browser scopes default and last-used agent preferences to the current server, deployment path and user.

When an [automation](../feature-map/automations.md) needs broader access, the server returns a permission review.
Confirm the reviewed settings with both `confirm_broader_permissions` and the matching `permission_revision`.
A change to the scope during confirmation requires another review and leaves the draft unsaved.
An unattended run cannot approve its own changes.

An idle chat switches between Claude and Codex in place.
The server reserves one runner, rebuilds the recording from the committed history and accepts it only when no message arrived in between.
Claude confirms the requested permission mode before the switch completes, so you can switch straight back without sending a message.
If the new harness cannot start, Triune restores the previous binding once it can confirm the replacement has stopped.
An offline machine can delay recovery until it reconnects.
If an editor loses permission, their unsent drafts stay private and require review after access returns.
An account switch never sends these drafts.
Inputs awaiting a delivery receipt still block switching.
The switch keeps the closest permission mode and requests confirmation before broadening it.
Switching to Codex or changing its account selects Standard speed.
See [switching and voluntary forks](../feature-map/harness-accounts.md) for settings that cannot carry over.

The header layout menu redistributes open views and retains each session's tabs and drafts.
Dragging a divider resizes its two neighbors.
Settings → Appearance → Chat defaults controls whether answers follow the reader at the bottom; new profiles hold their position.
Opening a conversation paints its newest 20 items first.
Cold opens, restored checkpoints and message links load up to four additional pages of 40 until rendered rows span two pane heights or history runs out.
Scrolling toward either available edge requests another page within three quarters of a pane height.
The down-arrow button returns a historical reader to the live conversation.

A chat mention inserts a link immediately.
New sessions reconcile their first message with the item ID returned by the server.
Large saved events can travel as authorized item references; the client applies the complete item before advancing its transcript checkpoint.
In-chat media preview footers use even padding in both interface densities.

See [Unified workspace](../feature-map/unified-workspace.md), [Composer](../feature-map/composer.md), [Chat activity](../feature-map/chat-activity.md) and [Native harnesses](../feature-map/native-harnesses.md).
