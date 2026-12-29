# Triune automation and attribution
<!-- Modified for Triune. -->

Historical bot identities and installation details belong to the [upstream project](../NOTICE).
Preserve the authors and co-authors recorded in existing commits.
Use only identities authorized for the current repository when creating new commits or reviews.

## Review evidence

The [review helper](../dev/agent-skills/otto-pr-review-loop/review_cycle.py) recognizes automated review comments from `github-actions[bot]`.
It checks the review markers and completion artifacts for the current pull request head.
A display name, co-author trailer or copied marker alone cannot establish that a workflow ran.

The helper requires the target repository to deploy and enable receipt-producing Polly and Open Code Review workflows.
The Triune distribution leaves that deployment to the target repository.
Record missing or disabled workflows as unavailable review coverage.

If a workflow posts as a separate GitHub App, its comments do not satisfy this check.
Before relying on a different publisher, verify the installation and update the helper and [review tests](../tests/dev/test_resolve_review_cycle.py) together.

## Publication

Use the repository's configured publication mode and identity.
Keep signing material and installation credentials outside the checkout.
For release permissions and operator steps, see the [product guide](custom-fork.md#publish-an-activated-build).
