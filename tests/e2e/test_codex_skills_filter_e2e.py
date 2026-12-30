# Modified for Triune.
"""E2E test: codex executor's ``skills:`` field actually filters
which skills the agent sees.

The codex executor populates a per-conversation ``$CODEX_HOME/skills/``
with symlinks to bundle / host skill directories based on the spec's
``skills_filter`` (``"all"`` / ``"none"`` / list). Codex itself
auto-discovers skills under ``$CODEX_HOME/skills/<name>/SKILL.md`` and
injects each skill's name + description into the system prompt.

This test parametrizes the three filter modes against three fixture
agent bundles whose ``skills/`` subdir ships two distinctively-named
SKILL.md files:

- ``codex_e2e_xyz_greet_a3f9c2``
- ``codex_e2e_xyz_count_b8d4e7``

Inspect the request that reaches the local model server.
"""

from __future__ import annotations

from pathlib import Path

import httpx
import pytest

from tests.e2e._harness_probes import cli_unavailable_reason
from tests.e2e._skill_requests import skill_prompt

pytestmark = pytest.mark.skipif(
    (reason := cli_unavailable_reason("codex")) is not None,
    reason=(
        "codex skills e2e requires a runnable 'codex' CLI; "
        f"{reason}. Install/fix Codex to run this module."
    ),
)

_GREET_NAME = "codex_e2e_xyz_greet_a3f9c2"
_COUNT_NAME = "codex_e2e_xyz_count_b8d4e7"


@pytest.mark.parametrize(
    "fixture, expected_visible, expected_hidden",
    [
        # ``skills: all`` → both bundled skills exposed.
        # Failure mode: populator skips the bundle source, or the
        # ``HARNESS_CODEX_BUNDLE_DIR`` env-var bridge drops the
        # workdir, or the populator's ``"all"`` branch is broken.
        # Any of these would leave the agent with zero bundle
        # skills and the ``in text`` assertion would fail.
        (
            "codex_skills_all",
            [_GREET_NAME, _COUNT_NAME],
            [],
        ),
        # ``skills: none`` → neither bundled skill exposed.
        # Failure mode: the env-var bridge drops
        # ``HARNESS_CODEX_SKILLS_FILTER``, the harness wrap
        # defaults to ``"all"``, the populator's ``"none"`` branch
        # creates the directory anyway. Any of these would leak the
        # bundle skills into the agent's index and the ``not in
        # text`` assertion would fail with the leaked name.
        (
            "codex_skills_none",
            [],
            [_GREET_NAME, _COUNT_NAME],
        ),
        # ``skills: [greet]`` → only the named skill exposed.
        # Failure mode: per-name filter doesn't apply (counter
        # leaks), or filter applies but uses wrong source priority
        # (greet missing because populator looked only at host).
        # Either failure is caught by one of the two assertions.
        (
            "codex_skills_list",
            [_GREET_NAME],
            [_COUNT_NAME],
        ),
    ],
)
def test_codex_skills_filter_e2e(
    http_client: httpx.Client,
    mock_llm_server_url: str,
    live_runner_id: str,
    fixture: str,
    expected_visible: list[str],
    expected_hidden: list[str],
    tmp_path: Path,
) -> None:
    """The skill index must include exactly the requested bundle skills."""
    text = skill_prompt(http_client, live_runner_id, fixture, tmp_path, mock_llm_server_url)

    # Visibility assertions — the listed skill names MUST appear.
    # If a name is absent, codex didn't auto-discover that skill,
    # which means either the populator didn't materialize it under
    # ``$CODEX_HOME/skills/<name>/`` or codex's discovery walk
    # didn't see it. Both indicate a bridge regression.
    for name in expected_visible:
        assert name in text, (
            f"fixture={fixture!r}: bundle skill {name!r} should be visible "
            f"to the agent but didn't appear in the submitted prompt. "
            f"Likely the codex populator didn't symlink the bundle source, "
            f"or the AP→harness env-var bridge dropped "
            f"HARNESS_CODEX_BUNDLE_DIR / HARNESS_CODEX_SKILLS_FILTER. "
            f"Model request:\n{text[:1500]}"
        )

    # Suppression assertions — the listed names MUST NOT appear.
    # We only assert on OUR distinctive skill names (with the
    # ``a3f9c2`` / ``b8d4e7`` suffix); the user's host
    # ``~/.codex/skills/`` may legitimately contain other skills
    # that surface in the agent's output, but those won't match our
    # suffixed names so the assertion stays clean.
    for name in expected_hidden:
        assert name not in text, (
            f"fixture={fixture!r}: bundle skill {name!r} should be HIDDEN "
            f"from the agent but appeared in the output. The "
            f"``skills: {fixture.removeprefix('codex_skills_')!r}`` filter "
            f"didn't suppress this skill — likely the env-var bridge "
            f"dropped HARNESS_CODEX_SKILLS_FILTER, the harness wrap "
            f'fell back to ``"all"``, or the per-name filter isn\'t '
            f"checking each name. Model request:\n{text[:1500]}"
        )
