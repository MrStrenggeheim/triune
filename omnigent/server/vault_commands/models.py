# Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
"""Wire types shared by the API and the independently installed executor."""

from __future__ import annotations

import base64
import json
import math
import re
from typing import Annotated, Any, Literal
from urllib.parse import quote, quote_plus, urlsplit

from pydantic import (
    BaseModel,
    ConfigDict,
    Field,
    JsonValue,
    SerializerFunctionWrapHandler,
    model_serializer,
    model_validator,
)

MAX_PACKET = 128 * 1024
MAX_BRANCHES = 30
_HOST = re.compile(r"(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{1,62}")
_PATH = re.compile(r"(?:/[a-zA-Z0-9._~-]+)*/?")
_REPO = re.compile(r"[A-Za-z0-9][A-Za-z0-9-]{0,38}/[A-Za-z0-9_][A-Za-z0-9_.-]{0,99}")
_SECRET_FIELD = re.compile(
    r"password|passwd|passphrase|secret|credential|token|key|cookie|authorization|signature|session|bearer|private",
    re.IGNORECASE,
)
_LABEL = re.compile(r"[A-Za-z0-9][A-Za-z0-9 _./:+-]{0,127}")
_PRIVATE = re.compile(r"^(?:gh[pousr]_|github_pat_|sk-|AKIA|eyJ|xox[baprs]-)|[A-Za-z0-9_-]{32,}")
_NAME = re.compile(r"[a-zA-Z_][a-zA-Z0-9_]{0,47}")
_REPO_FIELDS = {
    "private",
    "archived",
    "default_branch",
    "stargazers_count",
    "forks_count",
    "open_issues_count",
}


class CommandError(Exception):
    """Always use fixed, non-provider error messages."""


class WireModel(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True, hide_input_in_errors=True, frozen=True)


_SLUG = re.compile(r"[A-Za-z0-9_][A-Za-z0-9_.-]{0,99}")
_PAYMENT = re.compile(
    r"pay(?:ment|out)?|billing|charge|purchase|checkout|transfer|refund|invoice", re.I
)
Risk = Literal["read", "write", "payment"]
Argument = str | int | bool


def valid_name(value: str) -> bool:
    return bool(_NAME.fullmatch(value) and not _SECRET_FIELD.search(value)) and value not in {
        "__proto__",
        "constructor",
        "prototype",
    }


class Parameter(WireModel):
    type: Literal["slug", "repository", "integer", "choice", "boolean", "text"]
    choices: list[str] = Field(default_factory=list, max_length=20)

    @model_validator(mode="after")
    def validate_choices(self) -> Parameter:
        if (
            (self.type == "choice") != bool(self.choices)
            or len(set(self.choices)) != len(self.choices)
            or any(not _SLUG.fullmatch(item) or ".." in item for item in self.choices)
        ):
            raise ValueError("Invalid choice list.")
        return self

    def accepts(self, value: object) -> bool:
        if self.type == "integer":
            return (
                isinstance(value, int) and not isinstance(value, bool) and 1 <= value <= 2147483647
            )
        if self.type == "boolean":
            return type(value) is bool
        if not isinstance(value, str):
            return False
        if self.type == "choice":
            return value in self.choices
        if self.type == "text":
            return (
                1 <= len(value) <= 512
                and value.isprintable()
                and not value.lstrip().startswith(("-", "@"))
                and bool(value.strip())
            )
        pattern = _REPO if self.type == "repository" else _SLUG
        return bool(pattern.fullmatch(value) and ".." not in value)


def _validate_body(value: JsonValue, depth: int = 0) -> None:
    if depth > 6:
        raise ValueError("JSON body is too deep.")
    if isinstance(value, dict):
        for key, item in value.items():
            if not valid_name(key):
                raise ValueError("Invalid or sensitive JSON key.")
            _validate_body(item, depth + 1)
    elif isinstance(value, list):
        for element in value:
            _validate_body(element, depth + 1)
    elif isinstance(value, (int, float)) and (abs(value) > 2**53 - 1 or not math.isfinite(value)):
        raise ValueError("Unsupported JSON number.")
    elif isinstance(value, str) and not value.isprintable():
        raise ValueError("Unexpected control character.")


