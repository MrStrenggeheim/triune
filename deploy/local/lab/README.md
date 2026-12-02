# Disposable VM command-memory probe

This probe tests a systemd slice for a runner and a separate cgroup for a command.
The runner slice has a 384 MiB soft limit and a 512 MiB hard limit.
One command requests up to 192 MiB inside a service with a 96 MiB soft limit, a 128 MiB hard limit and zero swap.
After the guest observes throttling, the probe raises only the command's soft limit to its 128 MiB hard limit to exercise the kernel kill.
Keep the test host and server services outside the runner slice.

Boot a clean, disposable Linux VM with systemd, cgroup v2, Python 3 and the kernel argument `triune.agent_slice_lab=1`.
Use an isolated guest with its own disk and no production mounts, credentials or agents.
Copy this directory into the guest and run `sudo ./check-command-memory.sh`.

The probe requires systemd's `oom-kill` result, a kernel OOM record naming the command cgroup, unchanged test host/server/runner/sibling PIDs and a successful follow-up command in the runner slice.
Record the guest kernel and systemd versions alongside the probe output.
The guest probe creates a temporary slice and synthetic services.
Its final line describes the failure a runner would report to chat.

## Reuse the local guest

The VPS checkout caches an Ubuntu 24.04 minimal image and extracted QEMU packages under `artifacts/agent-memory-lab/`.
The guest image is verified against the Ubuntu cloud-image SHA-256 manifest and kept read-only.
Package extraction uses the host's configured APT repositories without installing packages into the host.

From the repository root, run:

```sh
deploy/local/lab/run-guest.sh \
  artifacts/agent-memory-lab/qemu \
  artifacts/agent-memory-lab/ubuntu-24.04-minimal-cloudimg-amd64.img
```

The launcher uses QEMU software emulation with one vCPU, 640 MiB of guest RAM, and a 64 MiB translation cache.
It requires a user systemd scope capped at 1.5 GiB and disables host swap for that scope.
The guest's only network interface connects to a virtual hub with no uplink.
QEMU has no host mounts.
Each run boots a fresh disk overlay and removes it on exit.
The launcher marks its guest through SMBIOS and starts the probe after local cloud-init, so it only needs one boot.
Pass a third argument to run a different local probe script inside the same guest boundary.
The console prints `TRIUNE_MEMORY_LAB_EXIT=0` on success.

## Test sustained pressure in the guest

Download the Ubuntu `systemd-oomd` package matching the guest's systemd release into the lab's `guest-packages/` directory.
The host only reads the package metadata and places the bytes on the read-only seed disk.
The marked guest installs the package, creates guest-local swap, and limits pressure monitoring to the test slice.

```sh
deploy/local/lab/run-guest.sh \
  artifacts/agent-memory-lab/qemu \
  artifacts/agent-memory-lab/ubuntu-24.04-minimal-cloudimg-amd64.img \
  deploy/local/lab/check-memory-pressure.sh \
  artifacts/agent-memory-lab/guest-packages/systemd-oomd_*.deb
```

The probe requires an oomd journal entry for the offending leaf, unchanged test host, server and sibling PIDs, and a successful follow-up in the slice.

## Triune integration acceptance

| Launch path | Required guest evidence |
| --- | --- |
| Direct runner | Host starts the runner in its budget while keeping its original parent/watch semantics. |
| Forked runner | The zygote stays outside individual runner budgets and the child enters its budget before starting work. |
| tmux | Start the pane from its intended workload boundary and confirm the pane's cgroup using its PID. |
| Native subprocess | Confirm the harness and spawned command reach the intended leaf while preserving expected harness and session recovery. |

Run each path with a disposable Triune deployment and synthetic data.
Record the offending leaf's cgroup and local OOM record, the error in its chat, sibling responsiveness and unchanged Triune host and server PIDs.
Confirm the same runner can perform follow-up work and shared runtimes remain usable.
A successful synthetic probe establishes the kernel boundary for its fixtures.
Triune launch placement and failure reporting require the separate integration run.
Measure representative command peaks and concurrent headroom before selecting production limits.
