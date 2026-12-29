<!-- Modified for Triune. -->
### 4.4 — Write a live-validation prompt a human can paste to an agent

Give the reviewer an **agent-ready prompt** to run against a local checkout of the fix.
Use the recovered `journey`, `facets`, and `bug_url` to specify the exact steps that used to fail.
Include concrete inputs, routes or clicks and the corrected result for every reproduced facet.

Put it where it belongs for the path you're on, and carry the same text in the
`validation_prompt` handoff field either way:
- **Direct author path (your PR already exists):** treat
  `.triune/pr-body.md` as the source of truth for the complete description
  through the final handoff, not merely as input to initial PR creation. Add the
  **"Validate the fix live"** section to that saved file, preserve the existing
  template sections, run the template validator again, then sync that exact file
  with `gh pr edit <pr> --body-file .triune/pr-body.md`. Never make a live-body
  edit without making the same edit in the saved file first.
- **Workflow-owned author path (no PR exists yet):** before the final handoff,
  generate the bare `validation_prompt` from the recovered journey and add a
  **"Validate the fix live"** section to `.triune/pr-body.md`.
  Tell the reviewer to check out the PR branch once it is published, then give the local validation command.
  Validate the saved body, make no `gh` call, and leave it
  in the worktree for the resolve artifact bundle. This prompt/body preparation
  is the only part of Step 4 performed in deferred mode.
- **Review path (someone else's PR):** don't rewrite their PR body — post the
  **"Validate the fix live"** block as a PR comment (`gh pr comment <pr>`) so the
  reviewer and author get the command without you editing their description.

Before syncing an authored PR body or writing the final handoff, refresh its
Test Plan and Demo against the current authored commit (the final pushed head on
direct runs). Distinguish tests rerun on that commit from earlier evidence and
remove stale footage claims. Keep the live-validation prompt short
enough not to repeat the whole Test Plan. After editing the saved body, rerun
the target's template validator and advisory hygiene checker when available.
If a later push changes the evidence, repeat this review before the handoff.

Check out the PR using its actual number when available and follow the [local validation setup](../../../agent-skills/otto-drive-pr/preview.md).
Name the affected `validation_surface` and use the harness that reproduces the issue.
For a Claude Code journey, run the following from the PR checkout while its development pod is running.

```sh
triunedev triune claude -p '<validation_prompt>' --server '<server-url>'
```

Use the URL labeled `server` in the development pod.
Put the concrete journey in the posted command and keep the bare prompt text in the `validation_prompt` handoff field.
