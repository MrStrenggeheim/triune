# Deterministic release pipeline
<!-- Modified for Triune. -->

This historical design describes the [upstream project](../NOTICE) in July 2026.
For Triune publication, follow the [product guide](../docs/custom-fork.md#publish-an-activated-build).

## Release stages

The upstream design separated release preparation, publication and finalization.
Maintainers retained control of approval, release notes and downstream packaging.

| Stage | Automated checks and outputs | Maintainer decision |
| --- | --- | --- |
| Prepare | Check the source revision, versions and lockfile, then preview the changes | Choose the version and revision |
| Tag | Match an existing tag to the intended commit or create a protected tag | Authorize the release candidate |
| Publish | Build and check distributions from the tagged revision | Approve the exact artifacts |
| Finalize | Check publication, release notes and documentation before marking a release current | Approve final releases only |
| Package | Generate a formula change from a template and run packaging checks | Review dependency and platform changes |

The design kept release candidates as drafts and used separate approvals for final releases.
A workflow rerun had to verify existing tags and artifacts before resuming.
The July 16 correction withdrew automatic upload retries and validation on runners without a fresh view of the package index.
A stale mirror could hide a successful upload, so maintainers had to verify the published version independently.

## Historical comparison

The upstream survey below records the rationale for these choices.
Its references to local release workflows describe the upstream project at the time.

## What peer projects do (survey, 2026-07)

### pi (`earendil-works/pi`)

Lean solo-maintainer automation, no release branches, no rc channel — cadence
(a release every 1–2 days) substitutes for candidates. Mechanics worth noting:

- **Draft-then-flip**: binaries staged on a *draft* GH release; the release is
  made public only after npm publish succeeds; any failure deletes the draft;
  the workflow *refuses to mutate an already-published release*.
- **Idempotent publish**: `npm view <pkg>@<ver>` before every upload, skip if
  present — re-running a tag workflow after a partial failure heals it.
  (The direct inspiration for the `skip-existing` PyPI probe above.)
- **Recovery dispatch**: the tag-triggered build workflow has a
  `workflow_dispatch` twin with `tag` + `source_ref`, labeled "release
  recovery only".
- Lockstep versions across 4 npm packages enforced by one sync script with a
  check mode (their `sync-versions.js` ≈ our `update_versions.py`).
- Release notes: maintainer runs pi's own `/cl` prompt to audit CHANGELOG
  entries with a human-confirm step — the same posture as our
  `draft-release-notes.yml` + human curation.
- Pre-publish smoke is a *manual* isolated-install checklist in AGENTS.md;
  **no automated post-publish validation exists** in their CI.

### opencode (`anomalyco/opencode`)

Continuous-publish machine: every push to `dev` ships an npm prerelease under
a branch-named dist-tag; an hourly bot assembles a `beta` branch (with their
own agent resolving merge conflicts); a real "latest" release is **one
`workflow_dispatch` click** (bump dropdown) — build, sign, notarize, npm,
Docker, AUR, Homebrew, LLM-authored release notes, Discord announce, all
unattended. Relevant mechanics:

- Bot pushes via a **GitHub App token** (`create-github-app-token`), never a
  PAT — same identity pattern as the upstream CI App.
- Same idempotent already-published-skip before every npm publish.
- npm auth is OIDC trusted publishing, zero registry tokens in CI.
- Fully autonomous LLM changelog with *no* human review gate, and no
  environment protection on the publish job at all.
- Docs are evergreen/unversioned, deployed on push, fully decoupled from
  releases.

### Cross-cutting (both)

- **Neither peer automates post-publish validation** (clean-env install of
  the just-published artifact + run it).
- **Neither has an rc→final concept** — both rebuild rather than promote.
  Rebuilding the final from the same `release/vX.Y.0` (rather than promoting rc
  artifacts) is also what our model does; PyPI's no-reupload rule makes
  rebuild-and-restamp the pragmatic norm.
- Both decouple docs publishing from the release pipeline structurally — which
  supports keeping our site PRs as separate human-reviewed merges rather than
  folding them into `release.yml`.

### cline (`cline/cline`)

Three independent release trains (VS Code extension, CLI, SDK), all
`workflow_dispatch`, all preconditioned on a *human-authored* version-bump +
changelog PR — despite appearances, no bot writes their bumps. Worth stealing:

- **Tag/SHA idempotency guard** (`ext-vscode-publish-stable.yml`, "Resolve
  Release Tag"): tag exists → assert it points at the tested SHA (no-op on
  match, hard-fail on mismatch); tag absent → create it from the tested SHA
  after asserting that SHA is an ancestor of `main`. Verbatim the semantics
  `release.yml`'s plan/execute jobs adopt.
- **Gate placement**: the named-required-reviewer GitHub Environment guards
  *only* the VS Code Marketplace publish (highest blast radius); CLI/SDK get a
  typed `confirm_publish: "publish"` string. Principle: spend the heavyweight
  second-person gate on the irreversible step only.
- **Changelog-as-gate**: publish hard-fails if the changelog's top entry ≠ the
  version, then reuses that section as the release body (and a Slack post).
  Our equivalent is finalize's "CHANGELOG PR merged" check.
- No release branches, no rc versions (marketplace "pre-release" is a flag on
  a normal version), no post-publish validation, no rollback story.

### kilocode (`Kilo-Org/kilocode`)

Product forked from cline, but the *release pipeline* is forked from opencode
(they even poll `anomalyco/opencode` releases to sync). Main train: **one
dispatch** (`bump` dropdown, `pre_release` defaults true) → version → build →
**validate matrix** (executes the built binary on macOS/Linux/Windows/Alpine)
→ **smoke-test** (real eval tasks against the *draft release's* assets) →
unattended publish to npm/Marketplace/GHCR/AUR/brew. No environment gate at
all on that train.
The interesting part is the **JetBrains train**, the only peer flow with true
rc→stable promotion: `prepare-jetbrains-release.yml` (`kind: rc|stable`,
`version`, `from_tag`) opens a release branch + PR; the human *merge* of that
PR is the approval gate; `publish-jetbrains.yml` fires on the merge, with a
dispatch fallback for re-runs; rc tags chain `-rc.1 … -rc.15 → stable`.

**Considered variant for the upstream project** (from the JetBrains pattern): have
`release.yml` open a bump *PR* onto `release/vX.Y.0` instead of pushing directly,
making the merge a second-person cut-approval and running CI on the bump
commit. Rejected as the default: the bump is deterministic robot output
(`update_versions.py` + `check`), the cut is fully reversible, the secure
repo's gates re-verify everything against the tag before anything publishes,
and the extra merge per rc works against the 1–2-runs goal. Easy to switch to
later if a second-person cut gate is ever wanted.

### goose (`block/goose` → now `aaif-goose/goose`)

The closest org-shape analogue (big-company compliance, busy monorepo,
canary + stable channels, release branches). Minor release = weekly scheduled
bump PR → human merge → auto-cut `release/X.Y.0` + release PR → human runs two
copy-pasted `git tag && git push` commands → everything downstream (10-platform
build, signing, GHCR + SLSA, LLM release notes, Discord, auto-created next
hotfix branch) is automatic. ~5 human actions per minor. Findings that matter:

- **Their gate is a repo-wide tag-protection ruleset** (create/update/delete
  blocked on *all* tags without bypass privilege), not environment reviewers —
  environments are used only to scope secrets. Cheap, auditable.
- **They hit the `GITHUB_TOKEN` event-suppression gotcha in production**:
  their LLM release-notes workflow runs on `workflow_run` *specifically*
  because `release: published` doesn't fire for token-authored releases — the
  same trap our App-token choices are designed around (and that
  `draft-release-notes.yml` already dodges the same way).
- Their SDK packages **silently drifted out of lockstep** because nothing
  asserts it — the failure mode our `update_versions.py check` prevents, and
  an argument for running it in CI permanently (see hardening below).
- Canary = a single floating GH release overwritten in place; promotion is
  always rebuild-from-source, never relabel.
- No dry-run, no post-publish validation, dependency scan *not* wired as a
  publish gate, idempotency uneven, no rollback runbook.

### hermes (`NousResearch/hermes-agent`)

Real and public. CalVer tags (`v2026.7.7.2`), no release branches, no rc
channel, weekly cadence with same-day suffixed hotfixes; releasing is a local
`release.py` a maintainer runs (~3 actions), with GH Actions as reactive side
effects. Worth stealing:

- **Lockstep-as-a-test**: a real CI test asserts their four version locations
  agree — drift is caught structurally no matter how it happened (bad merge,
  cherry-pick, manual edit), not just when the bump script runs.
- **PyPI publish uses `skip-existing: true`** (pypa action) — direct precedent
  for the partial-publish healing proposed for the secure repo.
- **Re-publish escape hatch**: `upload_to_pypi.yml` has a dispatch with a
  `confirm_tag` input documented as "re-publish an existing tag" — the
  idempotent-retry shape our secure-repo dispatch already has via `ref`.
- Bounded poll-with-warning (not hard-fail) when reading back a just-created
  release/tag that may lag — adopted in the `validate` job's PyPI polling.
- Cautionary tale: their dependency-manifest review ruleset was empirically
  self-merged around on a real release PR — review gates that the same person
  can approve are decoration. (The secure repo's separate-org reviewer set
  doesn't have this hole; keep it that way.)

### Cross-cutting (all six)

- **Nobody automates post-publish validation** — the secure repo `validate`
  job is ahead of every peer surveyed.
- **Nobody has versioned docs** — all continuous-deploy latest-only. The
  `X.Y-docs` staging design has no prior art to borrow; it's already built and
  just needs the sweep gate.
- **Nobody has a backport/patch-branch story** as good as `release/vX.Y.0` +
  cherry-pick; cline maintains one frozen legacy branch, kilocode has nothing.
- Pre-publish smoke against built artifacts (kilocode) ≈ the secure repo's
  existing smoke-install gate. Parity, not a gap.
- **Nobody documents rollback/yank**.
- rc→final promotion is rebuild-from-the-pinned-ref everywhere it exists at
  all (goose canary→stable, kilocode JetBrains) — never artifact relabeling.
  Validates our model: the final independently re-runs build+scan+publish
  from `release/vX.Y.0`, which the mandatory dependency scan requires anyway.
- The upstream proposal required a dependency scan before publication and isolated the publisher.
