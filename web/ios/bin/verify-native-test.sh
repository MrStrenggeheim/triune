#!/usr/bin/env bash
# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
# Exercise the verifier without Xcode or access to any simulator.
set -euo pipefail

bin=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)
results="$bin/../../../artifacts/ios-092/simulator"
mkdir -p "$results"
scratch=$(mktemp -d "$results/test.XXXXXXXX")
trap 'rm -rf "$scratch"' EXIT
export TRIUNE_IOS_RESULTS="$scratch/results with spaces" DEVELOPER_DIR="$scratch"
trace="$scratch/commands"
phone_id=00000000-0000-0000-0000-000000000001
tablet_id=00000000-0000-0000-0000-000000000002

uname() { echo Darwin; }
xcodebuild() {
  if [[ $1 == -version ]]; then echo "Xcode ${xcode:-27.1}"; return; fi
  echo "build $*" >> "$trace"
  if [[ $scenario == failure && $* == *iPhone-tests* ]]; then return 65; fi
}
xcrun() {
  echo "$*" >> "$trace"
  case "$1 $2" in
    '--sdk iphonesimulator') echo 27.1 ;;
    'simctl list')
      jq -n '{runtimes: [ "18.5","26.4","27.2","27.10","28.0" |
        {version: ., isAvailable: (. != "28.0"),
         identifier: ("com.apple.CoreSimulator.SimRuntime.iOS-" + gsub("\\."; "-")),
         supportedDeviceTypes: [{name:"iPhone Pro",identifier:"phone"},
                                {name:"iPad Air",identifier:"tablet"}]}]}'
      ;;
    'simctl create')
      if [[ $scenario == invalid ]]; then echo all
      elif [[ $4 == phone ]]; then echo "$phone_id"
      else echo "$tablet_id"; fi ;;
    'simctl bootstatus') [[ $scenario != boot ]] ;;
    'simctl ui') [[ ($3 == "$phone_id" && $5 == light) || ($3 == "$tablet_id" && $5 == dark) ]] ;;
    'simctl shutdown'|'simctl delete') [[ $3 == "$phone_id" || $3 == "$tablet_id" ]] ;;
    *) return 99 ;;
  esac
}

check() {
  local scenario=$1 expected=$2 actual=0
  shift 2
  : > "$trace"
  set +e
  # shellcheck disable=SC1091
  (source "$bin/verify-native.sh" "$@") > "$scratch/output" 2>&1
  actual=$?
  set -e
  if [[ $actual != "$expected" ]]; then
    cat "$scratch/output" "$trace" >&2
    echo "$scenario expected $expected, got $actual" >&2
    exit 1
  fi
  if grep -Eq 'erase|allowProvisioning|shutdown all|delete all|upload' "$trace"; then exit 1; fi
}

check help 0 --help
check typo 2 --typo
check multiple 2 --ui --tests
[[ ! -s $trace ]]
xcode=16.4 check old 1 --tests
xcode=26.0 check release 0 --build-only
grep -q 'Release .*generic/platform=iOS Simulator .*CODE_SIGNING_ALLOWED=NO .* build$' "$trace"
[[ $(grep -c simctl "$trace") == 0 ]]
check units 0 --tests
[[ $(grep -c '^build .* -only-testing:TriuneTests test$' "$trace") == 2 ]]
check ui 0 --ui
[[ $(grep -c '^build .*NativeConnectTests .*ManagedServersUITests .*RedirectConsentUITests test$' "$trace") == 2 ]]
check invalid 1 --ui
[[ $(grep -c 'simctl delete' "$trace") == 0 ]]
check boot 1 --tests
grep -qx "simctl delete $phone_id" "$trace"
check failure 65 --all
[[ $(grep -c '^build .*\.xcresult ' "$trace") == 5 ]]
[[ $(grep -c 'simctl create .*iOS-27-10$' "$trace") == 2 ]]
for id in "$phone_id" "$tablet_id"; do
  [[ $(grep -c "platform=iOS Simulator,id=$id " "$trace") == 2 ]]
  [[ $(grep -cx "simctl delete $id" "$trace") == 1 ]]
done
echo "Native verifier checks passed."
