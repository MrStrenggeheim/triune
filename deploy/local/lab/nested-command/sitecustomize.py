# Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
"""Run the command probe only inside the guest's opt-in direct runner."""

import os

if os.environ.pop("TRIUNE_LAB_NESTED_COMMAND", None) == "1":
    from nested_runner_probe import install_command_fixture

    install_command_fixture()
