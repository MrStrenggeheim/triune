#!/bin/sh

# Modified for Triune: install this repository, never the upstream package.
#
# Installs Triune with matching SDKs from the latest published GitHub release.
# Without a release it builds this repository's main branch from source.
#
# Options:
#   --version X   install a specific published release
#   --source      build main from source (requires Node 22.13+ and pnpm)
#   --repo URL    build that repository and ref from source, e.g. URL@branch
#   --extra NAME  install optional extras (repeatable or comma-separated)
#   --start       start Triune without opening a browser and offer access options in a terminal
#   --access MODE choose local, ssh or tailscale with --start (sharing needs confirmation)
#   --non-interactive, --verbose
#
# uv and git (only for source builds) are required; the installer offers to install
# them if missing. Node/npm are needed by the Claude/Codex/Pi harnesses, tmux
# by their terminal launchers, and bubblewrap (Linux only) to OS-sandbox those
# terminals — missing ones are warnings, not errors, unless building from
# source.

set -eu

PACKAGE_NAME="triune"
VERSION=
EXTRAS=
# Published releases and the source fallback; --repo selects another source.
RELEASE_REPO=MrStrenggeheim/triune
DEFAULT_SOURCE=https://github.com/MrStrenggeheim/triune.git@main
REPO_URL=
FORCE_SOURCE=false
RELEASE_TAG=
RELEASE_DIR=
BUILD_COMMIT=
PYTHON_VERSION="3.12"
# Web UI build toolchain; PNPM_VERSION matches package.json packageManager.
NODE_MIN_VERSION=22.13
PNPM_VERSION=11.15.1
NVM_VERSION=v0.40.3
MISSING_TOOLS=
SANDBOX_NOTE=
INSTALL_URL=
NON_INTERACTIVE=false
START=false
ACCESS=
VERBOSE=false
CALLER_PATH="$PATH"
LEDGER_PROFILE=
ESC=$(printf '\033')
RESET=
BOLD=
DIM=
ACCENT=
GREEN=
YELLOW=
RED=

use_terminal_ui() {
  [ -t 1 ] && [ "${TERM:-}" != "dumb" ]
}

init_style() {
  if use_terminal_ui && [ -z "${NO_COLOR:-}" ]; then
    RESET="${ESC}[0m"
    BOLD="${ESC}[1m"
    DIM="${ESC}[2m"
    # Triune mark color (#7869B9) from web/platform-assets/README.md.
    ACCENT="${ESC}[38;2;120;105;185m"
    GREEN="${ESC}[32m"
    YELLOW="${ESC}[33m"
    RED="${ESC}[31m"
  fi
}

# Modified for Triune; the same three tilted strokes identify the product.
print_banner() {
  use_terminal_ui || return 0
  printf '%s/// Triune%s\n' "$ACCENT" "$RESET"
}

usage() {
  printf 'Usage: install_oss.sh [--start [--access local|ssh|tailscale]] [--non-interactive] [--verbose] [--version X | --source | --repo URL] [--extra NAME]\n'
}

step() {
  printf '%s==>%s %s\n' "$ACCENT" "$RESET" "$1"
}

# Keep successful checks in logs and --verbose output.
detail() {
  if [ "$VERBOSE" = true ] || ! use_terminal_ui; then
    step "$1"
  fi
}

verbose() {
  if [ "$VERBOSE" = true ]; then
    printf '%sDEBUG:%s %s\n' "$DIM" "$RESET" "$1" >&2
  fi
}

warn() {
  printf '%sWARNING:%s %s\n' "$YELLOW" "$RESET" "$1" >&2
}

fail() {
  printf '%sERROR:%s %s\n' "$RED" "$RESET" "$1" >&2
  exit 1
}

spinner_frame() {
  case $(($1 % 4)) in
    0) printf '-' ;;
    1) printf '%s' "\\" ;;
    2) printf '|' ;;
    *) printf '/' ;;
  esac
}

