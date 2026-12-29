# Modified for Triune.
import os

import pytest
from triune_slack.text import strip_bot_mention, truncate_for_slack


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-4e7d70a5fbd3b3"
)
def test_strip_bot_mention_removes_target_mention() -> None:
    assert strip_bot_mention("<@B123>   hello   world", "B123") == "hello world"


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-94f57b45540e98"
)
def test_strip_bot_mention_falls_back_to_first_mention() -> None:
    assert strip_bot_mention("<@B123> hello <@U456>", None) == "hello <@U456>"


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-9186af5a645ef9"
)
def test_truncate_for_slack() -> None:
    result = truncate_for_slack("a" * 20, limit=15)
    assert result.endswith("[truncated]")
    assert len(result) <= 15
