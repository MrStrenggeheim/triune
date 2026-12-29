# Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
"""Verify the publication boundary without contacting any recipient."""

from pathlib import Path

import pytest
from build_site import main

# Synthetic values for temporary output only.
FIELDS = {
    "--publisher": "Fixture & Co <Local>",
    "--support-email": "support+app@fixture.internal",
    "--privacy-email": "privacy@fixture.internal",
    "--report-retention": "Report retention fixture.",
    "--report-response": "Review target fixture.",
    "--mail-retention": "Mail retention fixture.",
}


def release(root: Path, fields: dict[str, str]) -> None:
    main(["release", str(root), *(part for pair in fields.items() for part in pair)])


@pytest.mark.parametrize("missing", FIELDS)
def test_missing_decision_creates_nothing(tmp_path, missing):
    root = tmp_path / "out"
    with pytest.raises(SystemExit, match="2"):
        release(root, {key: value for key, value in FIELDS.items() if key != missing})
    assert not root.exists()


@pytest.mark.parametrize(
    "change",
    [
        {"--publisher": "  "},
        {"--report-retention": "Still undecided"},
        {"--report-response": "TBD"},
        {"--support-email": "app@example.org"},
        {"--privacy-email": "privacy@fixture.invalid"},
        {"--privacy-email": "privacy@fixture.internal?bcc=other@fixture.internal"},
    ],
)
def test_unusable_contacts_or_placeholders(tmp_path, change):
    root = tmp_path / "out"
    with pytest.raises(SystemExit, match="2"):
        release(root, FIELDS | change)
    assert not root.exists()


def test_approved_fields_are_escaped_and_preview_cannot_overwrite(tmp_path):
    root = tmp_path / "out"
    release(root, FIELDS)
    with pytest.raises(SystemExit, match="2"):
        main(["preview", str(root)])
    for slug in ("privacy", "support", "deletion"):
        html = (root / "triune" / slug / "index.html").read_text()
        assert "Fixture &amp; Co &lt;Local&gt;" in html
        assert "noindex" not in html and "[publisher pending]" not in html
        assert 'href="mailto:privacy@fixture.internal"' in html
        if slug == "support":
            assert 'href="mailto:support+app@fixture.internal"' in html
        else:
            assert FIELDS["--mail-retention"] in html
            assert FIELDS["--report-retention"] in html
        if slug != "deletion":
            assert FIELDS["--report-response"] in html