run_with_spinner() {
  label="$1"
  shift

  if [ "$VERBOSE" = true ]; then
    verbose "Running: $*"
    "$@"
    return
  fi

  if ! use_terminal_ui; then
    "$@"
    return
  fi

  log_file="${TMPDIR:-/tmp}/triune-oss-installer.$$.log"
  status_file="${TMPDIR:-/tmp}/triune-oss-installer.$$.status"
  rm -f "$log_file" "$status_file"

  (
    # A release check can call fail (exit). Always let this process report its status.
    if ( "$@" ) >"$log_file" 2>&1; then
      printf '0\n' >"$status_file"
    else
      printf '%s\n' "$?" >"$status_file"
    fi
  ) &
  command_pid=$!

  frame=0
  while [ ! -f "$status_file" ]; do
    spinner="$(spinner_frame "$frame")"
    printf '\r\033[K%s%s%s %s%s%s' "$ACCENT" "$spinner" "$RESET" "$BOLD" "$label" "$RESET"
    frame=$((frame + 1))
    sleep 0.1
  done

  wait "$command_pid" 2>/dev/null || true
  status="$(cat "$status_file")"
  rm -f "$status_file"

  if [ "$status" = 0 ]; then
    printf '\r\033[K'
    rm -f "$log_file"
    return
  fi

  printf '\r\033[K'
  warn "$label failed"
  cat "$log_file" >&2
  rm -f "$log_file"
  return "$status"
}

parse_args() {
  while [ "$#" -gt 0 ]; do
    case "$1" in
      --start)
        START=true
        ;;
      --access)
        case "${2:-}" in
          local | ssh | tailscale) ACCESS="$2" ;;
          *) fail "Choose --access local, ssh or tailscale." ;;
        esac
        shift
        ;;
      --non-interactive)
        NON_INTERACTIVE=true
        ;;
      --verbose)
        VERBOSE=true
        ;;
      --source)
        FORCE_SOURCE=true
        ;;
      --repo)
        if [ "$#" -lt 2 ]; then
          usage >&2
          exit 1
        fi
        REPO_URL="$2"
        shift
        ;;
      --version)
        if [ "$#" -lt 2 ]; then
          usage >&2
          exit 1
        fi
        VERSION="$2"
        shift
        ;;
      --extra)
        if [ "$#" -lt 2 ]; then
          usage >&2
          exit 1
        fi
        # A retired extra can otherwise look like a successful base installation.
        case ",$2," in
          *,,* | *,[._-]* | *[._-],* | *[!A-Za-z0-9._,-]*) fail "Expected --extra NAME or a comma-separated list." ;;
        esac
        case "$(printf '%s' ",$2," | tr '[:upper:]' '[:lower:]')" in
          *,databricks,*) fail "This extra was retired. Choose a supported provider or database driver." ;;
        esac
        # Accumulate repeated flags into one comma-separated list; a value that
        # is itself comma-separated (--extra a,b) just concatenates cleanly.
        if [ -n "$EXTRAS" ]; then
          EXTRAS="$EXTRAS,$2"
        else
          EXTRAS="$2"
        fi
        shift
        ;;
      *)
        usage >&2
        exit 1
        ;;
    esac
    shift
  done

  if [ -n "$ACCESS" ] && [ "$START" = false ]; then
    fail "--access requires --start."
  fi
  if [ "$START" = true ] && can_prompt_access; then
    ACCESS="${ACCESS:-ask}"
  elif [ "$ACCESS" = tailscale ]; then
    fail "--access tailscale requires an interactive terminal to confirm sharing. Use --access local or --access ssh for unattended setup."
  fi
}

normalize_repo_url() {
  case "$REPO_URL" in
    https://github.com/*)
      github_archive_url
      ;;
    git+ssh://* | git+https://* | git+http://*)
      INSTALL_URL="$REPO_URL"
      ;;
    ssh://*)
      INSTALL_URL="git+$REPO_URL"
      ;;
    https://* | http://*)
      INSTALL_URL="git+$REPO_URL"
      ;;
    *@*:*)
      user_host="${REPO_URL%%:*}"
      repo_path="${REPO_URL#*:}"
      INSTALL_URL="git+ssh://$user_host/$repo_path"
      ;;
    *)
      fail "Unsupported --repo URL: $REPO_URL. Use https://..., ssh://..., or git@host:org/repo.git."
      ;;
  esac

  verbose "Repository install URL: $INSTALL_URL"
}

