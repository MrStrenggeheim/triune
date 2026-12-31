#!/usr/bin/env bash
# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
# Exercise the verifier without Xcode or access to any simulator.
# Pass --client to include the real loopback server and prebuilt SPA.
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
  if [[ $* == *"-sdk iphoneos "* ]]; then
    [[ $scenario != device_failure ]] || return 65
    local product="${run:?}/DerivedData/Build/Products/Release-iphoneos/Triune.app"
    mkdir -p "$product"
    touch "$product/Info.plist"
    return
  fi
  if [[ $* == *iPhone-client* ]]; then
    local forwarded
    forwarded=$(printenv TEST_RUNNER_TRIUNE_CLIENT_PORT) || return 1
    [[ $forwarded == "${port:?}" ]] || return 1
    echo "demo ${demo_pid:?}" >> "$trace"
    # Follow the cookie-bound redirect and check the compiled entry point.
    curl -q --noproxy '*' -fsSL --max-time 5 -b '' "http://127.0.0.1:$forwarded/" |
      grep 'assets/index-.*\.js' >/dev/null || return 1
    [[ $(< "$run/demo.log") == $'ios-client manifest 200\nios-client root 302\nios-client page 200' ]] || return 1
    if [[ $scenario == build_error ]]; then
      # Unrelated output and partial matches must never reach the test log.
      printf '%s\n' 'ios-client other 200' 'ios-client page 200 extra' 'ios-client page 999' \
        'ios-client identity 200' 'ios-client identity 200' 'ios-client identity 200' >> "$run/demo.log"
      return 65
    fi
  fi
  if [[ $scenario == failure && $* == *iPhone-tests* ]]; then return 65; fi
}
python3() {
  [[ $1 == -B && $2 == "${root:?}/scripts/verify_mobile_binaries.py" && $3 == --ipa ]] || return 1
  unzip -Z1 "$4" | grep -Fx "Payload/Triune.app/Info.plist" >/dev/null || return 1
  echo "checked device packaging" >> "$trace"
  [[ $scenario != package_failure ]]
}
xcrun() {
  echo "$*" >> "$trace"
  case "$1 $2" in
    'xcresulttool get')
      [[ $* == "xcresulttool get test-results tests --path ${run:?}/iPhone-client.xcresult" ]] || return 1
      local name=testCompiledClientRoundTrip result=Passed count=1
      case "$scenario" in
        skipped) result=Skipped ;;
        failed) result=Failed ;;
        wrong) name=testLocalServerSnapshot ;;
        empty) count=0 ;;
        extra) count=2 ;;
      esac
      jq -n --arg name "$name" --arg result "$result" --argjson count "$count" '
        {testNodes:[{children:[range($count) | {nodeType:"Test Case",
          nodeIdentifier:("TriuneUITests/" + $name + "()"), result:$result}]}]}'
      ;;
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
    if [[ ${1:-} != --client ]]; then cat "$scratch/output" "$trace" >&2; fi
    echo "$scenario expected $expected, got $actual" >&2
    exit 1
  fi
  if [[ ${1:-} != --client ]] && grep -q '^ios-client ' "$scratch/output"; then exit 1; fi
  if grep -Eq 'erase|allowProvisioning|shutdown all|delete all|upload' "$trace"; then exit 1; fi
}

check help 0 --help
check typo 2 --typo
check multiple 2 --ui --tests
[[ ! -s $trace ]]
xcode=16.4 check old 1 --tests
xcode=26.0 check release 0 --build-only
grep -q 'Release.xcresult -sdk iphonesimulator -destination generic/platform=iOS Simulator -configuration Release CODE_SIGNING_ALLOWED=NO .* build$' "$trace"
grep -q 'Device.xcresult -sdk iphoneos -destination generic/platform=iOS -configuration Release CODE_SIGNING_ALLOWED=NO .* build$' "$trace"
grep -qx 'checked device packaging' "$trace"
[[ $(grep -c simctl "$trace") == 0 ]]
check device_failure 65 --build-only
check package_failure 1 --build-only
check units 0 --tests
[[ $(grep -c '^build .* -only-testing:TriuneTests test$' "$trace") == 2 ]]
check ui 0 --ui
[[ $(grep -c '^build .*NativeConnectTests .*ManagedServersUITests .*RedirectConsentUITests test$' "$trace") == 2 ]]
check invalid 1 --ui
[[ $(grep -c 'simctl delete' "$trace") == 0 ]]
check boot 1 --tests
grep -qx "simctl delete $phone_id" "$trace"
check failure 65 --all
[[ $(grep -c '^build .*\.xcresult ' "$trace") == 6 ]]
[[ $(grep -c -- '-test-timeouts-enabled YES -default-test-execution-time-allowance 240 -maximum-test-execution-time-allowance 240 ' "$trace") == 4 ]]
[[ $(grep -c 'simctl create .*iOS-27-10$' "$trace") == 2 ]]
for id in "$phone_id" "$tablet_id"; do
  [[ $(grep -c "platform=iOS Simulator,id=$id " "$trace") == 2 ]]
  [[ $(grep -cx "simctl delete $id" "$trace") == 1 ]]
done
TRIUNE_DEMO_PYTHON=relative check invalid_python 1 --client
[[ ! -s $trace ]]
if [[ ${1:-} == --client ]]; then
  for scenario in client skipped failed wrong empty extra build_error; do
    expected=1
    if [[ $scenario == client ]]; then expected=0; fi
    if [[ $scenario == build_error ]]; then expected=65; fi
    check "$scenario" "$expected" --client
    # The mock opens only the root. The verifier's own manifest probe is excluded.
    stages=$'ios-client root 302\nios-client page 200'
    if [[ $scenario == build_error ]]; then
      stages+=$'\nios-client identity 200\nios-client identity 200 repeated'
    fi
    [[ $(grep '^ios-client ' "$scratch/output") == "$stages" ]]
    [[ $(grep -c '^build ' "$trace") == 1 ]]
    grep -q -- '-test-timeouts-enabled YES .* -maximum-test-execution-time-allowance 240 ' "$trace"
    grep -q ' -only-testing:TriuneUITests/TriuneUITests/testCompiledClientRoundTrip test$' "$trace"
    grep -qx "simctl delete $phone_id" "$trace"
    pid=$(awk '/^demo / {print $2}' "$trace")
    [[ -n $pid ]] && ! kill -0 "$pid" 2>/dev/null || exit 1
  done
fi
echo "Native verifier checks passed."
