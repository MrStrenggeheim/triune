# Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
"""Run temporarily in the installed unit's confinement, with synthetic input only."""

import os
import socket
import sys
from pathlib import Path
from unittest.mock import patch


def verify() -> None:
    sys.path.insert(0, str(Path(__file__).resolve().parent))
    from vault_commands import CommandError, Operation, catalog, executor
    from vault_commands.models import CommandRequest

    assert not os.access("/home/agent", os.R_OK)
    with socket.socket() as sock:
        sock.settimeout(1)
        assert sock.connect_ex(("127.0.0.1", 6767)) != 0
    print("Home and local API unavailable", flush=True)
    token = "synthetic-fake-key"
    assert b"curl" in executor._run(["/usr/bin/curl", "-q", "--version"])
    assert b"http.curloptResolve" in executor._run(["/usr/bin/git", "help", "--config"])
    config = f"[http]\nextraHeader = Authorization: Bearer {token}\n"
    assert (
        executor._run(
            ["/usr/bin/git", "config", "--get", "http.extraHeader"], config=config
        ).strip()
        == f"Authorization: Bearer {token}".encode()
    )
    print("Fixed tools present and sealed Git config readable", flush=True)

    examples = catalog._entries()
    assert {item.id for item in examples} == {
        "github-issue",
        "github-pull",
        "github-add-issue-label",
    }
    for item in examples:
        catalog.verify_binary(item)
    print("Loaded three trusted definitions and verified installed binary pins", flush=True)
    seen = []

    def synthetic(args, *, config=None, stdin=b"", body=None):
        assert body is None
        assert token not in repr(args) and token not in repr(executor._ENV)
        if args[0] == "/usr/bin/git":
            assert token in config and "followRedirects = false" in config
            return b"a" * 40 + b"\trefs/heads/main\n"
        assert args[0] == "/usr/bin/curl" and stdin == f"Authorization: Bearer {token}\n".encode()
        if args[-1].startswith("https://api.github.com/"):
            method = args[args.index("--request") + 1]
            assert args[args.index("--max-redirs") + 1] == "0"
            seen.append((method, args[-1]))
            if method == "POST":
                assert args[args.index("--data-raw") + 1] == '{"labels":["approved"]}'
                return b"[]\n200"
            return (
                b'{"number":42,"state":"open","comments":1,"locked":false,'
                b'"draft":false,"merged":false,"extra":"discarded"}\n200'
            )
        return b'{"value":7,"extra":"discarded"}\n200'

    with (
        patch.object(executor, "_resolve", return_value="test.invalid:443:192.0.2.1"),
        patch.object(executor, "_run", synthetic),
    ):
        for operation in [
            Operation(kind="https_get", target="https://test.invalid/api", fields=["value"]),
            Operation(kind="git_ls_remote", target="https://test.invalid/team/repo.git"),
        ]:
            request = CommandRequest(operation=operation, token=token)
            output = executor.perform(request).model_dump_json()
            assert token not in output and "discarded" not in output
        for item in examples:
            values = {"repository": "fixture/project", "number": 42}
            if item.risk == "write":
                values["label"] = "approved"
            template = Operation(
                kind="cli",
                target=item.id,
                definition=item.version,
                arguments={"repository": values.pop("repository")},
                parameters={key: item.parameters[key] for key in values},
                fields=item.fields,
            )
            operation = template.resolve(values)
            result = executor.perform(CommandRequest(operation=operation, token=token))
            assert result.status == 200 and set(result.fields or {}) == set(item.fields)
            assert token not in result.model_dump_json()
        assert len(seen) == 3 and set(seen) == {
            ("GET", "https://api.github.com/repos/fixture/project/issues/42"),
            ("GET", "https://api.github.com/repos/fixture/project/pulls/42"),
            ("POST", "https://api.github.com/repos/fixture/project/issues/42/labels"),
        }
        print("Verified two reads and one label change with synthetic transport only", flush=True)
        try:
            executor.CommandResult(
                status=200, branches=[executor.Branch(name=token, sha="a" * 40)]
            ).checked(request)
        except CommandError:
            print(
                "No credentials in argv, environment or returned data. Reflection rejected.",
                flush=True,
            )
            return
        raise AssertionError


if __name__ == "__main__":
    verify()
