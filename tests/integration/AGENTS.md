# tests/integration/ — per-harness journey suite
<!-- Modified for Triune. -->

These journeys exercise the production server and runner with a local mock model by default.
The default pytest run excludes this directory.
Run `pytest tests/integration/` explicitly.

## How it runs

- Choose one harness per invocation for the four journeys below with `--harness` (default `openai-agents`).
- The mock server uses `mock-model`.
- Live runs require `--integration`, `--llm-api-key` and a provider model selected with `--model` or a test marker.
- Install the matching CLI for `claude-sdk` or `codex` before live runs.
- Keep provider credentials out of fixtures and reports.

## Journeys

| File | Invariant |
|---|---|
| `test_smoke.py` | Single-turn marker echo (basic harness liveness) |
| `test_multi_turn.py` | Three-turn context retention across dispatches |
| `test_client_tools.py` | Tunneled client-tool results thread into the next turn's context |
| `test_sharing.py` | An EDIT collaborator's turn sees the owner's context and completes |

One journey per file on purpose: `--dist=loadscope` groups by module,
so separate files parallelize across xdist workers (each worker gets
its own session-scoped live server, same as `tests/e2e/`).

## Authoring rules

- Keep every test under the CI per-test `--timeout=180` cap (turn
  polls are capped at 50s for this reason). Do not add `llm_flaky`
  or `flaky` markers.
- Prompts must be imperative and assertions must check literal
  markers (`uuid` hex), never just "some text came back".
- New harness? Add a nightly.yml matrix leg and extend
  `_SUPPORTED_HARNESSES` in `conftest.py`.

## Mock-LLM mode

Omit `--llm-api-key` to use the local mock server.
The four journeys above use `journey_session.mock_url` to queue responses only in mock mode.
Mark fixed tool scripts and transport-only modules with `pytestmark = pytest.mark.mock_only`.
These cases stay on the loopback mock with `openai-agents` even during an opted-in run.
Use `-m "not mock_only"` to select just the four provider journeys.

The `model_name` fixture resolves the model once per attempt.
Pass the resolved value directly to the session bundle to preserve explicit choices, the Codex pin and retry order.

- **Central queue reset** — `conftest.py` has an autouse,
  function-scoped `_reset_mock_llm_between_tests` fixture that clears the
  shared (session-scoped) mock server queues before and after every
  test. The mock server falls back to a default response when a queue is
  exhausted or keyed for another agent, so without this reset a scripted
  test leaks responses into its siblings. Do NOT add a per-file reset
  fixture — the central one covers the whole directory.
