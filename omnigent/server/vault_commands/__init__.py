# Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
"""Only typed, owner-approved operations cross the isolated command socket."""

from .catalog import cli_catalog
from .client import available, execute
from .models import CommandError, CommandResult, Operation, Parameter

__all__ = [
    "CommandError",
    "CommandResult",
    "Operation",
    "Parameter",
    "available",
    "cli_catalog",
    "execute",
]
