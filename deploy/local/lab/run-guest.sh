#!/usr/bin/env bash
# Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
set -euo pipefail

if (( $# < 2 || $# > 5 )) || { (( $# == 5 )) && [[ $4 != --payload-dir ]]; }; then
    echo "Usage: $0 QEMU_ROOT BASE_CLOUD_IMAGE [PROBE_SCRIPT [GUEST_DEB | --payload-dir DIRECTORY]]" >&2
    exit 2
fi
qemu_root=$(realpath -- "$1")
base_image=$(realpath -- "$2")
lab_source=$(dirname -- "$(realpath -- "$0")")
probe=$(realpath -- "${3:-$lab_source/check-command-memory.sh}")
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
export LD_LIBRARY_PATH="$qemu_root/usr/lib/x86_64-linux-gnu"
export QEMU_MODULE_DIR="$qemu_root/usr/lib/x86_64-linux-gnu/qemu"
qemu="$qemu_root/usr/bin/qemu-system-x86_64"
qemu_img="$qemu_root/usr/bin/qemu-img"

"$qemu_img" create -q -f qcow2 -F qcow2 -b "$base_image" "$work/disk.qcow2"
mkdir -- "$work/seed"
printf 'instance-id: triune-memory-lab\nlocal-hostname: triune-memory-lab\n' > "$work/seed/meta-data"
cat > "$work/seed/network-config" <<'YAML'
version: 2
ethernets:
  isolated:
    match:
      macaddress: "52:54:00:74:72:69"
    addresses: ["192.0.2.2/24"]
    optional: true
YAML
cat > "$work/seed/user-data" <<'YAML'
#cloud-config
ssh_pwauth: false
disable_root: true
ssh_genkeytypes: []
cloud_init_modules: [bootcmd, write_files]
cloud_config_modules: [runcmd]
cloud_final_modules: [scripts_user]
bootcmd:
  - [systemctl, mask, --now, pollinate.service, snapd.service, snapd.seeded.service]
write_files:
  - path: /etc/systemd/system/triune-memory-lab.service
    content: |
      [Unit]
      ConditionVirtualization=qemu
      After=systemd-journald.service
      [Service]
      Type=oneshot
      ExecStart=/bin/bash -c 'uname -r; systemd --version; /usr/local/bin/triune-command-memory-probe; result=$?; echo TRIUNE_MEMORY_LAB_EXIT=$result; systemctl --no-block poweroff; exit $result'
      StandardOutput=journal+console
      StandardError=journal+console
YAML
printf '  - path: /usr/local/bin/triune-command-memory-probe\n    permissions: "0755"\n    encoding: b64\n    content: %s\n' \
    "$(base64 -w0 -- "$probe")" >> "$work/seed/user-data"
if (( $# == 4 )); then
    dpkg-deb --info "$4" >/dev/null
    printf '  - path: /run/triune-memory-lab-payload.deb\n    permissions: "0600"\n    encoding: b64\n    content: %s\n' \
        "$(base64 -w0 -- "$4")" >> "$work/seed/user-data"
fi
cat >> "$work/seed/user-data" <<'YAML'
runcmd:
  - [systemctl, --no-block, start, triune-memory-lab.service]
YAML
"$qemu_root/usr/bin/genisoimage" -quiet -volid cidata -joliet -rock \
    -output "$work/seed.iso" "$work/seed"
payload_drive=()
guest_timeout=540s
if (( $# == 5 )); then
    payload=$(realpath -- "$5")
    [[ -d "$payload" ]] || { echo "Payload must be a staged directory." >&2; exit 2; }
    "$qemu_root/usr/bin/genisoimage" -quiet -volid triune_runner_lab -rock \
        -output "$work/payload.iso" "$payload"
    payload_drive=(-drive "file=$work/payload.iso,if=virtio,format=raw,readonly=on")
    guest_timeout=720s
fi

# A single-port virtual hub gives cloud-init a link without connecting to a network.
# No host mounts or monitor are present. Only the disk overlay is writable.
heavy-job -- systemd-run --user --scope --quiet --collect \
    -p MemoryMax=1536M -p MemorySwapMax=0 -p CPUQuota=100% \
    timeout --kill-after=10s "$guest_timeout" "$qemu" \
    -machine q35 -accel tcg,tb-size=64 -cpu max -smp 1 -m 640 \
    -smbios "type=1,product=Triune disposable memory lab" \
    -L "$qemu_root/usr/share/qemu" -bios "$qemu_root/usr/share/seabios/bios-256k.bin" \
    -nodefaults -display none -serial stdio -monitor none \
    -netdev hubport,id=isolated,hubid=0 \
    -device virtio-net-pci,netdev=isolated,mac=52:54:00:74:72:69,romfile= \
    -drive "file=$work/disk.qcow2,if=virtio,format=qcow2,cache=none" \
    -drive "file=$work/seed.iso,if=virtio,format=raw,readonly=on" \
    "${payload_drive[@]}" \
    | tee "$work/console.log"
rg -q 'TRIUNE_MEMORY_LAB_EXIT=0' "$work/console.log"
