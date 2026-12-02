#!/usr/bin/env bash
# Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
set -euo pipefail

lab_guest() {
    grep -Fqw 'triune.agent_slice_lab=1' /proc/cmdline ||
        grep -Fxq 'Triune disposable memory lab' /sys/class/dmi/id/product_name
}

if ((EUID != 0)) || ! lab_guest ||
    ! systemd-detect-virt --vm --quiet || systemd-detect-virt --container --quiet; then
    echo "Boot a marked disposable systemd VM before running this probe." >&2
    exit 2
fi
if ! grep -qw memory /sys/fs/cgroup/cgroup.controllers; then
    echo "The guest needs cgroup v2 with the memory controller enabled." >&2
    exit 2
fi

prefix="triuneisolation$$"
runner_slice="$prefix-runner.slice"
host="$prefix-host.service"
server="$prefix-server.service"
runner="$prefix-runner.service"
sibling="$prefix-sibling.service"
command="$prefix-command.service"
followup="$prefix-followup.service"
slice_file="/run/systemd/system/$runner_slice"

cleanup() {
    systemctl stop "$command" "$followup" "$sibling" "$runner" "$server" "$host" "$runner_slice" "$prefix.slice" || true
    systemctl reset-failed "$command" "$followup" 2>/dev/null || true
    rm -f "$slice_file"
    systemctl daemon-reload
}
trap cleanup EXIT

cat >"$slice_file" <<'UNIT'
[Slice]
MemoryHigh=384M
MemoryMax=512M
UNIT
systemctl daemon-reload

systemd-run --quiet --unit="$host" --property=Type=exec /usr/bin/sleep 180
systemd-run --quiet --unit="$server" --property=Type=exec /usr/bin/sleep 180
systemd-run --quiet --slice="$runner_slice" --unit="$runner" --property=Type=exec /usr/bin/sleep 180
systemd-run --quiet --slice="$runner_slice" --unit="$sibling" --property=Type=exec /usr/bin/sleep 180

snapshot_pids() {
    for unit in "$host" "$server" "$runner" "$sibling"; do
        local pid
        pid=$(systemctl show -p MainPID --value "$unit")
        [[ "$pid" =~ ^[1-9][0-9]*$ ]] || return 1
        kill -0 "$pid" || return 1
        printf '%s %s\n' "$unit" "$pid"
    done
}

pids_before=$(snapshot_pids)
budget_group=$(systemctl show -p ControlGroup --value "$runner_slice")
[[ "$budget_group" == "/$prefix.slice/$runner_slice" ]]
[[ $(cat "/sys/fs/cgroup$budget_group/memory.high") == 402653184 ]]
[[ $(cat "/sys/fs/cgroup$budget_group/memory.max") == 536870912 ]]
command_group="$budget_group/$command"

systemd-run --quiet --slice="$runner_slice" --unit="$command" \
    --property=Type=exec --property=RuntimeMaxSec=90s --property=OOMPolicy=kill \
    --property=StandardError=journal+console \
    --property=MemoryHigh=96M --property=MemoryMax=128M --property=MemorySwapMax=0 \
    /usr/bin/python3 -c '
from pathlib import Path
import subprocess
import sys

group = Path("/sys/fs/cgroup" + sys.argv[1])
assert Path("/proc/self/cgroup").read_text().strip() == "0::" + sys.argv[1]
assert (group / "memory.high").read_text().strip() == "100663296"
assert (group / "memory.max").read_text().strip() == "134217728"
assert (group / "memory.swap.max").read_text().strip() == "0"
allocator = """
import os

page_size = os.sysconf("SC_PAGE_SIZE")
blocks = []
for _ in range(48):
    block = bytearray(4 * 1024**2)
    for offset in range(0, len(block), page_size):
        block[offset] = 1
    blocks.append(block)
"""
subprocess.run([sys.executable, "-c", allocator], check=True)
' "$command_group"

# This exercises both gates without waiting indefinitely for memory.high to
# permit more faults. Once the leaf actually throttles, lift its soft limit
# up to its existing hard limit. The runner and sibling limits stay in place.
for _ in $(seq 1 60); do
    if ! systemctl is-active --quiet "$command"; then break; fi
    if awk '$1 == "high" && $2 > 0 { high = 1 } END { exit !high }' \
        "/sys/fs/cgroup$command_group/memory.events" 2>/dev/null; then
        echo "Command hit its 96 MiB soft limit."
        systemctl set-property --runtime "$command" MemoryHigh=128M
        break
    fi
    sleep 0.5
done
for _ in $(seq 1 70); do
    if ! systemctl is-active --quiet "$command"; then break; fi
    sleep 1
done

journalctl --sync
systemctl show "$command" -p Result -p ExecMainCode -p ExecMainStatus
if [[ $(systemctl show -p Result --value "$command") != oom-kill ]]; then
    journalctl -b -u "$command" -n 12 --no-pager >&2
    exit 1
fi
journalctl -k -b --no-pager | grep -F "oom_memcg=$command_group,"
[[ $(snapshot_pids) == "$pids_before" ]]
systemd-run --quiet --wait --pipe --slice="$runner_slice" --unit="$followup" \
    --property=Type=exec --property=RuntimeMaxSec=5s /usr/bin/printf 'Sibling command completed.\n'
printf '%s\n' "$pids_before"
echo "Command exceeded its 128 MiB memory limit."
