"""The review book and agent lookup must resolve the same production examples."""

import os

import pytest

from dev import design_catalog as catalog


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-2239fc985c06dd"
)
def test_catalog_links_resolve() -> None:
    assert catalog.check() == []


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-6d2012c25f1462"
)
def test_stale_owner_and_story_are_actionable() -> None:
    entry = dict(catalog.load_catalog()[0], owner="missing.tsx")
    entry["story"] = entry["story"].split("#")[0] + "#RenamedStory"
    failures = catalog.validate([entry], catalog.SOURCE)
    assert any("missing owner" in message for message in failures)
    assert any("RenamedStory" in message for message in failures)
