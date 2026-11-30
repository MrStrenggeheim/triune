# Disposable VM command-memory probe

This probe tests a systemd slice for a runner and a separate cgroup for a command.
The runner slice has a 384 MiB soft limit and a 512 MiB hard limit.
One command requests up to 192 MiB inside a service with a 96 MiB soft limit, a 128 MiB hard limit and zero swap.
Keep the test host and server services outside the runner slice.

Boot a clean, disposable Linux VM with systemd, cgroup v2, Python 3 and the kernel argument `triune.agent_slice_lab=1`.
Use an isolated guest with its own disk and no production mounts, credentials or agents.
Copy this directory into the guest and run `sudo ./check-command-memory.sh`.

The probe requires systemd's `oom-kill` result, a kernel OOM record naming the command cgroup, unchanged test host/server/runner/sibling PIDs and a successful follow-up command in the runner slice.
Record the guest kernel and systemd versions alongside the probe output.
The guest probe creates a temporary slice and synthetic services.
Its final line describes the failure a runner would report to chat.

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
