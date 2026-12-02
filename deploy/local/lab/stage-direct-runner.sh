#!/usr/bin/env bash
# Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
set -euo pipefail

if (( $# < 2 || $# > 3 )) ||
    { (( $# == 3 )) && [[ $3 != --nested-command && $3 != --aggregate ]]; }; then
    echo "Usage: $0 PYTHON_3_12_VENV NEW_PAYLOAD_DIRECTORY [--nested-command | --aggregate]" >&2
    exit 2
fi

lab=$(dirname -- "$(realpath -- "$0")")
repo=$(realpath -- "$lab/../../..")
packages=$(realpath -e -- "$1/lib/python3.12/site-packages")
payload=$2
mkdir -m 0755 -- "$payload"
mkdir -- "$payload/source" "$payload/dependencies"

# Copy source and installed packages without symlinks, editable hooks, or local configuration.
rsync -r --no-links --exclude=__pycache__ --exclude=web_static --exclude=static \
    --exclude='.*' --exclude='*.pem' --exclude='*.key' \
    "$repo/omnigent" "$repo/sdks/python-client/omnigent_client" "$repo/sdks/ui/omnigent_ui_sdk" \
    "$payload/source/"

rsync -r --no-links --exclude=__pycache__ --exclude='.*' --exclude='*.pth' \
    --exclude='__editable__*' --exclude=direct_url.json --exclude='/_pytest/' \
    --exclude='/playwright*/' --exclude='/moto*/' --exclude='/botocore*/' \
    --exclude='/boto3*/' --exclude='/grpc_tools*/' --exclude='/claude_agent_sdk/_bundled/' \
    --include='/certifi/cacert.pem' --exclude='*.pem' --exclude='*.key' \
    "$packages/" "$payload/dependencies/"

cp -- "$lab/direct_runner_probe.py" "$payload/"
if (( $# == 3 )); then
    mkdir -- "$payload/nested-command"
    cp -- "$lab/nested-command/"*.py "$payload/nested-command/"
    if [[ $3 == --aggregate ]]; then
        touch -- "$payload/nested-command/aggregate"
    fi
fi

# The source and its bytecode share one immutable ISO. Avoid recompiling under TCG.
"$1/bin/python" -m compileall -q --invalidation-mode unchecked-hash \
    -s "$payload" -p /mnt/triune-runner-lab "$payload/source" "$payload/dependencies"
