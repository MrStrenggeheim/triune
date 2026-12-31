# Where tests belong
<!-- Modified for Triune. -->

Start with the nearby tests for the production component or user journey. Extend
an existing scenario and reuse its setup when that expresses the behavior clearly.
The directories below also determine fixture inheritance and CI selection.

| Behavior under test | Location | Execution boundary |
| --- | --- | --- |
| Harness adapter configuration, hooks, bridges, forwarding | `harnesses/<adapter>/` | Default pytest suite; may include local processes |
| Shared native infrastructure in `triune/native/` | `native/` | Default pytest suite |
| Runtime scaffold, process manager, policies | `runtime/` | Default suite; directory fixtures isolate ambient discovery |
| Runner and server components | `runner/`, `server/` | Default suite; `server/integration/` includes mock-provider integration |
| CLI, stores, SDKs and other components | Existing owning directory | Follow nearby fixtures and production ownership |
| Server/runner/CLI journeys | `e2e/` | Explicit pytest target; inspect fixture and provider prerequisites |
| Per-harness journeys | `integration/` | Explicit target; mock mode or authorized real credentials |
| Built SPA with mocked backend contracts | `browser_ui/<feature>/` | Browser lane; no Triune server/runner |
| Browser journeys through the real server/runner | `e2e_ui/<feature>/` | Browser E2E lane |
| Deployed-app journeys | `e2e_live/` | Explicit live-app target |

Frontend component tests remain colocated under `web/`. Harness adapter tests
mirror `triune/harnesses/<adapter>/`; `runtime/harnesses/` owns the runtime
scaffold, not every test whose name contains "harness". A filename containing
`integration` or `e2e` alone does not determine its execution requirements.

## Shared setup

Read the [primitive catalog](_helpers/README.md) before writing new setup. It
maps session, server, runner, host and browser operations to existing APIs and
examples, including ownership and configuration limits.

- `tests/_helpers/` holds reusable operations such as session upload and local
  server lifecycle. Keep caller-specific inputs, assertions and cleanup visible.
- `tests/helpers/` currently holds UI configuration, recording and timing support.
- Keep support used by one component beside its tests. Use `conftest.py` for
  fixtures that should apply to that directory; avoid widening an autouse
  fixture's scope just to share it.

## Temporary test audit

Run `python3 dev/test_audit.py status` from the repository root to check the December 2026 audit inventory.
The inventory covers 18,286 marked declarations in 1,655 files.
Of these, 84 run by default and remain active in both audit modes.
For a single Python run, set `TRIUNE_RUN_REVIEWED_TESTS=1` without editing any tests.

Use `python3 dev/test_audit.py enable` to activate the other 18,202 declarations.
Use `python3 dev/test_audit.py disable` to restore the checked-in defaults.
Changes stay unstaged.
The tool checks the digest of all path and marker pairs before writing and rejects duplicate IDs, skipped defaults and partial switches.
If a check fails, review the affected declarations and their history before updating the inventory or the `DEFAULT_ENABLED` list.

The rename and retirement of obsolete workflows moved 188 marker references and removed 365 markers relative to `e324ad67e`.
Retiring the unused web mascot removed eight more markers, and the private setup path accounted for another 13.
IOS-092 restored seven iOS keyboard geometry tests and one document-start bridge test alongside the original 76 defaults.
The compact hardware toolbar case remains skipped by default because the transition and floating keyboard tests cover its behavior.

## Moving or splitting existing tests

Preserve the execution lane and inherited fixtures. Check imports (including
subprocess module strings), path-relative assets, CI selectors, feature maps and
documented commands. Record old-to-new test paths for reviewers and historical
failures; node IDs and shard assignment can change after a move.

Compare collected test names, parameter IDs, markers and fixture definitions
before and after, normalizing only the intended path changes. Then run the moved
tests and affected fixture consumers with retries disabled. Collection alone
does not validate setup, real processes or cleanup. Keep scenario deletion and
behavior changes separate from organization work.

For the Claude-native adapter, run:

```sh
uv run --no-sync pytest tests/harnesses/claude_native --reruns 0 -n 4 --dist loadfile
```
