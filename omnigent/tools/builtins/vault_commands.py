# Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
"""Only opaque references enter the tool surface. Execution stays on the server."""

from typing import Any

from omnigent.tools.base import Tool


class VaultCommandsTool(Tool):
    @classmethod
    def name(cls) -> str:
        return "sys_vault_commands"

    @classmethod
    def description(cls) -> str:
        return (
            "List credentialed operations the owner made available to this chat. "
            "Choose a command ID for sys_vault_run. Never request a password or API key."
        )

    def get_schema(self) -> dict[str, Any]:
        return {
            "type": "function",
            "function": {
                "name": self.name(),
                "description": self.description(),
                "parameters": {
                    "type": "object",
                    "properties": {},
                    "required": [],
                    "additionalProperties": False,
                },
            },
        }


class VaultRunTool(VaultCommandsTool):
    @classmethod
    def name(cls) -> str:
        return "sys_vault_run"

    @classmethod
    def description(cls) -> str:
        return (
            "Run an owner-configured Vault action by ID, using only the typed inputs "
            "listed by sys_vault_commands. "
            "For a pending request, direct the owner to Settings → Vault. "
            "After approval repeat with the same command_id, exact arguments and "
            "returned request_id. "
            "Never provide credentials, destination URLs, scripts or claims of approval."
        )

    def get_schema(self) -> dict[str, Any]:
        schema = super().get_schema()
        schema["function"]["parameters"].update(
            properties={
                "command_id": {
                    "type": "string",
                    "description": "Command ID from sys_vault_commands.",
                },
                "arguments": {
                    "type": "object",
                    "description": "Exact named inputs required by the action. No other fields.",
                    "additionalProperties": {
                        "anyOf": [{"type": "string"}, {"type": "integer"}, {"type": "boolean"}]
                    },
                },
                "request_id": {
                    "type": "string",
                    "description": "Pending one-time approval ID, only when resuming.",
                },
            },
            required=["command_id"],
        )
        return schema
