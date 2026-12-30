# Modified for Triune.
"""The CLI and browser preserve the same path without leaking URL credentials."""

import pytest

from triune.util.server_url import ServerUrl, display_server_url


@pytest.mark.parametrize(
    ("address", "expected"),
    [
        ("http://127.0.0.1:6767/", "http://127.0.0.1:6767"),
        ("https://[::1]:8080/team/", "https://[::1]:8080/team"),
        ("https://example.test/a%20b/chat///", "https://example.test/a%20b/chat"),
        ("https://example.test/base/?view=recent#item", "https://example.test/base"),
        ("https://example.test/base?#", "https://example.test/base"),
    ],
)
def test_display_matches_api_mount(address: str, expected: str) -> None:
    direct = ServerUrl(address)
    assert direct == ServerUrl.from_api_base(address)
    assert direct.api_base == direct.display == display_server_url(address) == expected
    assert ServerUrl(direct.api_base) == direct


@pytest.mark.parametrize(
    "address",
    [
        "https://example.test/?o=42",
        "https://example.test/team?%6F=",
        "https://person:password@example.test",
        "https://[missing",
        "https://example.test:0",
        "https://example.test:70000",
        "https://example.test\\@other.test",
        "http://bad\nhost",
        "file:///tmp/config",
        "/relative",
    ],
)
def test_invalid_or_ambiguous_destinations_are_never_rewritten(address: str) -> None:
    with pytest.raises(ValueError) as exc:
        ServerUrl.from_api_base(address)
    assert "password" not in str(exc.value)
    assert display_server_url(address) == "(invalid server URL)"
