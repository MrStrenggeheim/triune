# Modified for Triune; inherited notices remain applicable.
from __future__ import annotations

import os
import tomllib

import pytest

from scripts.build_subpackages import (
    LEGAL_FILES,
    PACKAGE_DIRS,
    REPO_ROOT,
    staged_package,
)


@pytest.mark.parametrize("package_name", PACKAGE_DIRS)
@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-949bfd1e236f58"
)
def test_subpackage_stages_canonical_legal_files(package_name: str) -> None:
    package_dir = PACKAGE_DIRS[package_name]
    source = REPO_ROOT / package_dir
    project = tomllib.loads((source / "pyproject.toml").read_text())["project"]

    assert project["license"] == "Apache-2.0"
    assert project["license-files"] == list(LEGAL_FILES)

    with staged_package(package_dir) as staged:
        staged_project = tomllib.loads((staged / "pyproject.toml").read_text())["project"]
        assert staged_project == project
        assert (staged / "NOTICE").read_bytes() != (REPO_ROOT / "NOTICE").read_bytes()
        for filename in LEGAL_FILES:
            assert (staged / filename).read_bytes() == (source / filename).read_bytes()


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-bc609d5af27887"
)
def test_staging_preserves_package_depth_for_relative_paths() -> None:
    with staged_package(PACKAGE_DIRS["triune-client"]) as staged:
        assert staged.parent == REPO_ROOT / "sdks"
        assert (staged / "../..").resolve() == REPO_ROOT
