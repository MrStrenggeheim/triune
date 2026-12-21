# Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
"""Run temporarily in the installed unit's confinement, with synthetic input only."""

import os
import socket
import sys
from pathlib import Path
from unittest.mock import patch


def verify() -> None:
    sys.path.insert(0, str(Path(__file__).resolve().parent))
    from vault_commands import CommandError, Operation, executor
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

    def synthetic(args, *, config=None, stdin=b""):
        assert token not in repr(args) and token not in repr(executor._ENV)
        if args[0] == "/usr/bin/git":
            assert token in config and "followRedirects = false" in config
            return b"a" * 40 + b"\trefs/heads/main\n"
        assert args[0] == "/usr/bin/curl" and stdin == f"Authorization: Bearer {token}\n".encode()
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