# Build GitHub sources from the commit's archive: it skips the full Git history.
github_archive_url() {
  repo_and_ref="${REPO_URL#https://github.com/}"
  ref=main
  case "$repo_and_ref" in
    *@*)
      ref="${repo_and_ref##*@}"
      repo_and_ref="${repo_and_ref%@*}"
      ;;
  esac
  repo_path="${repo_and_ref%.git}"
  if printf '%s' "$ref" | grep -Eq '^[0-9a-f]{40}$'; then
    BUILD_COMMIT="$ref"
  else
    # Prefer the peeled commit of an annotated tag over the tag object.
    BUILD_COMMIT="$(git ls-remote "https://github.com/$repo_path" "$ref" "$ref^{}" 2>/dev/null |
      awk '$2 ~ /\^\{\}$/ { peeled = $1 } NR == 1 { first = $1 } END { print (peeled != "" ? peeled : first) }')"
  fi
  [ -n "$BUILD_COMMIT" ] || fail "Could not resolve $ref in https://github.com/$repo_path."
  INSTALL_URL="https://github.com/$repo_path/archive/$BUILD_COMMIT.tar.gz"
}

# Pick a published release unless a source build was requested.
resolve_install_source() {
  if [ -z "$REPO_URL" ] && [ "$FORCE_SOURCE" = false ]; then
    if find_release; then
      detail "Using Triune release $RELEASE_TAG"
      return
    fi
    warn "No published Triune release found; building from source instead."
  fi
  [ -z "$VERSION" ] || fail "--version selects a published release and cannot be combined with --source or --repo."
  [ -n "$REPO_URL" ] || REPO_URL="$DEFAULT_SOURCE"
  ensure_git
  normalize_repo_url
}

# Only an absent latest release permits the automatic source fallback.
find_release() {
  if [ -n "$VERSION" ]; then
    case "$VERSION" in
      triune-*) RELEASE_TAG="$VERSION" ;;
      v*) RELEASE_TAG="triune-$VERSION" ;;
      *) RELEASE_TAG="triune-v$VERSION" ;;
    esac
  else
    latest_url="$(curl -fsSLo /dev/null -w '%{url_effective}' "https://github.com/$RELEASE_REPO/releases/latest")" ||
      fail "Could not check the latest Triune release. Retry or use --source to build main."
    case "$latest_url" in
      "https://github.com/$RELEASE_REPO/releases") return 1 ;;
      "https://github.com/$RELEASE_REPO/releases/tag/triune-v"*) RELEASE_TAG="${latest_url##*/releases/tag/}" ;;
      *) fail "Unexpected Triune release URL. Retry or use --source to build main." ;;
    esac
  fi
  # Match the tag and wheel contract in deploy/local/release_origin.py.
  release_version="${RELEASE_TAG#triune-v}"
  case "$release_version" in
    '' | [!0-9]* | *[!0-9A-Za-z.]*) fail "Invalid Triune release tag $RELEASE_TAG. Use --version X.Y.Z or --source." ;;
  esac
  [ "${#release_version}" -le 64 ] || fail "Triune release version is too long."
  RELEASE_DIR="$(mktemp -d "${TMPDIR:-/tmp}/triune-release.XXXXXX")" || fail "Could not create the release directory."
  curl -fsSL "$(release_asset_url SHA256SUMS)" -o "$RELEASE_DIR/SHA256SUMS" ||
    fail "Could not download SHA256SUMS for $RELEASE_TAG. Check https://github.com/$RELEASE_REPO/releases or use --source to build main."

  wheel_suffix="$release_version-py3-none-any.whl"
  backend_wheel="triune-$wheel_suffix"
  client_wheel="triune_client-$wheel_suffix"
  ui_wheel="triune_ui_sdk-$wheel_suffix"
  awk -v backend="$backend_wheel" -v client="$client_wheel" -v ui="$ui_wheel" '
    $0 == $1 "  " $2 && length($1) == 64 && $1 ~ /^[0-9a-f]+$/ { seen[$2]++ }
    END { exit !(NR == 3 && seen[backend] == 1 && seen[client] == 1 && seen[ui] == 1) }
  ' "$RELEASE_DIR/SHA256SUMS" ||
    fail "Incompatible release $RELEASE_TAG. SHA256SUMS must list exactly $backend_wheel, $client_wheel and $ui_wheel. Choose a matching release or rerun with --source to build main."
}

release_asset_url() {
  printf 'https://github.com/%s/releases/download/%s/%s' "$RELEASE_REPO" "$RELEASE_TAG" "$1"
}

