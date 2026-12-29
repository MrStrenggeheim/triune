# Contributing to Triune
<!-- Modified for Triune. -->

Thanks for your interest in improving Triune. Issues and pull requests are
welcome. For larger changes, open an issue first so we can discuss the approach.

Please don't include secrets, internal URLs, customer data, or private
configuration in issues, tests, examples, or logs.

## Contribution terms

New own contributions use PolyForm Noncommercial 1.0.0 as described in [LICENSING.md](LICENSING.md).
Preserve inherited copyright and license notices; existing Apache material retains those terms.

## Issues and review

Search for an existing issue before filing a report.
For bugs, include the Triune version, platform, impact and the shortest reproduction you have.
For feature requests, describe the task and the outcome you need.
Use [private security reporting](SECURITY.md) for sensitive findings.

Maintainers prioritize reproducible problems that affect security, data integrity and everyday use.
The current [maintainer list](.github/MAINTAINER) identifies the people responsible for this repository.

## Development setup

This is a Python package with an optional frontend under `web/`. Use
[`uv`](https://docs.astral.sh/uv/) for local development:

**Supported dev OS: macOS or Linux.** Native Windows is not supported for
development — some test dependencies are POSIX-only (`pexpect`/`pyte` are
excluded on Windows), a few modules import POSIX stdlib or call `os.getuid()`
at import time, and the `pre-commit` hooks assume the Unix `.venv/bin/` layout,
so `pytest` and `pre-commit` cannot pass natively. On Windows, use
**WSL2 (Ubuntu)** and clone into the **Linux** filesystem (`~/…`, not `/mnt/c`);
this matches CI. Git Bash is not sufficient — it runs native-Windows Python.

Install local prerequisites first:

- [`uv`](https://docs.astral.sh/uv/getting-started/installation/) for Python
  environments and dependency management.
- `tmux`, required for native Claude/Codex terminals launched by the local host
  (`brew install tmux` on macOS, or `apt install tmux` on Debian/Ubuntu).
- `bubblewrap` (`bwrap`), **Linux only**, used to OS-sandbox those native
  Claude/Codex/Pi terminals (`apt install bubblewrap` on Debian/Ubuntu). macOS
  uses the built-in `seatbelt` sandbox and needs nothing extra.
- Node.js 22 LTS or newer with `pnpm` (install via `corepack enable` or
  `npm install -g pnpm`) when working on `web/`.
- A Rust toolchain for the recommended `triunedev` local development supervisor.

```bash
git clone https://github.com/MrStrenggeheim/triune.git
cd triune

uv python install
uv venv --python "$(cat .python-version)"
uv sync --locked --group dev
source .venv/bin/activate    # or prefix commands with `uv run`
```

Repository-only dependencies use PEP 735 groups: `lint` for static checks and
code generation, `test` for pytest, and `dev` for both. Product capabilities
remain installable extras. Plain `uv sync` installs neither group by default.

Users install published packages according to their declared dependency floors.
Keep those floors compatible with the release cooldown in `uv.toml` and pin more recent versions in `uv.lock` when necessary.
The `young-dependency-floor` lint checks this policy.
Explain any urgent exception, such as a security update, in a `custom-lint: disable-next` comment and obtain maintainer review.
Deployments that use a mirror can run `just check-internal-mirror INDEX` to test resolution without rewriting `uv.lock`.
Use an index URL without credentials.

Install the git hooks once per clone so the checks below also run on every
commit and push (`just ensure` does this as part of setup):

```bash
just hooks            # or: uv run --no-sync pre-commit install
```

Common checks:

Pyrefly is the canonical Python type checker for the repository.

```bash
uv run --no-sync pytest                      # Python tests (e2e/live skipped by default)
uv run --no-sync ruff check . && uv run --no-sync ruff format --check .
uv run --no-sync pyrefly check               # Python type checking (core and client SDK)
uv run --no-sync pre-commit run --all-files
```

The `session-list-visibility` custom rule checks Python, JavaScript/TypeScript,
and shell clients for explicit visibility on session-list requests. It follows
local query builders and same-file helpers; direct server tests and mock
fixtures are excluded so they can exercise the API's compatibility default.
Install web dependencies (`pnpm install --frozen-lockfile --filter web`) before
running the full custom lint, then use
`uv run --no-sync python -m dev.lint.custom_lint`. A request built outside the
checker's supported patterns needs a `custom-lint: disable=session-list-visibility
-- <reason>` comment on its request line (or `disable-next` on the preceding
line), after verifying that its query builder sends visibility.

When touching `web/`:

```bash
cd web && pnpm install && pnpm run lint && pnpm run type-check && pnpm run build
```

When touching `editors/vscode/`:

```bash
cd editors/vscode && pnpm install && pnpm run type-check && pnpm run test && pnpm run build
```

## Running locally

Start with the smallest relevant automated test described in [Tests](#tests).
For full-stack manual testing, use `triunedev`.

### Recommended: worktree-safe testing with `triunedev`

`triunedev` runs the current checkout's server, host, and Vite frontend in one
terminal. Each checkout path, including each worktree, gets isolated state,
configuration, database, artifacts, logs, and automatically allocated ports,
so it can run alongside your normal Triune installation and other worktrees.

Install the supervisor once from an up-to-date checkout:

```bash
cargo install --path dev/triunedev --force
```

Then run it from anywhere inside the branch checkout or worktree you want to
test. A fresh worktree needs its own Python environment first:

```bash
cd /path/to/triune-worktree
uv sync --locked --group dev
triunedev
```

Open the exact `ui` URL displayed in the header; do not assume the Vite port is
`5173`. Python changes under `triune/` reload the server and host, while
frontend changes use Vite HMR.

Run CLI commands against the development pod through the passthrough so they
use that checkout and its isolated state instead of a globally installed
`triune`:

```bash
triunedev triune config show
triunedev triune agent list
```

Keep `triunedev` in the foreground and quit with `q` or `Ctrl-C` so it tears down
all three processes. An interactive terminal inside an existing Triune
session also works; use `git rev-parse --show-toplevel` to confirm that its
current checkout is the one you intend to test.

See [`dev/triunedev/README.md`](dev/triunedev/README.md) for log controls,
clean-state testing, backend-only and LAN modes, and other options.

### Session-list refresh settings

The web and embedded clients share defaults in `web/src/appConfig.ts`.
`sidebar.mineRefreshMs` defaults to 60,000 ms and `sidebar.sharedRefreshMs`
to 180,000 ms. Set `VITE_MINE_REFRESH_MS` and `VITE_SHARED_REFRESH_MS` before
starting Vite or building the frontend to override them with positive integer
milliseconds, for example:

```bash
VITE_MINE_REFRESH_MS=120000 VITE_SHARED_REFRESH_MS=300000 pnpm --dir web dev
```

Each refresh requests the loaded window, capped by `sidebar.maxRefreshSessions`
(default 200). Up to that cap, the response replaces the window. Beyond it, the
newest 200 rows replace the refreshed portion and older loaded rows remain.
Agent discovery reads the first 30 Mine sessions from that cache, adding no
session-list requests. Agents found only in older or shared sessions are not
discovered; the built-in `/v1/agents` catalog is still loaded separately.

Pagination still adds 30 rows per request. Mine and Shared results are checked
against the viewer's ownership metadata in the frontend as well.
If Load more is clicked during a refresh, the click waits for that refresh,
then fetches the next 30 using the updated cursor and appends them to the cache.
Archived refreshes each time it is opened, without scheduled polling.

### Manual three-terminal fallback

Use the manual flow when you need to run or debug each component separately.
Unlike `triunedev`, it does not isolate state or allocate ports. These commands
assume the default ports are free:

```bash
# Terminal 1: local server on :6767
uv run triune server

# Terminal 2: register your machine as a host
uv run triune host --server http://localhost:6767

# Terminal 3: frontend dev server
cd web
pnpm run dev
```

Open the Vite URL from the frontend dev server, usually
`http://localhost:5173/`. The host registration is what lets the web UI browse
your filesystem and start new sessions on your machine — without it, the web UI
is read/continue-only.

The host URL can also be passed positionally (`triune host
http://localhost:6767`). See the [README](README.md) for more on hosts,
harnesses, and credentials.

### Disposable backend-only validation

Use this when you want to validate the Python backend and local API server from
a source checkout without building the web UI, configuring provider
credentials, creating sessions, or running agents -- a quick server/API smoke
check on your working copy or current `main`.

[`scripts/backend-smoke.sh`](scripts/backend-smoke.sh) automates it:

```bash
scripts/backend-smoke.sh              # boots on port 18080
PORT=18090 scripts/backend-smoke.sh   # override the port if 18080 is busy
```

It installs `uv` into a throwaway toolchain venv, runs `uv sync --frozen`,
starts the server in API-only mode (`TRIUNE_SKIP_WEB_UI=true`), waits for
`/health`, and smoke-tests `/`, `/health`, `/docs`, `/v1/agents`, and
`/v1/sessions` -- expecting HTTP `200` from all five. It exits non-zero if any
check fails.

Notes:

- **Requires `bash` or `zsh`** (the script's `#!/usr/bin/env bash` shebang
  guarantees this); it is not POSIX-`sh` portable. **Also needs** Python 3.12+
  as `python3`, `git`, `curl`, and network access to PyPI. No provider
  credentials are needed. **Works on Linux and macOS.**
- **Fully isolated, disposable:** every artifact -- the toolchain and project
  venvs, config, data, the SQLite database, artifacts, logs, and `pip`/`uv`
  caches -- lives under one `mktemp -d` runtime directory removed on exit, so
  the run never touches your real `~/.triune`, `~/.config` / `~/Library`, or
  package caches. `HOME` is the primary isolation lever (it redirects
  `~/.config` on Linux and `~/Library` on macOS); the explicit `UV_*` / `PIP_*`
  / `TRIUNE_*` overrides pin the toolchain and app state regardless of OS,
  and `XDG_*` are set so an `XDG_*` already exported in your shell cannot
  redirect state back to your real home.
- **What it does not cover:** the web UI, mobile access, human-in-the-loop
  approval flows, provider-backed sessions, or agent execution. Use the full
  local development flow above when working on those areas.

## Tests

A change that alters behaviour under `triune/` should ship with a test, and a
bug fix should add a test that fails before the fix. Pure refactors, renames,
type-only changes, dependency bumps, and edits with no observable behaviour
change don't need a new test.

Prefer the smallest test that covers the change. A fast, focused **unit test**
in the area suite is the default and what most changes need. Reach for
`tests/integration/` only when behaviour genuinely spans components, and for
`tests/e2e/` only for full-stack flows that a unit test can't capture — these
are slower and (for e2e) gateway-bound, so don't use them where a unit test
would do.

Put the test in the suite that matches the area you changed — most backend
areas mirror their source directory under `tests/`:

| Area changed (`triune/…`) | Test suite (`tests/…`) |
| --- | --- |
| `server/` | `server/` |
| `runner/` | `runner/` |
| `runtime/` | `runtime/` |
| `tools/` | `tools/` |
| `inner/` | `inner/` |
| `llms/` | `llms/` |
| `db/` | `db/` (a schema migration especially warrants one) |
| `policies/` | `policies/` |
| `repl/` | `repl/` |
| `entities/` | `entities/` |
| `stores/` | `stores/` |
| `host/` | `host/` |
| `spec/` | `spec/` |

Two cross-cutting suites sit on top of these:

- `tests/integration/` — behaviour that spans several components (e.g. server +
  runtime) and isn't captured by any single area's unit test.
- `tests/e2e/` — full-stack flows driven against a live LLM (sessions, the
  runtime, sub-agent dispatch, client-tool tunneling, transports, native
  harness bridges, steering/cancellation). These are slow and gateway-bound, so
  reserve them for genuine end-to-end behaviour — but a PR that adds new
  user-facing functionality **must** include at least one e2e happy-path test
  (see `.github/copilot-instructions.md`).
  Frontend-only changes follow the guidance below instead.

### Frontend (`web/`)

Frontend changes follow the same expectation with a different toolchain:

- Prefer a **colocated Vitest test** — a `*.test.ts`/`*.test.tsx` file next to
  the component or module you changed — and run it with `pnpm test`.
  Existing tests count when they already cover the changed behaviour; add or
  update tests for concrete gaps.
- Use Playwright tests under `tests/e2e_ui/` for browser behaviour or full user
  flows that unit or component tests cannot adequately cover. Extend an existing
  test where practical, and explain what the browser test uniquely verifies.
  UI changes do not automatically require a new or modified E2E test. The
  existing E2E UI suite continues to run in CI.
- Styling/formatting-only changes, copy tweaks with no flow change, and
  refactors with no behaviour change are exempt, same as the backend.

## Developer Certificate of Origin

To contribute to this repository, you must sign off your commits to certify
that you have the right to contribute the code and that it complies with the
open source license. If you can certify the contents of the [DCO](DCO), add a
`Signed-off-by` line to each commit message:

```
Signed-off-by: Joe Smith <joe.smith@email.com>
```

Please use your real name — pseudonymous/anonymous contributions are not
accepted. If your `user.name` and `user.email` git configs are set, `git
commit -s` adds the sign-off automatically. The DCO check on every pull
request enforces this, so unsigned commits will block merging.

## Branches and releases

The default branch, `main`, tracks the published production release.
Use `dev` to integrate changes for the next release.

1. Branch from `dev` with a short-lived, descriptive name such as `fix/session-refresh`.
   Open the pull request against `dev` and merge after review and checks.
2. Keep one local preview (`current`) and one production installation.
   Refresh `current` from the integrated `dev` revision and verify the affected workflows there.
   Record the exact revision and build used for verification.
3. Before replacing production, preserve the previous build and any state needed to restore it.
   Verify the rollback copy by restoring it in isolation and checking startup and the recorded version.
4. Promote the verified candidate to production and check its version and core workflows.
   If verification fails, restore the verified rollback copy and check production again.
5. After [authorized publication](docs/custom-fork.md#publish-an-activated-build), advance `main` to the published revision.
   Verify that `main`, the release tag and production identify the same revision.

Before removing a temporary branch or worktree, check that its work is integrated or preserved in a verified copy, including any uncommitted files.
Keep a verified rollback copy through cleanup and replace it only after verifying its successor.

## Pull requests

- Target `dev`, keep changes focused, and include tests or docs when relevant.
- Sign off your commits with `git commit -s` (see
  [Developer Certificate of Origin](#developer-certificate-of-origin) above).
- **Reference an issue** (see below).
- Fill in the PR template. Bug fixes and features should include reproducible
  evidence in the Demo or Test Plan. For **UI / frontend changes**, check the
  "UI / frontend change" box and attach a **video or images** in the `Demo`
  section showing the new behaviour, so reviewers can see it without checking
  out the branch.
- Under **Release notes**, choose exactly one Yes/No checkbox and keep both
  rows. Choose Yes only for outstanding user-facing features, bug fixes, UX
  changes, and breaking changes; write one line for users in **Changelog**.
  Breaking changes must choose Yes and describe the compatibility impact.
  Features behind a feature flag are eligible only once the flag is enabled for
  users. Choose No for small fixes or improvements, features behind disabled
  flags, and internal changes with no user impact, and delete the Changelog
  section. The complete changelog still credits the PR using its title. This
  records your recommendation; maintainers curate the release notes.

### Database migration reviews

Use the [database practices](docs/DATABASE_BEST_PRACTICES.md) when changing schemas, queries, transactions or storage code.
Describe the impact on existing installations, how to verify ownership and how to roll back.
Refer to the current [code owners](.github/CODEOWNERS) for review.

<a name="every-pr-needs-an-issue"></a>

### When a PR needs an issue

Link the report that describes the work.
Use `Closes #123` when the PR resolves the issue or `Part of #123` for one step.
Include evidence of the problem and how you verified the change on the affected platforms.
