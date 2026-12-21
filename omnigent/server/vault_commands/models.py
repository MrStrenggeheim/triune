# Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
"""Wire types shared by the API and the independently installed executor."""

from __future__ import annotations

import base64
import math
import re
from typing import Annotated, Literal
from urllib.parse import quote, urlsplit

from pydantic import BaseModel, ConfigDict, Field, model_validator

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


class Operation(WireModel):
    kind: Literal["https_get", "github_repo", "github_branches", "git_ls_remote"]
    target: str = Field(min_length=1, max_length=2048)
    auth: Literal["bearer", "basic"] = "bearer"
    fields: list[str] = Field(default_factory=list, max_length=8)

    @model_validator(mode="after")
    def validate_scope(self) -> Operation:
        if self.fields and (
            self.kind != "https_get"
            or len(self.fields) != len(set(self.fields))
            or any(not _NAME.fullmatch(key) or _SECRET_FIELD.search(key) for key in self.fields)
        ):
            raise ValueError("Choose distinct non-secret top-level field names for HTTPS GET.")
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
        if self.kind == "github_repo":
            return f"https://api.github.com/repos/{self.target}"
        if self.kind == "github_branches":
            return f"https://api.github.com/repos/{self.target}/branches?per_page=30"
        return self.target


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
        if self.token in self.operation.url:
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
                secret.encode().hex(),
                base64.b64encode(secret.encode()).decode().rstrip("="),
                base64.urlsafe_b64encode(secret.encode()).decode().rstrip("="),
            ]
            if any(item.casefold() in raw for item in variants):
                raise error
        return self
