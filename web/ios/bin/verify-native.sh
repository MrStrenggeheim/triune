#!/usr/bin/env bash
# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
set -euo pipefail

usage() {
  cat <<'HELP'
Usage: verify-native.sh [--build-only | --tests | --ui | --client | --all]
  --build-only   Unsigned Release builds for iOS Simulator and device SDKs
  --tests        Debug TriuneTests on a disposable iPhone and iPad
  --ui           Debug connection and native workspace journeys on both
  --all          Run the three lanes above (default)
  --client       Opt-in compiled SPA round trip on one disposable iPhone
                 Reports synthetic route stages and HTTP statuses on exit.
                 Requires a built web UI and aiohttp in .venv/bin/python
                 or an absolute TRIUNE_DEMO_PYTHON interpreter path.
Requires macOS, Xcode 26+, Python 3.11+, zip and, for tests, jq and an iOS 26+ runtime.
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
  --build-only|--tests|--ui|--client|--all) ;;
  *) usage >&2; exit 2 ;;
esac

[[ $(uname -s) == Darwin ]] || fail "macOS with Xcode 26+ is required."
ios=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)
root=$(cd "$ios/../.." && pwd -P)
if [[ $lane == --client ]]; then
  python=${TRIUNE_DEMO_PYTHON:-"$root/.venv/bin/python"}
  [[ $python == /* && -x $python && -f $python ]] || fail "Need an absolute executable TRIUNE_DEMO_PYTHON."
  [[ -f "$root/triune/server/static/web-ui/index.html" ]] || fail "Build the web SPA first."
fi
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
common=(-project "$ios/Triune.xcodeproj" -scheme Triune
        -derivedDataPath "$run/DerivedData" DEVELOPMENT_TEAM= PROVISIONING_PROFILE_SPECIFIER=)

verify() {
  local name=$1
  shift
  echo "Running $name"
  xcodebuild "${common[@]}" -resultBundlePath "$run/$name.xcresult" "$@" 2>&1 |
    tee "$run/$name.log"
}

if [[ $lane == --build-only || $lane == --all ]]; then
  unsigned=(-configuration Release CODE_SIGNING_ALLOWED=NO CODE_SIGNING_REQUIRED=NO CODE_SIGN_IDENTITY=)
  verify Release -sdk iphonesimulator -destination 'generic/platform=iOS Simulator' "${unsigned[@]}" build
  verify Device -sdk iphoneos -destination 'generic/platform=iOS' "${unsigned[@]}" build
  # Inspect the device product with the release checker. This ZIP is never distributed.
  mkdir "$run/Payload"
  cp -R "$run/DerivedData/Build/Products/Release-iphoneos/Triune.app" "$run/Payload/"
  (cd "$run" && zip -qry contents.zip Payload)
  python3 -B "$root/scripts/verify_mobile_binaries.py" --ipa "$run/contents.zip"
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
demo_pid=
dispose() {
  if [[ -n $demo_pid ]]; then
    kill "$demo_pid" 2>/dev/null || echo "Demo already stopped." >&2
    wait "$demo_pid" || true
    demo_pid=
    # Exclude our own discovery probe. Never forward arbitrary server output.
    LC_ALL=C awk '
      /^ios-client manifest 200$/ && !discovered++ { next }
      /^ios-client (manifest|root|page|identity|info|sessions|session|items|stream|send) (200|202|302|400|403|404|408|409|413|415|429|500)$/ {
        if (!seen[$0]++) print
        else if (seen[$0] == 2 && ($2 == "identity" || $2 == "info")) print $0, "repeated"
      }
    ' "$run/demo.log" || echo "Demo stage report unavailable." >&2
  fi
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

run_client() {
  local log="$run/demo.log" port="" attempt
  mkdir "$run/demo-home"
  env -i HOME="$run/demo-home" PATH=/usr/bin:/bin \
    "$python" -I -B "$root/deploy/mobile-review/review.py" --ios-client "$run/demo.port" > "$log" 2>&1 &
  demo_pid=$!
  # Read the bound port from our child. Never probe a pre-existing server.
  for ((attempt=0; attempt<150; attempt++)); do
    kill -0 "$demo_pid" 2>/dev/null || fail "Demo exited before startup. See $log"
    if [[ -s "$run/demo.port" ]]; then port=$(< "$run/demo.port"); fi
    [[ -z $port ]] || break
    sleep 0.2
  done
  [[ $port =~ ^[1-9][0-9]{0,4}$ && $port -le 65535 && $port != 6767 ]] || fail "Invalid demo startup. See $log"
  curl -q --noproxy '*' -fsS --max-time 5 "http://127.0.0.1:$port/.well-known/triune.json" |
    jq -e '.mobile_companion.demo == true and .auth.mode == "none" and .server_version == "synthetic-demo"' >/dev/null ||
    fail "Synthetic demo discovery failed."

  # Xcode strips TEST_RUNNER_ when forwarding variables to the test process.
  TEST_RUNNER_TRIUNE_CLIENT_PORT=$port verify iPhone-client "${debug[@]}" \
    -only-testing:TriuneUITests/TriuneUITests/testCompiledClientRoundTrip test
  kill -0 "$demo_pid" 2>/dev/null || fail "Demo exited during the test."
  xcrun xcresulttool get test-results tests --path "$run/iPhone-client.xcresult" |
    jq -e '[.testNodes[] | .. | objects | select(.nodeType == "Test Case")] |
      length == 1 and .[0].result == "Passed" and
      (.[0].nodeIdentifier | test("(^|[./])TriuneUITests/testCompiledClientRoundTrip(\\(\\))?$"))' >/dev/null ||
    fail "Expected exactly one passing testCompiledClientRoundTrip."
}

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
  # A stalled keyboard query must leave time for XCTest to finalize the result bundle.
  debug=(-sdk iphonesimulator -configuration Debug -destination "platform=iOS Simulator,id=$udid"
         CODE_SIGN_IDENTITY=- -parallel-testing-enabled NO -collect-test-diagnostics on-failure
         -test-timeouts-enabled YES -default-test-execution-time-allowance 240
         -maximum-test-execution-time-allowance 240
         -testLanguage en -testRegion US)
  if [[ $lane == --client ]]; then
    run_client
    exit 0
  fi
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
