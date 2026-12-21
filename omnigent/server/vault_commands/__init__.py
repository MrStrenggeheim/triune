# Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
"""Only typed, owner-approved operations cross the isolated command socket."""

from .client import available, execute
from .models import CommandError, CommandResult, Operation

__all__ = ["CommandError", "CommandResult", "Operation", "available", "execute"]
