# End-to-end workloads
<!-- Modified for Triune. -->

Pytest excludes this directory by default.
Select a file or node explicitly and run one focused workload at a time in the background.
Use the project's test environment and inspect the exit status and skip summary.

```bash
TRIUNE_RUN_REVIEWED_TESTS=1 heavy-job -- .venv/bin/python -m pytest \
  tests/e2e/routing/test_mock_router.py --reruns 0 -q -rs &
job=$!
# Continue independent work before checking completion.
wait "$job"
```

| Workload | Requirements |
| --- | --- |
| Mock router | Loopback HTTP for the explicit external routing client |
| Shared server and runner | Temporary SQLite database, process spawning and loopback ports |
| Wrapped harnesses | Matching CLI on PATH for Claude, Codex or Pi |
| Native terminal | tmux and the selected harness binary |
| Native opt-in journeys | Check each module's environment gate and authentication requirements |
| Deployment integrations | Separate provider setup and authorization |

The shared server uses a local mock model when `--llm-api-key` is omitted.
The stdio MCP journey scripts the model and checks the echo result on the wire.
It uses a live OpenAI model only with both `--integration` and `--llm-api-key`.
Cursor SDK and Antigravity SDK journeys require `TRIUNE_E2E_CURSOR_SDK=1` and `TRIUNE_E2E_ANTIGRAVITY=1` respectively.
These SDK selections permit credential lookup and live calls.
The root options default to `--harness openai-agents --model mock-model`.
An explicit `--llm-api-key` selects live OpenAI mode for that fixture and can incur charges.
Bundle uploads preserve the model and authentication settings declared by the author.
Native sessions and independent integration tests can use their own providers even when the shared server uses mock mode.
Check each scenario before running it and use isolated homes for synthetic tests.

For the host and terminal routing journeys, set `TRIUNE_E2E_SMART_ROUTING=1`.
The router and inference endpoints run locally.
The repeat-run variants also require `TRIUNE_E2E_RELIABILITY=1`.
The separate `TRIUNE_E2E_MODEL_FLOWS=1` browser matrix uses local endpoints for gateway cases.
Its subscription cases require a dedicated test home with authorized native CLI sessions and can make billable calls.
For fault injection, see [the resilience lab](resilience/README.md).
