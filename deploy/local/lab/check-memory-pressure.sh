#!/usr/bin/env bash
# Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
set -euo pipefail

if (( EUID != 0 )) || ! systemd-detect-virt --vm --quiet ||
    systemd-detect-virt --container --quiet ||
    ! grep -Fxq 'Triune disposable memory lab' /sys/class/dmi/id/product_name; then
    echo "Use the marked disposable VM to run the pressure test." >&2
    exit 2
fi
package=/run/triune-memory-lab-payload.deb
[[ $(dpkg-deb -f "$package" Package) == systemd-oomd ]]
dpkg -i "$package"
systemctl stop systemd-oomd.service

# Limit monitoring to the test slice. Existing distro defaults can watch root.
mkdir -p /run/systemd/system/-.slice.d /run/systemd/system/user@.service.d
ln -sf /dev/null /run/systemd/system/-.slice.d/10-oomd-root-slice-defaults.conf
ln -sf /dev/null /run/systemd/system/user@.service.d/10-oomd-user-service-defaults.conf
mkdir -p /run/systemd/oomd.conf.d
cat >/run/systemd/oomd.conf.d/99-triune-memory-lab.conf <<'UNIT'
[OOM]
DefaultMemoryPressureDurationSec=5
UNIT

workload=triunepressure.slice
offender=triune-pressure-offender.service
sibling=triune-pressure-sibling.service
host=triune-pressure-host.service
server=triune-pressure-server.service
swap_file=$(mktemp /var/tmp/triune-pressure-swap.XXXXXX)
cleanup() {
    systemctl stop "$offender" "$sibling" "$host" "$server" systemd-oomd.service || true
    swapoff "$swap_file" || true
    rm -f -- "$swap_file"
}
trap cleanup EXIT
dd if=/dev/zero of="$swap_file" bs=1M count=192 status=none
chmod 0600 "$swap_file"
mkswap "$swap_file"
swapon "$swap_file"

cat >"/run/systemd/system/$workload" <<'UNIT'
[Slice]
ManagedOOMMemoryPressure=kill
ManagedOOMMemoryPressureLimit=1%
MemoryMax=360M
UNIT
systemctl daemon-reload
systemctl start systemd-oomd.service "$workload"
for unit in "$host" "$server"; do
    systemd-run --quiet --unit="$unit" --property=Type=exec /usr/bin/sleep 120
done
systemd-run --quiet --slice="$workload" --unit="$sibling" --property=Type=exec /usr/bin/sleep 120

snapshot_pids() {
    local unit pid
    for unit in "$host" "$server" "$sibling"; do
        pid=$(systemctl show -p MainPID --value "$unit")
        [[ "$pid" =~ ^[1-9][0-9]*$ ]]
        kill -0 "$pid"
        printf '%s %s\n' "$unit" "$pid"
    done
}
before=$(snapshot_pids)
oomctl dump
systemd-run --quiet --slice="$workload" --unit="$offender" \
    --property=Type=exec --property=MemoryHigh=96M --property=MemoryMax=240M \
    --property=MemorySwapMax=176M --property=RuntimeMaxSec=60s /usr/bin/python3 -c '
data = bytearray(176 * 1024 * 1024)
while True:
    for offset in range(0, len(data), 4096):
        data[offset] ^= 1
'

for _ in $(seq 1 50); do
    if ! systemctl is-active --quiet "$offender"; then break; fi
    sleep 1
done
journalctl --sync
journalctl -b -u systemd-oomd.service --no-pager -o cat |
    grep -F "Killed /$workload/$offender"
[[ $(snapshot_pids) == "$before" ]]
systemd-run --quiet --wait --pipe --slice="$workload" --property=Type=exec /usr/bin/true
printf '%s\n' "$before"
echo "Pressure killed the offending workload. Test host, server and sibling survived."