# Download only the three validated names and verify every checksum.
download_release() {
  for wheel_name in "$backend_wheel" "$client_wheel" "$ui_wheel"; do
    curl -fsSL "$(release_asset_url "$wheel_name")" -o "$RELEASE_DIR/$wheel_name" ||
      fail "Could not download $wheel_name from release $RELEASE_TAG."
  done
  if command -v sha256sum >/dev/null 2>&1; then
    (cd "$RELEASE_DIR" && sha256sum -c --strict --quiet SHA256SUMS) || fail "Checksum mismatch in release $RELEASE_TAG."
  elif command -v shasum >/dev/null 2>&1; then
    (cd "$RELEASE_DIR" && shasum -a 256 -c --strict --quiet SHA256SUMS) || fail "Checksum mismatch in release $RELEASE_TAG."
  else
    fail "sha256sum or shasum is required to verify the release download."
  fi
}

cleanup_release_dir() {
  [ -z "$RELEASE_DIR" ] || rm -rf "$RELEASE_DIR"
}

# True only for a source build: that path builds the web UI with pnpm, so
# Node and pnpm are hard requirements. A release install needs neither.
building_from_source() {
  [ -n "$INSTALL_URL" ]
}

can_prompt_access() {
  [ "$NON_INTERACTIVE" = false ] && [ -t 1 ] && { [ -t 0 ] || has_tty; }
}

has_tty() {
  [ -t 0 ] 2>/dev/null </dev/tty
}

prompt_yes_no() {
  prompt="$1"

  if [ "$NON_INTERACTIVE" = true ]; then
    return 1
  fi

  if ! has_tty; then
    return 1
  fi

  printf '%s [Y/n] ' "$prompt" >/dev/tty
  if ! IFS= read -r answer </dev/tty; then
    answer=
  fi

  case "$answer" in
    "" | y | Y | yes | YES | Yes)
      return 0
      ;;
    *)
      return 1
      ;;
  esac
}

check_platform() {
  case "$(uname -s)" in
    Darwin | Linux)
      ;;
    *)
      fail "install_oss.sh supports macOS and Linux only."
      ;;
  esac
}

# uv performs every install. Only source builds need git.
check_prerequisites() {
  ensure_uv
}

ensure_git() {
  if command -v git >/dev/null 2>&1; then
    detail "git is available"
    return
  fi
  case "$(uname -s)" in
    Linux)
      install_cmd="$(linux_pkg_install_cmd git)"
      if [ -n "$install_cmd" ] && prompt_yes_no "git is required and not installed. Install it now ($install_cmd)?"; then
        # Run directly (not via run_with_spinner) so sudo can prompt for a password.
        sh -c "$install_cmd" || true
        command -v git >/dev/null 2>&1 && { step "git installed"; return; }
      fi
      ;;
    Darwin)
      warn "git is required. Install the Xcode command-line tools with: xcode-select --install"
      ;;
  esac
  fail "git is required. Install it, then rerun this installer."
}

# uv performs the install, so it's required; offer the official one-liner,
# and fall back to a fail-with-hint on decline/non-interactive/failure.
ensure_uv() {
  if command -v uv >/dev/null 2>&1; then
    TRIUNE_LEDGER_DEP_UV=preexisting
    export TRIUNE_LEDGER_DEP_UV
    detail "uv is available"
    return
  fi
  installer='curl -LsSf https://astral.sh/uv/install.sh | sh'
  if prompt_yes_no "uv is required and not installed. Install it now ($installer)?"; then
    run_with_spinner "install uv" sh -c "$installer" || true
    # uv's installer drops the binary in ~/.local/bin (or ~/.cargo/bin) and
    # wires PATH for *future* shells; pull it onto PATH for the rest of this run.
    if ! command -v uv >/dev/null 2>&1; then
      for d in "$HOME/.local/bin" "$HOME/.cargo/bin"; do
        if [ -x "$d/uv" ]; then
          PATH="$d:$PATH"
          export PATH
          break
        fi
      done
    fi
    if command -v uv >/dev/null 2>&1; then
      TRIUNE_LEDGER_DEP_UV=triune
      export TRIUNE_LEDGER_DEP_UV
      step "Installed uv"
      return
    fi
    fail "uv installed but is not on PATH — open a new shell and rerun this installer."
  fi
  fail "uv is required. Install from https://docs.astral.sh/uv/getting-started/installation/, then rerun."
}

# ── Harness toolchain ────────────────────────────────────────────────
#
# Node 22+/npm power the Claude/Codex/Pi harnesses and build the web UI.
# Published wheels already include the UI.

# Report a missing prereq: fatal when building from source, otherwise a warning.
require_or_warn() {
  if building_from_source; then
    fail "$1"
  fi
  warn "$1"
  note_missing "$2"
}

