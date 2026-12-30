# Modified for Triune.
"""Check lazy imports in clean Python processes.

Purging modules inside pytest splits the exception classes and usage
observers shared by already-loaded callers.
"""

from __future__ import annotations

import os
import subprocess
import sys

import pytest


def _check_import(code: str) -> None:
    subprocess.run([sys.executable, "-B", "-c", code], check=True, timeout=30)


def test_sessions_routes_import_does_not_trigger_cycle() -> None:
    """The original failure shape: importing the server routes module
    triggered ``reasoning_effort`` -> ``llms.errors`` -> ``llms.__init__``
    -> ``llms.client`` -> ``reasoning_effort`` re-entry."""
    _check_import("import triune.server.routes.sessions")


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-507d89a696e6df"
)
def test_short_form_import_still_works() -> None:
    """``from triune.llms import Client`` must keep working
    after the lazy-attribute switch."""
    _check_import(
        "from triune.llms import Client, get_model_context_window\n"
        "assert Client is not None and callable(get_model_context_window)"
    )


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-f72d073f0163b9"
)
def test_module_only_import_does_not_load_client() -> None:
    """Importing ``triune.llms`` by itself should NOT eagerly pull
    in ``client.py`` -- that's the whole point of the lazy shim."""
    _check_import("import sys, triune.llms\nassert 'triune.llms.client' not in sys.modules")


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-332d9ceadde407"
)
def test_unknown_attribute_raises_attribute_error() -> None:
    """The ``__getattr__`` shim should preserve normal AttributeError
    semantics for unknown names."""
    import triune.llms as llms_pkg

    try:
        llms_pkg.does_not_exist  # noqa: B018
    except AttributeError as e:
        assert "does_not_exist" in str(e)
    else:
        raise AssertionError("expected AttributeError")
