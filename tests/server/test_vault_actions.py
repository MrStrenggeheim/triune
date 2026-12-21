"""Verify exact authenticated HTTP writes and operator-defined native programs."""

import hashlib
import json
import subprocess
from pathlib import Path

import pytest
from pydantic import ValidationError

from omnigent.server.vault_commands import CommandError, Operation, catalog, cli_catalog, executor
from omnigent.server.vault_commands.models import CommandRequest, CommandResult
from tests.server.test_vault_commands import _TOKEN, _URL
from tests.server.test_vault_commands import isolated_commands as isolated_commands


@pytest.mark.parametrize("method", ["GET", "POST", "PUT", "PATCH", "DELETE"])
def test_http_action_uses_exact_method_body_and_fields(isolated_commands, method):
    with_body = method in {"POST", "PUT", "PATCH"}
    template = Operation(
        kind="http",
        method=method,
        target=_URL,
        fields=["count"],
        body={"fixed": {"keep": True}} if with_body else None,
        parameters={"item": {"type": "integer"}} if with_body else {},
    )
    assert template.writes == (method != "GET")
    if with_body:
        for invalid in [{"fixed": 1}, {"item": True}, {"item": -1}, {"item": "2"}, {}]:
            with pytest.raises(CommandError):
                template.resolve(invalid)
    action = template.resolve({"item": 42} if with_body else {})
    result = executor.perform(CommandRequest(operation=action, token=_TOKEN))
    assert result == CommandResult(status=200, fields={"count": 5})
    assert isolated_commands["received"] == [("/summary", "Bearer " + _TOKEN)]
    assert isolated_commands["method"] == method
    if with_body:
        assert isolated_commands["body"] == {"fixed": {"keep": True}, "item": 42}
        assert template.body == {"fixed": {"keep": True}}


def test_mutation_never_retries_or_redirects(isolated_commands):
    operation = Operation(kind="http", target=_URL, method="POST", body={"mode": "create"})
    isolated_commands["status"] = 302
    with pytest.raises(CommandError):
        executor.perform(CommandRequest(operation=operation, token=_TOKEN))
    assert isolated_commands["received"] == [("/summary", "Bearer " + _TOKEN)]


@pytest.mark.parametrize(
    "body",
    [
        {"token": "data"},
        {"nested": [{"authorization": "data"}]},
        {"text": "a" * 16384},
        {"constructor": {}},
        {"number": float("inf")},
    ],
)
def test_invalid_http_body(body):
    with pytest.raises(ValidationError):
        Operation(kind="http", target=_URL, method="POST", body=body)


@pytest.fixture
def example_actions(monkeypatch):
    sample = (
        Path(__file__).resolve().parents[2] / "deploy/local/vault-commands/catalog.example.json"
    )
    definitions = json.loads(sample.read_text())
    with Path("/usr/bin/curl").open("rb") as file:
        digest = hashlib.file_digest(file, "sha256").hexdigest()
    # The shipped hash pins the deployment. Exercise other distro builds with a fixture-only pin.
    for data in definitions:
        if data["sha256"] != digest:
            data["sha256"] = digest
    entries = [catalog.Definition.model_validate(data) for data in definitions]
    monkeypatch.setattr(catalog, "_entries", lambda: entries)
    return definitions


def test_example_cli_actions_are_typed_and_pinned(example_actions, isolated_commands):
    definitions = example_actions
    public = cli_catalog()
    assert [item["risk"] for item in public] == ["read", "read", "write"]
    for row in public:
        arguments = {"repository": "team/project", "number": 42}
        if row["write"]:
            arguments["label"] = "approved"
        operation = Operation(
            kind="cli",
            target=row["id"],
            definition=row["version"],
            fields=row["fields"],
            arguments=arguments,
        )
        operation.validate_definition()
        assert operation.writes == row["write"]
        isolated_commands["reply"] = {
            "number": 42,
            "state": "open",
            "comments": 3,
            "locked": False,
            "draft": True,
            "merged": False,
        }
        result = executor.perform(CommandRequest(operation=operation, token=_TOKEN))
        assert set(result.fields or {}) == set(row["fields"])
    assert len(isolated_commands["received"]) == 3
    assert [p for p, _ in isolated_commands["received"]] == [
        "/repos/team/project/issues/42",
        "/repos/team/project/pulls/42",
        "/repos/team/project/issues/42/labels",
    ]
    assert isolated_commands["method"] == "POST" and isolated_commands["body"] == {
        "labels": ["approved"]
    }
    with pytest.raises(CommandError):
        operation.model_copy(update={"definition": "0" * 64}).validate_definition()
    with pytest.raises(CommandError):
        operation.model_copy(update={"fields": ["name"]}).validate_definition()
    with pytest.raises(CommandError):
        operation.model_copy(
            update={"arguments": {**arguments, "label": "--other"}}
        ).validate_definition()
    with pytest.raises(ValidationError):
        catalog.Definition.model_validate({**definitions[-1], "risk": "read"})
    with pytest.raises(CommandError, match="changed"):
        catalog.verify_binary(
            catalog.Definition.model_validate({**definitions[-1], "sha256": "0" * 64})
        )


@pytest.mark.parametrize("credential", ["stdin", "EXAMPLE_API_KEY"])
def test_custom_native_cli_allows_only_sealed_declared_arguments(
    tmp_path, monkeypatch, credential
):
    program = tmp_path / "example"
    source = Path(__file__).with_name("fixtures") / "credentialed_cli.c"
    subprocess.run(["/usr/bin/cc", str(source), "-o", str(program)], check=True)
    with pytest.raises(CommandError):
        catalog._trusted(program, executable=True)
    monkeypatch.setattr(catalog, "_BIN", tmp_path)
    # Only the temporary fixture's ownership differs from a root installation.
    monkeypatch.setattr(catalog, "_trusted", lambda path, *, executable: path == program)
    monkeypatch.setenv("GITHUB_TOKEN", "must-not-inherit")
    monkeypatch.setattr(executor, "_resolve", lambda host: f"{host}:443:127.0.0.1")
    item = catalog.Definition(
        id="lookup",
        title="Read record",
        host="docs.example.test",
        program=str(program),
        sha256=hashlib.sha256(program.read_bytes()).hexdigest(),
        argv=["lookup", "docs.example.test", "{number}"],
        parameters={"number": {"type": "integer"}},
        credential=credential,
        fields=["value"],
        risk="read",
    )
    monkeypatch.setattr(catalog, "_entries", lambda: [item])
    op = Operation(
        kind="cli",
        target=item.id,
        definition=item.version,
        parameters=item.parameters,
        fields=item.fields,
    )
    with pytest.raises(CommandError):
        op.resolve({"number": "--help"})
    resolved = op.resolve({"number": 42})
    request = CommandRequest(operation=resolved, token=_TOKEN)
    assert executor.perform(request) == CommandResult(status=200, fields={"value": 42})
    for changes in (
        {"credential": "LD_PRELOAD"},
        {"program": "/bin/sh"},
        {"argv": ["--config", "docs.example.test", "{number}"]},
    ):
        with pytest.raises(ValidationError):
            catalog.Definition.model_validate({**item.model_dump(), **changes})
    program.chmod(0o600)
    with program.open("ab") as file:
        file.write(b"changed")
    with pytest.raises(CommandError, match="changed"):
        executor.perform(request)