# Node 22.13+ matches setup.py's web UI build floor (pnpm 11 needs it).
node_is_supported() {
  command -v node >/dev/null 2>&1 &&
    node -e 'const [major, minor] = process.versions.node.split(".").map(Number); process.exit(major > 22 || (major === 22 && minor >= 13) ? 0 : 1)' >/dev/null 2>&1
}

# Offer a user-local Node.js 24 LTS through nvm; it needs no root and ships corepack.
install_node_with_nvm() {
  command -v bash >/dev/null 2>&1 || return 1
  prompt_yes_no "Install Node.js 24 LTS with nvm into ~/.nvm (no root needed)?" || return 1
  nvm_dir="${NVM_DIR:-$HOME/.nvm}"
  if [ ! -s "$nvm_dir/nvm.sh" ]; then
    run_with_spinner "install nvm $NVM_VERSION" sh -c \
      "curl -fsSL https://raw.githubusercontent.com/nvm-sh/nvm/$NVM_VERSION/install.sh | bash" || return 1
  fi
  step "Installing Node.js 24 with nvm"
  node_bin_dir="$(NVM_DIR="$nvm_dir" bash -c '. "$NVM_DIR/nvm.sh" >/dev/null && nvm install 24 >/dev/null 2>&1 && nvm alias default 24 >/dev/null && dirname "$(nvm which 24)"')" || return 1
  PATH="$node_bin_dir:$PATH"
  export PATH
  step "Installed Node.js $(node --version); new shells load it through nvm"
}

check_node() {
  if node_is_supported; then
    TRIUNE_LEDGER_DEP_NODE=preexisting
    export TRIUNE_LEDGER_DEP_NODE
    detail "Node.js $(node --version) is available"
    return
  fi
  if command -v node >/dev/null 2>&1; then
    problem="Node.js $(node --version) is older than $NODE_MIN_VERSION"
  else
    problem="Node.js is not installed"
  fi
  if install_node_with_nvm && node_is_supported; then
    return
  fi
  require_or_warn "$problem. Install Node.js $NODE_MIN_VERSION+ from https://nodejs.org or with nvm for agent CLIs and source builds." "Node.js $NODE_MIN_VERSION+"
}

# The source build needs pnpm, or corepack to fetch it; Node 25+ dropped corepack.
check_pnpm() {
  building_from_source || return 0
  if command -v pnpm >/dev/null 2>&1; then
    detail "pnpm is available"
    return
  fi
  if command -v corepack >/dev/null 2>&1; then
    detail "corepack is available (provides pnpm $PNPM_VERSION)"
    return
  fi
  if command -v npm >/dev/null 2>&1 &&
    prompt_yes_no "pnpm is missing (needed to build the web UI). Install pnpm $PNPM_VERSION with npm (no root needed)?"; then
    npm_prefix="$(npm prefix -g 2>/dev/null || true)"
    if [ -n "$npm_prefix" ] && [ -w "$npm_prefix" ] && { [ ! -e "$npm_prefix/lib/node_modules" ] || [ -w "$npm_prefix/lib/node_modules" ]; }; then
      run_with_spinner "install pnpm" npm install -g "pnpm@$PNPM_VERSION" || true
    else
      run_with_spinner "install pnpm into ~/.local" npm install -g --prefix "$HOME/.local" "pnpm@$PNPM_VERSION" || true
      path_contains "$HOME/.local/bin" || PATH="$HOME/.local/bin:$PATH"
      export PATH
    fi
  fi
  if command -v pnpm >/dev/null 2>&1; then
    detail "pnpm $(pnpm --version) is available"
    return
  fi
  fail "pnpm is required to build the web UI. Install it with: npm install -g pnpm@$PNPM_VERSION (or npm install -g --prefix ~/.local pnpm@$PNPM_VERSION), then rerun."
}

check_npm() {
  if command -v npm >/dev/null 2>&1; then
    TRIUNE_LEDGER_DEP_NPM=preexisting
    export TRIUNE_LEDGER_DEP_NPM
    detail "npm is available (installs the Claude/Codex/Pi harness CLIs on first run)"
  else
    require_or_warn "npm not found. Install npm with Node.js for the Claude/Codex/Pi CLIs." "npm"
  fi
}

