# Managed updater compatibility release

This stage moves the application updater implementation to `/usr/local/sbin/triune-stable-update`.
The existing launcher path forwards to it with the same arguments, exit status and inherited deployment lock.
The `triune`, `omnigent` and `omni` console scripts remain available.
Compatibility checks and explicit owner authorization are required before installing this release.

## Updater inventory

| Entry point | Stage behavior |
| --- | --- |
| `omnigent-stable-update.timer` → `omnigent-stable-update.service` | Existing service invokes `flock` and the legacy launcher. |
| `omni-ctl upgrade` and the command printed by `omni-custom stage` | Both still direct local activation through the existing service. |
| `/usr/local/sbin/omnigent-stable-update --check` | Compatibility launcher still accepts the standalone preview. |
| `triune-release-control` → `triune-release-update.service` | Published activation calls the canonical script with `--published`. |
| `published_update.py` | Checks the canonical script, published unit and fixed control against tracked bytes. |
| `{triune,omnigent,omni} {upgrade,update}` | Source-update guidance only, with the established options accepted for compatibility. |
| `apt-daily-upgrade.service` and `server-stable-update.service` | OS package jobs continue to use the same deployment lock and their separate wrappers. |
| Legacy uv-tool runtime and `~/.omnigent` | Keep the interpreter fallback and saved state during the compatibility period. |

The activation script still rewrites all three user launcher symlinks through `current/venv/bin` when switching releases.
Existing server and host units, their target and the lock path keep their current identities.

### Operator VPS inventory

The read-only inspection on 2026-12-02 found these legacy dependencies.

| Dependency | Observed call site |
| --- | --- |
| Legacy updater path | The enabled `omnigent-stable-update.timer` targets its matching service, which invokes the path under `flock`. |
| Stable update service | Installed `/usr/local/bin/omni-ctl upgrade` starts the service. |
| Stable update service | Tracked `omni-custom stage` prints the service start command. |
| `omnigent` console script | Enabled server and host unit files invoke `~/.local/bin/omnigent`. |
| Console aliases | All three user launchers point through `~/apps/omnigent/current/venv/bin`. |
| Legacy runtime and state | The uv-tool directory and `~/.omnigent` still exist. |

The inspected installation still had the older updater implementation at the legacy path.
The canonical updater, published control and published unit were absent at their documented installed paths.
This inventory covers readable local files and enablement links.
The user crontab was inaccessible, and external automation still needs an owner check before retiring either alias or the legacy updater.

### Compatibility checks

Run the source matrix and disposable updater fixtures through the development job runner.

```sh
heavy-job -- .venv/bin/python -m pytest -q \
  tests/cli/test_triune_update_compatibility.py \
  tests/deploy/test_managed_updater_compatibility.py \
  tests/deploy/test_local_release.py tests/deploy/test_published_update.py \
  -k 'not stage_verified_wheels_offline_and_reject_tampering'
```

- Each console name accepts both `upgrade` and `update` with the legacy options.
  `--check` and `--dry-run` print identical source guidance on stdout and exit 0.
  A request without either flag prints the same guidance as an error on stderr and exits 1.
- The legacy launcher under the stable service's external lock forwards `--check` without switching releases or saving a snapshot.
  With no pending release and no interpreter in `current`, it reports the installed version from the legacy uv-tool interpreter.
  Successful activation exits 0 and a failed start propagates exit 1 after rollback.
- The disposable legacy fixture verifies all three launcher targets and executes them before activation and after success or rollback.
  The SQLite integrity check, synthetic conversation history, configuration and token fixture agree with the sanitized source and completed snapshot.
- Exercise the tracked published unit's `--published` route separately.
  Its activation must hold admission through health checks or rollback, and its control must refuse incomplete managed prerequisites.

The source checks use temporary entry points and local command substitutes.
Run `test_stage_verified_wheels_offline_and_reject_tampering` separately when disposable package installation is in scope.
An installed-candidate acceptance run must exercise the packaged launchers and actual units in a disposable installation before an authorized rollout to the operator VPS.

## Rollout and rollback

1. Complete the compatibility checks and obtain owner authorization for the installed rollout.
2. In the approved maintenance window, keep the old updater bytes and unit definitions for rollback.
   Under the existing deployment lock, install the canonical script first, then replace the stable launcher's file with the forwarding script.
   Install both files root-owned, mode 0755, using atomic replacement in the destination directory.
