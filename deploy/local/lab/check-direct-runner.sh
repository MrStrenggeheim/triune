#!/usr/bin/env bash
# Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
# Attach the fixture staged by stage-direct-runner.sh with run-guest.sh --payload-dir.
set -euo pipefail

if ((EUID != 0)) ||
    ! grep -Fxq 'Triune disposable memory lab' /sys/class/dmi/id/product_name ||
    ! systemd-detect-virt --vm --quiet || systemd-detect-virt --container --quiet; then
    echo "Boot a marked disposable systemd VM before running this probe." >&2
    exit 2
fi

payload=/mnt/triune-runner-lab
mkdir -p "$payload"
mount -o ro,nosuid,nodev LABEL=triune_runner_lab "$payload"

useradd --create-home runnerlab
uid=$(id -u runnerlab)
loginctl enable-linger runnerlab
systemctl start "user@$uid.service"
runtime="/run/user/$uid"
if [[ ! -S "$runtime/bus" ]]; then
    echo "Guest systemd user manager has no D-Bus socket at $runtime/bus." >&2
    exit 1
fi

status=0
probe="$payload/direct_runner_probe.py"
pythonpath="$payload/source:$payload/dependencies"
runner_max=201326592
probe_args=()
if [[ -d "$payload/nested-command" ]]; then
    probe="$payload/nested-command/nested_runner_probe.py"
    pythonpath="$payload/nested-command:$pythonpath"
    runner_max=268435456
    if [[ -f "$payload/nested-command/aggregate" ]]; then
        probe_args=(aggregate)
    fi
fi
runuser -u runnerlab -- env -i \
    "PATH=/usr/bin:/bin" "HOME=/home/runnerlab" "USER=runnerlab" \
    "XDG_RUNTIME_DIR=$runtime" "DBUS_SESSION_BUS_ADDRESS=unix:path=$runtime/bus" \
    systemd-run --user --wait --pipe --collect --property=Type=exec \
    --working-directory=/home/runnerlab \
    --setenv=OMNIGENT_DATA_DIR=/home/runnerlab/data \
    --setenv=PYTHONPATH="$pythonpath" \
    --setenv=TRIUNE_RUNNER_SCOPE_SLICE=triunelab-runner.slice \
    --setenv=TRIUNE_RUNNER_SCOPE_MEMORY_MAX_BYTES="$runner_max" \
    /usr/bin/python3 -B -P "$probe" "${probe_args[@]}" || status=$?

if (( status != 0 )) && [[ -d /home/runnerlab/data/logs/runner ]]; then
    find /home/runnerlab/data/logs/runner -type f -name '*.log' -exec tail -n 25 -v {} +
fi
if (( status == 0 && ${#probe_args[@]} == 0 )) && [[ -d "$payload/nested-command" ]]; then
    journalctl --sync
    journalctl -k -b --no-pager | grep -F 'triune-lab-command.scope,' || status=$?
fi
# A failed probe may still have an exiting runner using the disk until poweroff.
umount -l "$payload"
exit "$status"