# `triune claude` / `triune codex` launch through a local tmux terminal
# and won't start without it, so surface it up front and offer to install it.
# Emit the package-manager command that installs $1 on this Linux box, or
# nothing when no known package manager is present. Shared by the tmux and
# git install offers.
linux_pkg_install_cmd() {
  pkg="$1"
  if command -v apt-get >/dev/null 2>&1; then
    printf 'sudo apt-get install -y %s' "$pkg"
  elif command -v dnf >/dev/null 2>&1; then
    printf 'sudo dnf install -y %s' "$pkg"
  elif command -v yum >/dev/null 2>&1; then
    printf 'sudo yum install -y %s' "$pkg"
  elif command -v pacman >/dev/null 2>&1; then
    printf 'sudo pacman -S --noconfirm %s' "$pkg"
  elif command -v zypper >/dev/null 2>&1; then
    printf 'sudo zypper install -y %s' "$pkg"
  fi
}

check_tmux() {
  if command -v tmux >/dev/null 2>&1; then
    TRIUNE_LEDGER_DEP_TMUX=preexisting
    export TRIUNE_LEDGER_DEP_TMUX
    detail "tmux is available"
    return
  fi

  case "$(uname -s)" in
    Darwin)
      if command -v brew >/dev/null 2>&1; then
        if prompt_yes_no "tmux is missing (needed for \`triune claude\` / \`triune codex\`). Install it with brew?"; then
          run_with_spinner "brew install tmux" brew install tmux || warn "brew install tmux failed — install tmux manually before \`triune claude\`."
          command -v tmux >/dev/null 2>&1 && return
        fi
      fi
      warn "tmux not found — \`triune claude\` / \`triune codex\` need it. Install with: brew install tmux"
      ;;
    Linux)
      install_cmd="$(linux_pkg_install_cmd tmux)"
      if [ -n "$install_cmd" ] && prompt_yes_no "tmux is missing (needed for \`triune claude\` / \`triune codex\`). Install it now ($install_cmd)?"; then
        # Run directly (not via run_with_spinner) so sudo can prompt for a password.
        sh -c "$install_cmd" || warn "tmux install failed — run manually: $install_cmd"
        if command -v tmux >/dev/null 2>&1; then
          TRIUNE_LEDGER_DEP_TMUX=triune
          export TRIUNE_LEDGER_DEP_TMUX
          step "tmux installed"
          return
        fi
      fi
      if [ -n "$install_cmd" ]; then
        warn "tmux not found — \`triune claude\` / \`triune codex\` need it. Install with: $install_cmd"
      else
        warn "tmux not found — \`triune claude\` / \`triune codex\` need it. Install it with your package manager."
      fi
      ;;
  esac
  note_missing tmux
}

# Summarize missing tools once, keeping the install commands in their warnings.
note_missing() {
  MISSING_TOOLS="${MISSING_TOOLS}${MISSING_TOOLS:+, }$1"
}

# bwrap can be installed yet unusable, e.g. when AppArmor blocks user namespaces.
bwrap_is_usable() {
  bwrap --ro-bind / / --dev /dev --proc /proc true >/dev/null 2>&1
}

check_bwrap_usable() {
  if bwrap_is_usable; then
    detail "bubblewrap can sandbox agent terminals"
    return
  fi
  warn "bubblewrap is installed but cannot create a sandbox for this user (user namespaces are blocked, e.g. by Ubuntu's AppArmor policy)."
  SANDBOX_NOTE="Ask an administrator to allow bubblewrap user namespaces for agent terminals."
}

# The native `triune claude` / `triune codex` / `pi` harnesses wrap each
# agent terminal in a bubblewrap (`bwrap`) OS-sandbox; on Linux that isolation
# is mandatory and fail-loud, so a missing `bwrap` binary makes those terminals
# fail to start. macOS sandboxes with the built-in seatbelt backend and needs
# nothing here, so this check is Linux-only.
check_bubblewrap() {
  [ "$(uname -s)" = Linux ] || return 0

  if command -v bwrap >/dev/null 2>&1; then
    TRIUNE_LEDGER_DEP_BWRAP=preexisting
    export TRIUNE_LEDGER_DEP_BWRAP
    detail "bubblewrap (bwrap) is available"
    check_bwrap_usable
    return
  fi

  install_cmd="$(linux_pkg_install_cmd bubblewrap)"
  if [ -n "$install_cmd" ] && prompt_yes_no "bubblewrap is missing (needed to sandbox native \`triune claude\` / \`triune codex\` terminals). Install it now ($install_cmd)?"; then
    # Run directly (not via run_with_spinner) so sudo can prompt for a password.
    sh -c "$install_cmd" || warn "bubblewrap install failed — run manually: $install_cmd"
    if command -v bwrap >/dev/null 2>&1; then
      TRIUNE_LEDGER_DEP_BWRAP=triune
      export TRIUNE_LEDGER_DEP_BWRAP
      check_bwrap_usable
      return
    fi
  fi
  note_missing bubblewrap
  if [ -n "$install_cmd" ]; then
    warn "bubblewrap (bwrap) not found — native \`triune claude\` / \`triune codex\` terminals need it on Linux. Install with: $install_cmd"
  else
    warn "bubblewrap (bwrap) not found — native \`triune claude\` / \`triune codex\` terminals need it on Linux. Install it with your package manager."
  fi
}

