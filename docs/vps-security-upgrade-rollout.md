# VPS security-upgrade guard rollout

The candidate replaces only the executable at `/usr/local/sbin/guarded-security-upgrade`.
The installed `apt-daily-upgrade.service.d/60-session-guard.conf` already runs that path under `/run/lock/stable-updates.lock`.
Its exit-75 retry is 15 minutes.
The daily apt timer and the weekly `server-stable-update.service` retain their existing schedules and wrappers.

## Preflight and installation

1. Run the offline policy tests in `tests/deploy/test_security_upgrade_window.py`.
   Verify `systemctl cat apt-daily-upgrade.service` shows the shared lock, the installed wrapper path, `RestartForceExitStatus=75` and `RestartSec=15min`.
2. Confirm the host's `apt.systemd.daily` updates `/var/lib/apt/periodic/upgrade-stamp` on successful `unattended-upgrade`.
   The wrapper uses that evidence because a skipped or failed unattended upgrade can still yield a successful daily-script exit.
3. Verify the activity probe against the target deployment before accepting it.

   ```sh
   sudo /usr/sbin/runuser -u agent -- /usr/bin/env HOME=/home/agent \
     /home/agent/apps/omnigent/current/venv/bin/python \
     deploy/local/security_upgrade_window.py --check
   ```

   Run from the candidate checkout.
   Exit 0 means all pages stayed idle during the 30-second confirmation.
   Exit 76 means verified activity.
   Exit 75 means the result is uncertain.
4. In an approved maintenance window, save the existing root-owned wrapper bytes outside the destination path.
   Acquire the existing stable-updates lock and hold it through atomic replacement.
   Install the candidate as root-owned mode 0755.
   The unit already points to that path, so the replacement requires no reload.
5. Inspect `journalctl -u apt-daily-upgrade.service` after normal scheduled runs.
   Verify activity starts a root-owned marker in `/var/lib/triune-security-upgrade/first-deferral` and leaves it unchanged on retry.
   At age 72 hours verified activity may proceed under apt's existing policy.
   An uncertain probe still defers.
   A successful apt pass clears the marker only if the upgrade stamp advances.

Use the timer and journal for post-install verification.
Executing the wrapper without `--check` or starting the unit can install packages.

## Rollback

Under the same lock, atomically restore the saved root-owned wrapper.
The old wrapper ignores the deferral marker.
Retain the marker for diagnosis and reconcile it against any successful apt passes during rollback before reusing it.
