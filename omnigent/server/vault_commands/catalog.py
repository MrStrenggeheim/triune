# Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
"""Only the operator can declare a binary, credential channel, flags and destination."""

from __future__ import annotations

import hashlib
import json
import logging
import re
import stat
from pathlib import Path
from typing import Any

from pydantic import Field, TypeAdapter, ValidationError, model_validator

from .models import (
    _HOST,
    _PATH,
    Argument,
    CommandError,
    Operation,
    Parameter,
    Risk,
    WireModel,
    valid_name,
)

_CATALOG = Path("/etc/triune-vault-commands.json")
_BIN = Path("/opt/triune-vault-commands/bin")
_CURL = "/usr/bin/curl"
_ADD_LABEL = [
    "--request",
    "POST",
    "--header",
    "Content-Type: application/json",
    "--data-raw",
    '{"labels":["{label}"]}',
    "--url",
    "https://api.github.com/repos/{repository}/issues/{number}/labels",
]
_VAR = re.compile(r"[A-Z][A-Z0-9_]{1,39}_(?:TOKEN|API_KEY|SECRET|PASSWORD)")
_PLACEHOLDER = re.compile(r"\{([A-Za-z_][A-Za-z0-9_]*)\}")
_ARG = re.compile(r"(?:--?)?[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,80}")
_LABEL = re.compile(r"[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,63}")
_logger = logging.getLogger(__name__)


class Definition(WireModel):
    id: str
    title: str = Field(min_length=1, max_length=96)
    program: str
    sha256: str = Field(pattern=r"^[a-f0-9]{64}$")
    host: str
    argv: list[str] = Field(min_length=1, max_length=32)
    credential: str
    risk: Risk
    parameters: dict[str, Parameter] = Field(default_factory=dict, max_length=8)
    fields: list[str] = Field(default_factory=list, max_length=8)

    @model_validator(mode="after")
    def check_definition(self) -> Definition:
        if (
            not _LABEL.fullmatch(self.id)
            or not self.title.isprintable()
            or not _HOST.fullmatch(self.host)
            or len(self.host) > 253
            or self.host.endswith((".local", ".internal", ".localhost", ".home.arpa", ".onion"))
            or any(not valid_name(key) for key in [*self.fields, *self.parameters])
            or len(set(self.fields)) != len(self.fields)
        ):
            raise ValueError("Invalid CLI identity, input or output.")
        if self.program == _CURL:
            if self.argv == _ADD_LABEL:
                if (
                    self.host != "api.github.com"
                    or self.risk != "write"
                    or self.fields
                    or self.credential != "bearer_stdin"
                    or {key: p.type for key, p in self.parameters.items()}
                    != {"repository": "repository", "number": "integer", "label": "slug"}
                ):
                    raise ValueError("Invalid issue label definition.")
                return self
            if (
                self.credential != "bearer_stdin"
                or self.risk != "read"
                or self.argv[:-1] != ["--request", "GET", "--url"]
                or not self.argv[-1].startswith(f"https://{self.host}/")
            ):
                raise ValueError("Only fixed HTTPS reads are supported by this adapter.")
            path = self.argv[-1].removeprefix(f"https://{self.host}")
            segments = path.split("/")
            used = set()
            for segment in segments[1:]:
                match = _PLACEHOLDER.fullmatch(segment)
                if match:
                    name = match[1]
                    if name not in self.parameters or self.parameters[name].type not in {
                        "slug",
                        "repository",
                        "integer",
                        "choice",
                    }:
                        raise ValueError("Unsupported URL parameter.")
                    used.add(name)
                elif not segment or not _PATH.fullmatch("/" + segment) or segment in {".", ".."}:
                    raise ValueError("Invalid fixed URL segment.")
        else:
            executable = Path(self.program)
            if (
                executable.parent != _BIN
                or not _LABEL.fullmatch(executable.name)
                or self.program != str(executable)
                or (self.credential != "stdin" and not _VAR.fullmatch(self.credential))
                or self.credential.startswith(
                    ("LD_", "DYLD_", "GIT_", "BASH_", "PYTHON", "NODE_", "SSL_", "OPENSSL_")
                )
                or self.argv.count(self.host) != 1
            ):
                raise ValueError(
                    "CLI needs an installed binary, explicit host and safe credential channel."
                )
            used = set()
            for part in self.argv:
                match = _PLACEHOLDER.fullmatch(part)
                if match:
                    used.add(match[1])
                elif (
                    not _ARG.fullmatch(part)
                    or ".." in part
                    or part.lower()
                    in {
                        "--config",
                        "--profile",
                        "--exec",
                        "--eval",
                        "--command",
                        "--script",
                        "--plugin",
                        "--shell",
                        "--proxy",
                        "-c",
                        "-e",
                        "--help",
                        "--debug",
                        "--trace",
                        "--verbose",
                        "exec",
                        "eval",
                        "shell",
                        "script",
                    }
                ):
                    raise ValueError("Unsupported CLI argument.")
        if used != set(self.parameters):
            raise ValueError("All CLI arguments must be declared.")
        return self

    @property
    def version(self) -> str:
        canonical = json.dumps(self.model_dump(), sort_keys=True, separators=(",", ":"))
        return hashlib.sha256(canonical.encode()).hexdigest()

    def public(self) -> dict[str, Any]:
        data = self.model_dump(exclude={"parameters"})
        data["version"] = self.version
        data["parameters"] = [
            {"name": key, **param.model_dump()} for key, param in self.parameters.items()
        ]
        data["write"] = self.risk != "read"
        return data

    def expand(self, arguments: dict[str, Argument]) -> list[str]:
        if set(arguments) != set(self.parameters) or any(
            not self.parameters[k].accepts(v) for k, v in arguments.items()
        ):
            raise CommandError("CLI arguments do not match the definition.")

        def substitute(match: re.Match[str]) -> str:
            value = arguments[match[1]]
            return str(value).lower() if isinstance(value, bool) else str(value)

        return [_PLACEHOLDER.sub(substitute, part) for part in self.argv]


