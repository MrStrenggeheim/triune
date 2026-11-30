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
