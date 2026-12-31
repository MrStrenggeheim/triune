#!/usr/bin/env bash
# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
set -euo pipefail

usage() {
  cat <<'HELP'
Usage: verify-native.sh [--build-only | --tests | --ui | --all]
  --build-only   Unsigned Release build for generic iOS Simulator
  --tests        Debug TriuneTests on a disposable iPhone and iPad
  --ui           Debug connect, managed servers and redirect consent on both
  --all          Run all three lanes (default)
Requires macOS, Xcode 26+ and, for tests, jq and an installed iOS 26+ runtime.
Set DEVELOPER_DIR to pin Xcode. Results are retained under
artifacts/ios-092/simulator/ (override with TRIUNE_IOS_RESULTS).
HELP
}

fail() {
  echo "verify-native: $*" >&2
  exit 1
}

if (( $# > 1 )); then usage >&2; exit 2; fi
lane=${1-"--all"}
case "$lane" in
  --help|-h) usage; exit 0 ;;
  --build-only|--tests|--ui|--all) ;;
  *) usage >&2; exit 2 ;;
esac

[[ $(uname -s) == Darwin ]] || fail "macOS with Xcode 26+ is required."
ios=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)
root=$(cd "$ios/../.." && pwd -P)
candidates=("${DEVELOPER_DIR:-}")
if [[ -z ${DEVELOPER_DIR:-} ]]; then
  active=$(xcode-select -p) || active=
  candidates=("$active" /Applications/Xcode*.app/Contents/Developer)
fi
best=0
for developer in "${candidates[@]}"; do
  [[ -d "$developer" ]] || continue
  version=$(DEVELOPER_DIR="$developer" xcodebuild -version) || continue
  [[ $version =~ ^Xcode[[:space:]]+([0-9]+)\.([0-9]+) ]] || continue
  major=${BASH_REMATCH[1]}
  rank=$((major * 1000 + BASH_REMATCH[2]))
  (( major >= 26 && rank > best )) || continue
  DEVELOPER_DIR="$developer" xcrun --sdk iphonesimulator --show-sdk-version || continue
  best=$rank
  selected=$developer
done
(( best )) || fail "No Xcode 26+ with the iOS Simulator SDK. Check DEVELOPER_DIR."
export DEVELOPER_DIR="$selected"
echo "Using $DEVELOPER_DIR"
xcodebuild -version

results=${TRIUNE_IOS_RESULTS:-"$root/artifacts/ios-092/simulator"}
mkdir -p "$results"
run=$(mktemp -d "$(cd "$results" && pwd -P)/run.XXXXXXXX")
echo "Logs and result bundles: $run"
common=(-project "$ios/Triune.xcodeproj" -scheme Triune -sdk iphonesimulator
        -derivedDataPath "$run/DerivedData" DEVELOPMENT_TEAM= PROVISIONING_PROFILE_SPECIFIER=)

verify() {
  local name=$1
  shift
  echo "Running $name"
  xcodebuild "${common[@]}" -resultBundlePath "$run/$name.xcresult" "$@" 2>&1 |
    tee "$run/$name.log"
}

if [[ $lane == --build-only || $lane == --all ]]; then
  verify Release -configuration Release -destination 'generic/platform=iOS Simulator' \
    CODE_SIGNING_ALLOWED=NO CODE_SIGNING_REQUIRED=NO CODE_SIGN_IDENTITY= build
  if [[ $lane == --build-only ]]; then exit 0; fi
fi

command -v jq >/dev/null || fail "jq is required to select supported device types."
xcrun simctl list runtimes --json > "$run/runtimes.json"
selection=$(jq -er '
  def device($family):
    [.supportedDeviceTypes[]? | select(.name | startswith($family)) | .identifier][0];
  [.runtimes[] | select(.isAvailable and (.identifier | contains(".SimRuntime.iOS-")))
    | {version: (.version | split(".") | map(tonumber)), runtime: .identifier,
       phone: device("iPhone"), tablet: device("iPad")}
    | select(.version[0] >= 26 and .phone and .tablet)]
  | max_by(.version) | select(.) | [.runtime, .phone, .tablet] | @tsv
' "$run/runtimes.json") || fail "Need an available iOS 26+ runtime supporting iPhone and iPad."
read -r runtime phone tablet <<< "$selection"

udid=
dispose() {
  [[ -n $udid ]] || return 0
  # A failed boot or test can leave the simulator already shut down.
  xcrun simctl shutdown "$udid" || echo "Shutdown failed for $udid, trying deletion." >&2
  xcrun simctl delete "$udid" || fail "Could not delete simulator $udid"
  udid=
}
trap dispose EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
trap 'exit 129' HUP

status=0
for family in iPhone iPad; do
  device=$phone
  if [[ $family == iPad ]]; then device=$tablet; fi
  created=$(xcrun simctl create "Triune-$family-${run##*/}" "$device" "$runtime")
  [[ $created =~ ^[[:xdigit:]]{8}(-[[:xdigit:]]{4}){3}-[[:xdigit:]]{12}$ ]] ||
    fail "Unexpected simctl create response: $created"
  udid=$created
  echo "$runtime $device $udid"
  xcrun simctl bootstatus "$udid" -b
  # Capture both appearances without changing a developer's personal simulator.
  appearance=light
  if [[ $family == iPad ]]; then appearance=dark; fi
  xcrun simctl ui "$udid" appearance "$appearance"
  # Debug runners use local ad-hoc signing for simulator installation.
  debug=(-configuration Debug -destination "platform=iOS Simulator,id=$udid"
         CODE_SIGN_IDENTITY=- -parallel-testing-enabled NO -collect-test-diagnostics on-failure
         -testLanguage en -testRegion US)
  if [[ $lane != --ui ]]; then
    verify "$family-tests" "${debug[@]}" -only-testing:TriuneTests test || status=$?
  fi
  if [[ $lane != --tests ]]; then
    verify "$family-ui" "${debug[@]}" \
      -only-testing:TriuneUITests/NativeConnectTests \
      -only-testing:TriuneUITests/NativeWorkspaceUITests \
      -only-testing:TriuneUITests/ManagedServersUITests \
      -only-testing:TriuneUITests/RedirectConsentUITests test || status=$?
  fi
  dispose
done
exit "$status"
