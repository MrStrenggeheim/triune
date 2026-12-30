# Modified for Triune.
"""E2E test: pi executor's ``skills:`` field actually filters which
skills the agent sees.

The Pi executor translates ``skills_filter`` into Pi CLI args at
construction time (``_resolve_pi_skill_args``):

- ``"all"``  → ``--skill <bundle_path>`` for each bundle skill, no
               ``--no-skills`` (Pi host auto-discovery stays on).
- ``"none"`` → ``["--no-skills"]`` (suppresses everything).
- list[name] → ``["--no-skills"]`` plus one ``--skill <bundle_path>``
               per named bundle skill (silent skip for missing names).

This test parametrizes the three filter modes against three fixture
agent bundles whose ``skills/`` subdir ships two distinctively-named
SKILL.md files:

- ``pi-e2e-xyz-greet-c4a8d5``
- ``pi-e2e-xyz-count-d2f6e1``

Inspect the request that reaches the local model server.
"""

from __future__ import annotations

from pathlib import Path

import httpx
import pytest

from tests.e2e._harness_probes import cli_unavailable_reason
from tests.e2e._skill_requests import skill_prompt

pytestmark = pytest.mark.skipif(
    (reason := cli_unavailable_reason("pi")) is not None,
    reason=(
        f"pi skills e2e requires a runnable 'pi' CLI; {reason}. Install/fix Pi to run this module."
    ),
)

_GREET_NAME = "pi-e2e-xyz-greet-c4a8d5"
_COUNT_NAME = "pi-e2e-xyz-count-d2f6e1"


@pytest.mark.parametrize(
    "fixture, expected_visible, expected_hidden",
    [
        # ``skills: all`` → both bundled skills exposed via
        # ``--skill <path>`` flags. Failure mode: the resolver drops
        # the bundle source, the env-var bridge drops the bundle dir,
        # or the ``"all"`` branch is broken. Any of these would leave
        # the agent with zero bundle skills and the ``in text``
        # assertion would fail.
        (
            "pi_skills_all",
            [_GREET_NAME, _COUNT_NAME],
            [],
        ),
        # ``skills: none`` → ``--no-skills`` suppresses both
        # auto-discovery and explicit skills. Failure mode: the
        # env-var bridge drops the filter, the harness wrap defaults
        # to ``"all"``, or the ``"none"`` branch emits stray
        # ``--skill`` flags. Any of these would leak the bundle skills
        # and the ``not in text`` assertion would fail.
        (
            "pi_skills_none",
            [],
            [_GREET_NAME, _COUNT_NAME],
        ),
        # ``skills: [greet]`` → ``--no-skills`` plus exactly one
        # ``--skill`` for the named bundle skill. Failure mode: the
        # per-name filter doesn't apply (counter leaks), or it applies
        # but emits the wrong path (greet missing). Either is caught by
        # one of the two assertions.
        (
            "pi_skills_list",
            [_GREET_NAME],
            [_COUNT_NAME],
        ),
    ],
)
def test_pi_skills_filter_e2e(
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

    # Visibility assertions — the listed skill names MUST appear. If a
    # name is absent, Pi didn't load that skill, which means either the
    # resolver didn't emit ``--skill`` for the bundle source or the
    # AP→harness env-var bridge dropped the bundle dir / filter.
    for name in expected_visible:
        assert name in text, (
            f"fixture={fixture!r}: bundle skill {name!r} should be visible "
            f"to the agent but didn't appear in the submitted prompt. "
            f"Likely the Pi resolver didn't emit ``--skill`` for the bundle "
            f"source, or the AP->harness env-var bridge dropped the bundle "
            f"dir / skills filter. Model request:\n{text[:1500]}"
        )

    # Suppression assertions — the listed names MUST NOT appear. We
    # only assert on OUR distinctive skill names (with the ``c4a8d5`` /
    # ``d2f6e1`` suffix); the user's host skills may legitimately
    # surface in the output but won't match our suffixed names, so the
    # assertion stays clean.
    for name in expected_hidden:
        assert name not in text, (
            f"fixture={fixture!r}: bundle skill {name!r} should be HIDDEN "
            f"from the agent but appeared in the output. The "
            f"``skills: {fixture.removeprefix('pi_skills_')!r}`` filter "
            f"didn't suppress this skill — likely the env-var bridge "
            f'dropped the filter, the harness wrap fell back to ``"all"``, '
            f"or the per-name filter isn't checking each name. "
            f"Model request:\n{text[:1500]}"
        )