def _trusted(path: Path, *, executable: bool = False) -> None:
    for parent in path.parents:
        info = parent.lstat()
        if not stat.S_ISDIR(info.st_mode) or info.st_uid != 0 or info.st_mode & 0o022:
            raise CommandError("Untrusted CLI location.")
    info = path.lstat()
    if (
        not stat.S_ISREG(info.st_mode)
        or info.st_uid != 0
        or info.st_mode & 0o6022
        or (executable and not info.st_mode & 0o111)
    ):
        raise CommandError("Invalid CLI installation.")


def verify_binary(definition: Definition) -> None:
    path = Path(definition.program)
    _trusted(path, executable=True)
    with path.open("rb") as file:
        if file.read(4) != b"\x7fELF":
            raise CommandError("Only approved native programs can be executed.")
        file.seek(0)
        if hashlib.file_digest(file, "sha256").hexdigest() != definition.sha256:
            raise CommandError("Installed CLI changed.")


def _entries() -> list[Definition]:
    try:
        _trusted(_CATALOG)
        with _CATALOG.open("rb") as file:
            raw = file.read(131073)
        if len(raw) > 131072:
            raise CommandError("CLI catalog is too large.")
        entries = TypeAdapter(list[Definition]).validate_json(raw)
        if len({s.id for s in entries}) != len(entries):
            raise CommandError("CLI IDs must be unique.")
        return entries
    except FileNotFoundError:
        return []
    except (CommandError, OSError, ValidationError):
        _logger.warning("Ignoring invalid or untrusted Vault CLI catalog.")
        return []


def cli_catalog() -> list[dict[str, Any]]:
    return [entry.public() for entry in _entries()]


def definition_for(operation: Operation) -> Definition:
    for item in _entries():
        if item.id != operation.target or item.version != operation.definition:
            continue
        if (
            item.fields != operation.fields
            or set(operation.parameters) | set(operation.arguments) != set(item.parameters)
            or any(item.parameters[k] != p for k, p in operation.parameters.items())
            or any(not item.parameters[k].accepts(v) for k, v in operation.arguments.items())
        ):
            break
        return item
    raise CommandError("The approved CLI definition changed or is unavailable.")
