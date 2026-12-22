# Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
"""Request one owner-approved use of a saved login or API key."""

from typing import Any

from omnigent.tools.base import Tool
from omnigent.util.json_types import JsonObject

OPERATION_KINDS = ("https_get", "http", "git_ls_remote", "github_repo", "github_branches")


def valid_vault_request(args: JsonObject) -> bool:
    """Only a fixed operation and optional label can start a request."""
    from omnigent.server.vault_commands.models import Operation

    operation = args.get("operation")
    hint = args.get("item_hint")
    if (
        set(args) - {"operation", "item_hint"}
        or not isinstance(operation, dict)
        or operation.get("kind") not in OPERATION_KINDS
        or set(operation) - {"kind", "target", "auth", "method", "body", "fields"}
        or (
            "item_hint" in args
            and not (isinstance(hint, str) and 1 <= len(hint) <= 256 and hint.isprintable())
        )
    ):
        return False
    try:
        Operation.model_validate(operation)
    except ValueError:
        return False
    return True


class VaultRequestTool(Tool):
    @classmethod
    def name(cls) -> str:
        return "sys_vault_request"

    @classmethod
    def description(cls) -> str:
        return (
            "Ask the owner in chat to select a saved Vault login or API key and approve "
            "one exact operation. Waits for approval and returns the result automatically. "
            "Never include credentials, ask for secrets, or retry without a new request "
            "from the owner."
        )

    def get_schema(self) -> dict[str, Any]:
        operation = {
            "type": "object",
            "required": ["kind", "target"],
            "additionalProperties": False,
            "properties": {
                "kind": {"type": "string", "enum": list(OPERATION_KINDS)},
                "target": {
                    "type": "string",
                    "description": (
                        "Exact public HTTPS URL with a simple path and no query or fragment. "
                        "For git_ls_remote use https://host/owner/repo.git. "
                        "For github_repo or github_branches use owner/repo."
                    ),
                },
                "auth": {
                    "type": "string",
                    "enum": ["bearer", "basic"],
                    "description": "Use basic for a login or bearer (default) for an API key.",
                },
                "method": {
                    "type": "string",
                    "enum": ["GET", "POST", "PUT", "PATCH", "DELETE"],
                    "description": "Required only for kind http.",
                },
                "body": {
                    "type": "object",
                    "description": "Non-secret JSON body required only for POST, PUT or PATCH.",
                },
                "fields": {
                    "type": "array",
                    "items": {"type": "string"},
                    "maxItems": 8,
                    "uniqueItems": True,
                    "description": (
                        "For https_get or http, list the non-secret top-level JSON fields "
                        'needed for the answer, e.g. ["authenticated"] to check Postman Echo '
                        "Basic Auth. Omit only when the HTTP status alone answers the request."
                    ),
                },
            },
        }
        return {
            "type": "function",
            "function": {
                "name": self.name(),
                "description": self.description(),
                "parameters": {
                    "type": "object",
                    "required": ["operation"],
                    "additionalProperties": False,
                    "properties": {
                        "operation": operation,
                        "item_hint": {
                            "type": "string",
                            "minLength": 1,
                            "maxLength": 256,
                            "description": "Optional saved item label to suggest to the owner.",
                        },
                    },
                },
            },
        }
