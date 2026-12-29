# Modified for Triune.
"""Usage telemetry for the Triune server.

This package provides fire-and-forget product analytics.  Import the
top-level helpers rather than reaching into submodules directly:

    from triune.telemetry import emit, is_disabled

The :func:`emit` function accepts any event dataclass defined in
:mod:`triune.telemetry.events`.
"""

from __future__ import annotations

from triune.telemetry.client import emit, init_client, is_disabled

__all__ = [
    "emit",
    "init_client",
    "is_disabled",
]