install_triune() {
  # Extras apply to every install mode.
  extras_suffix=
  if [ -n "$EXTRAS" ]; then
    extras_suffix="[$EXTRAS]"
  fi
  # The SDK's prebuilt wheels embed a full Claude Code copy (about 380 MB); its
  # source package does not, and the SDK then uses the user's own `claude`.
  set -- --force -q --python "$PYTHON_VERSION" --no-binary-package claude-agent-sdk
  if building_from_source; then
    step "Installing Triune from source${extras_suffix:+ $extras_suffix}"
    # Pair the backend with the SDKs from the same source; uv tool install
    # does not apply the checkout's tool.uv.sources mapping.
    set -- "$@" \
      --with "triune-client @ ${INSTALL_URL}#subdirectory=sdks/python-client" \
      --with "triune-ui-sdk @ ${INSTALL_URL}#subdirectory=sdks/ui"
    target="${PACKAGE_NAME}${extras_suffix} @ ${INSTALL_URL}"
    if [ -n "$BUILD_COMMIT" ]; then
      TRIUNE_BUILD_COMMIT="$BUILD_COMMIT"
      export TRIUNE_BUILD_COMMIT
    fi
  else
    step "Installing Triune ${RELEASE_TAG#triune-v}${extras_suffix:+ $extras_suffix}"
    run_with_spinner "Downloading and verifying Triune" download_release
    set -- "$@" \
      --with "triune-client @ file://$RELEASE_DIR/$client_wheel" \
      --with "triune-ui-sdk @ file://$RELEASE_DIR/$ui_wheel"
    target="${PACKAGE_NAME}${extras_suffix} @ file://$RELEASE_DIR/$backend_wheel"
  fi
  run_with_spinner "Installing Triune" uv tool install "$@" "$target"
}

uv_tool_bin_dir() {
  uv tool dir --bin
}

path_contains() {
  dir="$1"

  case ":$PATH:" in
    *":$dir:"*)
      return 0
      ;;
    *)
      return 1
      ;;
  esac
}

pick_profile() {
  case "$(uname -s):${SHELL:-}" in
    Darwin:*/zsh)
      printf '%s/.zprofile\n' "$HOME"
      ;;
    Darwin:*/bash)
      printf '%s/.bash_profile\n' "$HOME"
      ;;
    Linux:*/zsh)
      printf '%s/.zshrc\n' "$HOME"
      ;;
    Linux:*/bash)
      printf '%s/.bashrc\n' "$HOME"
      ;;
    *)
      printf '%s/.profile\n' "$HOME"
      ;;
  esac
}