class Operation(WireModel):
    kind: Literal["https_get", "github_repo", "github_branches", "git_ls_remote", "http", "cli"]
    target: str = Field(min_length=1, max_length=2048)
    auth: Literal["bearer", "basic"] = "bearer"
    fields: list[str] = Field(default_factory=list, max_length=8)
    method: Literal["GET", "POST", "PUT", "PATCH", "DELETE"] | None = None
    body: dict[str, JsonValue] | None = None
    definition: str | None = Field(default=None, pattern=r"^[a-f0-9]{64}$")
    arguments: dict[str, Argument] = Field(default_factory=dict, max_length=8)
    parameters: dict[str, Parameter] = Field(default_factory=dict, max_length=8)

    @model_serializer(mode="wrap")
    def serialize(self, handler: SerializerFunctionWrapHandler) -> dict[str, Any]:
        data = handler(self)
        if self.kind != "http":
            data.pop("method", None)
            data.pop("body", None)
        if self.kind != "cli":
            data.pop("definition", None)
            data.pop("arguments", None)
        if not self.parameters:
            data.pop("parameters", None)
        return data

    @model_validator(mode="after")
    def validate_scope(self) -> Operation:
        if self.fields and (
            self.kind not in {"https_get", "http", "cli"}
            or len(self.fields) != len(set(self.fields))
            or any(not valid_name(key) for key in self.fields)
        ):
            raise ValueError("Choose distinct non-secret top-level field names for HTTPS GET.")
        if any(not valid_name(key) for key in self.parameters):
            raise ValueError("Invalid runtime parameter name.")
        if self.kind != "http" and (self.method or self.body is not None):
            raise ValueError("Only HTTP actions accept a method or body.")
        if self.kind == "cli":
            if not self.definition or not _SLUG.fullmatch(self.target) or self.auth != "bearer":
                raise ValueError("Choose a configured CLI and API key.")
            if set(self.parameters).intersection(self.arguments):
                raise ValueError("Runtime parameters cannot override fixed arguments.")
            return self
        if self.arguments or self.definition:
            raise ValueError("Only CLI actions accept named arguments.")
        if self.kind == "http" and self.method is None:
            raise ValueError("Choose an HTTP method.")
        if self.method in {"POST", "PUT", "PATCH"}:
            if self.body is None or set(self.parameters).intersection(self.body):
                raise ValueError("Choose a JSON body and separate runtime parameters.")
            _validate_body(self.body)
            if len(self.body_bytes()) > 16384:
                raise ValueError("JSON body is too large.")
        elif self.body is not None or self.parameters:
            raise ValueError("This operation does not accept a body or runtime parameters.")
        if self.kind in {"github_repo", "github_branches"}:
            if self.auth != "bearer" or not _REPO.fullmatch(self.target) or ".." in self.target:
                raise ValueError("GitHub requires a repository owner/name and bearer token.")
            return self
        url = urlsplit(self.target)
        if (
            not _HOST.fullmatch(url.netloc)
            or len(url.netloc) > 253
            or url.netloc.endswith((".local", ".internal", ".localhost", ".home.arpa", ".onion"))
            or self.target != f"https://{url.netloc}{url.path}"
            or not _PATH.fullmatch(url.path)
            or any(part in {".", ".."} for part in url.path.split("/"))
        ):
            raise ValueError("Choose a public HTTPS host with a simple path on port 443.")
        if self.kind == "git_ls_remote" and (
            not url.path.endswith(".git")
            or not _REPO.fullmatch(url.path[1:-4])
            or ".." in url.path
        ):
            raise ValueError("Choose https://host/owner/repository.git.")
        return self

    @property
    def url(self) -> str:
        if self.kind == "cli":
            from .catalog import definition_for

            return "https://" + definition_for(self).host
        if self.kind == "github_repo":
            return f"https://api.github.com/repos/{self.target}"
        if self.kind == "github_branches":
            return f"https://api.github.com/repos/{self.target}/branches?per_page=30"
        return self.target

    def body_bytes(self) -> bytes:
        return json.dumps(
            self.body, sort_keys=True, ensure_ascii=False, separators=(",", ":"), allow_nan=False
        ).encode("utf-8")

    def validate_definition(self) -> None:
        if self.kind == "cli":
            from .catalog import definition_for

            definition_for(self)

    def parameter_schema(self) -> dict[str, dict[str, Any]]:
        return {key: param.model_dump(mode="json") for key, param in self.parameters.items()}

    def resolve(self, arguments: dict[str, Any]) -> Operation:
        self.validate_definition()
        if set(arguments) != set(self.parameters) or any(
            not self.parameters[key].accepts(value) for key, value in arguments.items()
        ):
            raise CommandError("The supplied arguments do not match this action.")
        data = self.model_dump()
        data.pop("parameters", None)
        if arguments:
            key = "arguments" if self.kind == "cli" else "body"
            data[key] = {**data[key], **arguments}
        operation = Operation.model_validate(data)
        operation.validate_definition()
        return operation

    @property
    def risk(self) -> Risk:
        if self.kind == "cli":
            from .catalog import definition_for

            return definition_for(self).risk
        if self.kind == "http" and self.method != "GET":
            return "payment" if _PAYMENT.search(self.target) else "write"
        return "read"

    @property
    def writes(self) -> bool:
        return self.risk != "read"

    @property
    def payment(self) -> bool:
        return self.risk == "payment"


