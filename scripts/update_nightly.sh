#!/usr/bin/env bash
# Modified for Triune.
# Install the newest nightly from an operator-selected Triune Git repository.
#
# Set TRIUNE_REPO to a trusted HTTPS Git URL publishing Triune tags of the
# form vX.Y.Z.devYYYYMMDD, including both SDKs in the same source tree.
# No public nightly feed is assumed. Set this variable in cron as well.
#
# Requirements: git, uv, and Node.js 22.13+ with pnpm (the wheel build
# compiles the web UI and fails with an actionable message if they are
# missing).
#
# Idempotent: exits fast when the newest nightly is already installed,
# so it is safe to run from cron, e.g. daily at 9am:
#   0 9 * * * bash /path/to/update_nightly.sh >> "$HOME/.triune-nightly.log" 2>&1

set -euo pipefail

: "${TRIUNE_REPO:?Set TRIUNE_REPO to a trusted Triune Git URL with nightly tags}"
# Pinning the interpreter keeps uv reusing the existing
# tool environment instead of recreating it (which removes the working
# install before the new wheel is built, so a build failure leaves none).
PYTHON_VERSION="${TRIUNE_PYTHON_VERSION:-3.12}"

# Keep reading after the first match so pipefail still reports Git errors.
tag=$(git ls-remote --tags --refs --sort=-v:refname -- "$TRIUNE_REPO" 'refs/tags/v*.dev*' \
  | sed -nE 's|^.*refs/tags/(v[0-9]+\.[0-9]+\.[0-9]+\.dev[0-9]{8})$|\1|p' \
  | sed -n '1p')
if [ -z "$tag" ]; then
  echo "update_nightly: no Triune nightly tags found in TRIUNE_REPO" >&2
  exit 1
fi

# Skip the (slow, web-UI-building) reinstall when already current.
if command -v triune >/dev/null 2>&1 \
  && triune --version 2>/dev/null | grep -qF "${tag#v}"; then
  echo "update_nightly: already on ${tag}"
  exit 0
fi

echo "update_nightly: installing ${tag}"
uv tool install --reinstall --python "$PYTHON_VERSION" \
  --with "triune-client @ git+${TRIUNE_REPO}@${tag}#subdirectory=sdks/python-client" \
  --with "triune-ui-sdk @ git+${TRIUNE_REPO}@${tag}#subdirectory=sdks/ui" \
  "triune @ git+${TRIUNE_REPO}@${tag}"
triune --version
