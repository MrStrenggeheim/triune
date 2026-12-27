# Modified for Triune.
"""Shared fixtures for the onboarding test suite."""

from __future__ import annotations

import pytest

from omnigent.onboarding import extra_install, harness_install


@pytest.fixture
def extra_source(monkeypatch: pytest.MonkeyPatch) -> str:
    """Model a wheel without checkout or VCS metadata and return the expected source."""
    monkeypatch.setattr("omnigent.update_check._find_repo_root", lambda: None)
    monkeypatch.setattr(extra_install, "_installed_vcs_url", lambda: None)
    return "git+https://github.com/MrStrenggeheim/triune@main"


@pytest.fixture(autouse=True)
def _clear_probe_caches() -> None:
    """Isolate the module-level CLI probe caches between tests.

    ``harness_cli_logged_in`` / ``_harness_cli_version_string`` cache
    verdicts process-wide; a positive cached by one test's fake probe
    would leak into the next test's counting assertions.
    """
    harness_install._LOGIN_PROBE_CACHE.clear()
    harness_install._VERSION_PROBE_CACHE.clear()
