---
name: feature-inputs
description: Read the input and ticket, choose the mode, run preflight, and check for existing delivery.
---

# Start a feature run

<!-- Modified for Triune. -->

## Rules for both modes

Stay within the requested feature and cover the CUJs you identify.
Make and record product and technical decisions yourself.
For `feature_url`, use `feature-requirements` and `feature-design` to distinguish oversized tickets and genuine human decisions from routine choices.

Include necessary refactors and shared changes with tests for every affected consumer.
Leave unrelated features, cleanup and upgrades for separate tickets.
Record useful follow-ups in the PR and handoff.
Recheck the entire final diff against the requirements, including fixes for CI, Polly and Open Code Review (OCR).

Bind results to the tested base and head.
Rerun affected checks after any new head or changed test.
Polly and OCR independently review published PRs.
Resolve all findings and CI failures before claiming success.
Never substitute your own judgment for those reviews or create child sessions for self-review.
Apply the completion criteria in the startup instructions and use the exact outcomes in `feature-handoff`, including for early stops.

Write PRs, comments and commits in plain, direct prose.
Comment code only for non-obvious constraints.
Under a Databricks-network `--server`, read `dev/agent-environment.md` in the Omnigent checkout before installing packages.

## Input contract

You are invoked with exactly one work source:

- `feature_url`: a Linear feature ticket, e.g.
  `https://linear.app/omnigent/issue/OMNI-1234`. Build this feature.
- `review_pr`: a canonical GitHub PR URL for a PR this agent opened, where a
  trusted human requested changes. Load the shared `otto-review-remediation`
  skill; it takes precedence over the build phases. Preserve the scanner's
  `review_fingerprint` and `review_requests` ids in the final handoff.

Optional fields:

- `skip_push` (boolean): commit locally and stop before any push or PR. It takes
  precedence over a CI publisher contract.
- `public` (boolean): share this session public-read as the first preflight
  action.

## Preflight (first turn)

1. If `public: true`, call `sys_session_share` with no `session_id`,
   `user_id: "__public__"`, `level: "read"`. If it returns `access_denied`, note
   that and continue.
2. Confirm the workspace: `git remote get-url origin` is
   `omnigent-ai/omnigent`, the worktree is on a fresh branch off current
   `main` (in `review_pr` mode, the PR's current head branch instead), and
   `git`, `gh` (`gh auth status`), and the test runner work.
3. Read the ticket with the Linear GraphQL API, using
   `${LINEAR_API_KEY:-$DATABRICKS_LINEAR_API_KEY}` (local runs set the first,
   `--server` runs the second): title, description, comments, labels, parent,
   children, and attachments. Read the parent too when there is one; a child
   ticket's scope is the child itself.
4. **Check for existing delivery.** Search open and recently merged PRs
   (`gh pr list --search`, the ticket key, and the ticket's GitHub attachments)
   and `main` for the feature. If it is already delivered, stop with
   `nothing_to_build`, naming the PR or commit. If an open PR is in progress,
   stop with `needs_more_info` naming it rather than opening a competing PR.

If you can't read the ticket or reach your tooling, stop with `needs_more_info`
and say what is missing. Don't narrate a clean preflight.

Then load `feature-requirements`.
