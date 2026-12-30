#!/usr/bin/env bash
# Modified for Triune.
# Emits the integration-test harness matrix as `matrix=<json>` on $GITHUB_OUTPUT.
#
# Returns {"include":[]} when skipped. The consuming job must guard this value
# with a job-level `if:` before GitHub expands the matrix.
#
# Skips draft PRs and scopes without consumers in this suite.
#
# Run the OpenAI Agents harness against the same mock model as the integration fixtures.
#
# Env in:  EVENT_NAME (github.event_name), IS_DRAFT, RUN_TESTS (defaults to true).
# Out:     matrix={"include":[{"name":..,"harness":..,"model":..,"workers":..}, ...]}
#          (or {"include":[]} when skipped).

set -euo pipefail

skip=false
if [[ "${IS_DRAFT:-false}" == "true" || "${RUN_TESTS:-true}" == "false" ]]; then
  skip=true
fi

if [[ "$skip" == "true" ]]; then
  echo 'matrix={"include":[]}' >> "$GITHUB_OUTPUT"
  echo "skip: empty matrix (event=$EVENT_NAME draft=${IS_DRAFT:-} run=${RUN_TESTS:-true})"
  exit 0
fi

read -r -d '' matrix <<'JSON' || true
{"include":[
{"name":"openai-agents","harness":"openai-agents","model":"mock-model","workers":4}
]}
JSON
# Collapse to one line so the GITHUB_OUTPUT key=value contract holds.
echo "matrix=$(echo "$matrix" | tr -d '\n ')" >> "$GITHUB_OUTPUT"
echo "run: integration harness matrix (event=$EVENT_NAME)"