class CommandRequest(WireModel):
    operation: Operation
    token: str = Field(min_length=1, max_length=16384, repr=False)
    username: str | None = Field(default=None, max_length=512, repr=False)

    @model_validator(mode="after")
    def validate_auth(self) -> CommandRequest:
        if self.operation.auth == "basic":
            if (
                not self.username
                or ":" in self.username
                or not (self.username + self.token).isprintable()
            ):
                raise ValueError("Invalid Basic credential.")
        elif self.username is not None or not re.fullmatch(r"[a-zA-Z0-9._~+/-]+=*", self.token):
            raise ValueError("Invalid bearer credential.")
        if self.token in self.operation.url or (
            self.operation.kind in {"http", "cli"}
            and json.dumps(self.token, ensure_ascii=False)[1:-1]
            in self.operation.model_dump_json()
        ):
            raise ValueError("Credential appears in the destination.")
        return self

    def authorization(self) -> str:
        if self.operation.auth == "basic":
            data = f"{self.username}:{self.token}".encode()
            return "Basic " + base64.b64encode(data).decode("ascii")
        return f"Bearer {self.token}"


class Branch(WireModel):
    name: str = Field(pattern=r"^[a-zA-Z0-9_][a-zA-Z0-9_./-]{0,127}$")
    sha: str = Field(pattern=r"^(?:[0-9a-f]{40}|[0-9a-f]{64})$")


class CommandResult(WireModel):
    status: int = Field(ge=200, le=299)
    fields: dict[str, str | int | float | bool | None] | None = None
    branches: Annotated[list[Branch], Field(max_length=MAX_BRANCHES)] | None = None

    def checked(self, request: CommandRequest) -> CommandResult:
        op = request.operation
        error = CommandError("The operation returned unsupported or sensitive data.")
        if op.kind in {"github_branches", "git_ls_remote"}:
            if self.branches is None or self.fields is not None:
                raise error
            for branch in self.branches:
                if _PRIVATE.search(branch.name) or ".." in branch.name:
                    raise error
        else:
            expected = _REPO_FIELDS if op.kind == "github_repo" else set(op.fields)
            if set(self.fields or {}) != expected or self.branches is not None:
                raise error
            for value in (self.fields or {}).values():
                if isinstance(value, str):
                    if not _LABEL.fullmatch(value) or _PRIVATE.search(value):
                        raise error
                elif isinstance(value, (int, float)) and (
                    abs(value) > 2**53 - 1 or not math.isfinite(value)
                ):
                    raise error
        raw = self.model_dump_json(exclude_none=True).casefold()
        for secret in (request.token, request.authorization().split(" ", 1)[1]):
            variants = [
                secret,
                quote(secret, safe=""),
                quote_plus(secret, safe=""),
                json.dumps(secret)[1:-1],
                secret.encode().hex(),
                base64.b64encode(secret.encode()).decode().rstrip("="),
                base64.urlsafe_b64encode(secret.encode()).decode().rstrip("="),
            ]
            if any(item.casefold() in raw for item in variants):
                raise error
        return self
