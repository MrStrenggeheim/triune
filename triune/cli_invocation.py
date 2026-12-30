"""How to spell a ``triune`` command back to the user.

When a deployment wraps the CLI (e.g. ``wrapper triune``) it sets
``TRIUNE_WRAPPER_COMMAND`` and refuses naked ``triune`` calls (see the
wrapper guard in :mod:`triune.cli`). Followup hints that tell the user to run
a command must then name the wrapper (``wrapper triune stop``) rather than the
naked binary (``triune stop``), or they suggest exactly the command the guard
rejects. :func:`cli_invocation` centralizes that spelling: hints interpolate it
in place of the leading ``triune`` token so every one honors the
configured wrapper.
"""

# Modified for Triune.

from __future__ import annotations

import os
from collections.abc import Mapping

DEFAULT_CLI_NAME = "triune"
WRAPPER_COMMAND_ENV = "TRIUNE_WRAPPER_COMMAND"


def cli_invocation(*, name: str = DEFAULT_CLI_NAME, env: Mapping[str, str] | None = None) -> str:
    """Return the token that invokes the CLI: the configured wrapper, else ``name``.

    Use the supplied executable name when no wrapper is configured.
    A hint reads ``triune stop`` normally and ``wrapper triune stop`` when
    ``TRIUNE_WRAPPER_COMMAND=wrapper triune``.
    """
    if env is None:
        env = os.environ
    return (env.get(WRAPPER_COMMAND_ENV) or "").strip() or name
