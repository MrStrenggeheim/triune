# Managed updater compatibility release

This stage moves the application updater implementation to `/usr/local/sbin/triune-stable-update`.
The existing launcher path forwards to it with the same arguments, exit status and inherited deployment lock.
The `triune`, `omnigent` and `omni` console scripts remain available.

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

## Rollout and rollback

1. In a disposable install, verify all three launchers give the same source-update guidance.
   Exercise the old launcher through the stable unit's external lock and exercise the new published unit separately.
2. Test local activation and failed-start rollback with copied, sanitized state.
   Verify the active release, SQLite contents, launcher targets and retained configuration after success and rollback.
3. In an approved maintenance window, keep the old updater bytes and unit definitions for rollback.
   Under the existing deployment lock, install the canonical script first, then replace the stable launcher's file with the forwarding script.
   Install both files root-owned, mode 0755, using atomic replacement in the destination directory.
4. For deployments offering published updates, update the matching operator checkout, canonical updater, control and unit as one rollout.
   Reload systemd for that unit change and verify that the managed prerequisites pass before offering installation.
5. To roll back the path migration, restore the saved launcher before removing the canonical script.
   When published updates were provisioned, restore their matching checkout, control and unit before removing a path the unit uses.
   Keep the deployment lock inode in place throughout.

Keep the legacy launcher until the stable service, operator commands and external automation that refers to the old path have migrated.
Treat release-path rollback and restoration of application data as separate operations.

## Retention dry run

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
The planner keeps incomplete snapshots and unverified builds outside their respective age counts.
Failed activation or an unresolved reference holds both sets of candidates.
A failed integrity check, unknown integrity on a retained complete snapshot, or an incomplete referenced snapshot holds snapshot candidates.

The command reads the supplied JSON file and prints `keep` or `remove-candidate` with reasons for each ID.
Before connecting the planner to the updater, collect evidence and recheck references under the shared deployment lock.
Exercise local and published activation, rollback after failed activation, and competing activation with disposable state.
Verify retained SQLite files and history coverage, record actual pruning outcomes, and verify the rollout through the installed updater.