maybe_add_bin_to_path() {
  bin_dir="$1"

  if path_contains "$bin_dir"; then
    detail "$bin_dir is already on PATH"
    return
  fi

  escaped_bin="$(printf '%s' "$bin_dir" | sed 's/["$\\`]/\\&/g')"
  path_line="export PATH=\"$escaped_bin:\$PATH\""
  profile="$(pick_profile)"
  begin_marker="# >>> Triune installer >>>"
  end_marker="# <<< Triune installer <<<"

  warn "$bin_dir is not on PATH."
  if [ "$NON_INTERACTIVE" = true ]; then
    warn "Add it with: $path_line"
    return
  fi

  if [ -f "$profile" ] && grep -F "$begin_marker" "$profile" >/dev/null 2>&1; then
    if grep -F "$path_line" "$profile" >/dev/null 2>&1; then
      LEDGER_PROFILE="$profile"
      step "PATH is already configured in $profile"
      return
    fi
    fail "$profile already has a Triune installer block. Update it manually to: $path_line"
  fi

  if ! prompt_yes_no "Add $bin_dir to PATH in $profile?"; then
    warn "Skipping PATH update. Current shell can run: $path_line"
    return
  fi

  mkdir -p "${profile%/*}"
  {
    printf '\n%s\n' "$begin_marker"
    printf '%s\n' "$path_line"
    printf '%s\n' "$end_marker"
  } >>"$profile"
  LEDGER_PROFILE="$profile"
  step "Added $bin_dir to PATH in $profile"
}

write_install_ledger() {
  bin_dir="$1"
  cli_path="$bin_dir/triune"
  if [ -n "$LEDGER_PROFILE" ]; then
    TRIUNE_LEDGER_PROFILE="$LEDGER_PROFILE"
    export TRIUNE_LEDGER_PROFILE
  fi
  ledger_command_path="$PATH"
  if ! path_contains "$bin_dir"; then
    ledger_command_path="$bin_dir:$PATH"
  fi
  if PATH="$ledger_command_path" "$cli_path" _internal write-ledger --from-env >/dev/null 2>&1; then
    detail "Recorded install ledger"
  else
    warn "Could not write install ledger; uninstall can backfill it later."
  fi
}

verify_triune() {
  bin_dir="$1"
  cli_path="$bin_dir/triune"

  if [ ! -x "$cli_path" ]; then
    fail "Expected an executable at $cli_path. Check the uv tool installation."
  fi

  # Help draws a second banner on interactive stderr. Keep diagnostics visible.
  TRIUNE_NO_BANNER=1 "$cli_path" --help >/dev/null
  detail "Verified $cli_path"
}

# The installer may have put uv on its own PATH without changing the caller's.
print_next_steps() {
  bin_dir="$1"
  command_prefix=
  if [ "$(PATH="$CALLER_PATH" command -v triune || true)" != "$bin_dir/triune" ] && [ -x "$bin_dir/triune" ]; then
    quoted_bin="$(printf '%s' "$bin_dir" | sed "s/'/'\\\\''/g")"
    command_prefix="PATH='$quoted_bin':\"\$PATH\" "
  fi
  open_flag=
  if [ -n "${SSH_CONNECTION:-}${SSH_CLIENT:-}${SSH_TTY:-}" ]; then
    open_flag=" --no-open"
  fi

  printf 'Start Triune with\n  %s%s%striune start --server ""%s%s\n' "$BOLD" "$ACCENT" "$command_prefix" "$open_flag" "$RESET"
}

start_triune() {
  set -- "$1/triune" start --server "" --no-open
  if [ "$NON_INTERACTIVE" = true ]; then
    set -- "$@" --non-interactive
  fi
  if [ -n "$ACCESS" ]; then
    set -- "$@" --access "$ACCESS"
  fi

  # With curl | sh, stdin carries the installer body and must never answer a prompt.
  if [ -z "$ACCESS" ] || [ "$ACCESS" = local ] || ! can_prompt_access; then
    "$@" </dev/null
  elif [ -t 0 ]; then
    "$@"
  else
    "$@" </dev/tty
  fi
}

finish_install() {
  bin_dir="$1"
  printf '%sTriune installed successfully.%s\n' "$GREEN" "$RESET"
  if [ -n "$MISSING_TOOLS" ]; then
    printf '%sFor agent terminals, install %s.%s\n' "$YELLOW" "$MISSING_TOOLS" "$RESET"
  fi
  if [ -n "$SANDBOX_NOTE" ]; then
    printf '%s%s%s\n' "$YELLOW" "$SANDBOX_NOTE" "$RESET"
  fi
  if [ "$START" = false ]; then
    print_next_steps "$bin_dir"
    return
  fi

  start_triune "$bin_dir" || {
    status=$?
    printf '%sERROR:%s Triune failed to start (exit %s).\n' "$RED" "$RESET" "$status" >&2
    exit "$status"
  }
}

main() {
  trap cleanup_release_dir EXIT
  trap 'exit 1' HUP INT TERM
  init_style
  parse_args "$@"
  print_banner
  check_platform
  resolve_install_source
  check_prerequisites
  check_node
  check_npm
  check_pnpm
  check_tmux
  check_bubblewrap
  install_triune
  bin_dir="$(uv_tool_bin_dir)"
  verify_triune "$bin_dir"
  maybe_add_bin_to_path "$bin_dir"
  write_install_ledger "$bin_dir"
  finish_install "$bin_dir"
}

main "$@"