3. For deployments offering published updates, update the matching operator checkout, canonical updater, control and unit as one rollout.
   Reload systemd for that unit change and verify that the managed prerequisites pass before offering installation.
4. To roll back the path migration, restore the saved launcher before removing the canonical script.
   When published updates were provisioned, restore their matching checkout, control and unit before removing a path the unit uses.
   Keep the deployment lock inode in place throughout.

Keep the legacy launcher until the stable service, operator commands and external automation that refer to the old path have migrated.
Keep both console aliases until the installed compatibility release is verified and all unit and automation callers have moved to `triune`.
Treat `~/.omnigent`, `OMNIGENT_*` environment variables, import names and saved protocol identifiers as separate compatibility contracts.
Treat release-path rollback and restoration of application data as separate operations.

## Deployment retention

### Retention dry run

Run the standalone planner against a JSON inventory.
The repository fixture shows the input format.

```sh
python3 deploy/local/deployment_retention.py --dry-run tests/deploy/fixtures/deployment-retention.json
```

Supply an explicit inventory time, activation result, snapshot and build metadata, and resolved deployment references.
Use the snapshot creation time and the completion time of each installed build's `release.json`.
Timestamps require a UTC offset.
Weeks start on Monday in UTC, and ties go to the lexicographically greater ID.
Use `null` for an absent rollback snapshot, previous build or pending build and empty arrays for absent pins, active processes or open acceptance.
A reference that should exist needs a matching inventory ID.
The November 12 recovery snapshot `20261112T180331Z` is always required.

Use `passed`, `failed` or `unknown` for each snapshot's read-only SQLite integrity result.
Use `covered` for history verified in the retained set, `unique` for history that requires the snapshot, and `unknown` when coverage is undetermined.
The planner keeps incomplete snapshots outside the snapshot age counts and keeps every unverified build.
Failed activation or an unresolved reference holds both sets of candidates.
A failed integrity check, unknown integrity on a retained complete snapshot, or an incomplete referenced snapshot holds snapshot candidates.

The command reads the supplied JSON file and prints `keep` or `remove-candidate` with reasons for each ID.

The canonical updater previews retention after health checks, session recovery and publication bookkeeping succeed.
Local and published activation use `/run/lock/stable-updates.lock` for the whole operation.
The activation journal and its backup copy identify the exact rollback snapshot and both release targets.
The updater records the completed activation attempt before switching `current`.
If the pairing update is interrupted, a retry checks the running candidate and finishes the same pairing before clearing `pending`.
Create `retention-pins.json` in the install directory with explicit arrays named `pinned_snapshots`, `acceptance_snapshots` and `pinned_builds`.
Publication decisions pin no builds, because only the active release can be published.
An unresolved reference, uncertain history coverage or inaccessible process view holds the batch.

### Opt in after rollout verification

The installed updater defaults to preview when `/etc/triune-retention-prune` is absent.
After the owner authorizes deletion, provision a root-owned regular file at that path containing exactly `triune-retention-prune-v1` followed by a newline.
Use mode `0600` and update or remove the marker under the deployment lock.
The root updater checks the marker again before returning each census and sends only snapshot and release IDs to the unprivileged retention worker.
Verify both activation paths and journal previews on the target host before enabling removal.
Foreign mount namespaces, ambiguous mount aliases, an incomplete process view or process churn observed during a census can block a run.

### Race and recovery policy

Before the heavy preview, the worker records directory identities and change stamps for the install, both inventories and the files that establish snapshot and build evidence.
After preview it verifies those identities and re-reads current, previous, pending, the rollback pairing and all pins.
It then requests a fresh privileged process census and rechecks the filesystem evidence before moving candidates.
Any newly observed release or snapshot reference stops the batch, while a reference that disappears never adds a candidate.

The worker atomically detaches candidates by directory descriptor into a private quarantine on the same filesystem.
It takes another privileged census with both live and quarantine paths in scope, then verifies survivors and quarantined trees before descriptor-relative removal.
The quarantine closes the normal path lookup window between census and removal.
The deployment lock coordinates updater and maintenance operations, while a process census is a point-in-time observation.
Operators must keep other writers out of the installation during pruning, including privileged changes to mounts or direct access to quarantined paths.

The updater journals each quarantine, restoration, removal and failure.
When a follow-up census is refused, the privileged supervisor reports its cause once.
On a pre-removal failure it restores intact directories without overwriting any replacement path.
A partial deletion or interruption can leave `.retention-quarantine` behind.
This blocks later pruning until an operator reviews the journal and quarantined trees under the lock.
