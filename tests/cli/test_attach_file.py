# Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
"""CLI attachment routing and error handling."""

from pathlib import Path
from unittest.mock import Mock

import httpx
import pytest
from click.testing import CliRunner

from triune.cli import cli


def test_attach_file_invalid_target_does_not_read_file(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    path = tmp_path / "example.txt"
    path.write_bytes(b"hello")
    read = Mock()
    monkeypatch.setattr("triune.native.attachment_upload.read_attachment", read)
    result = CliRunner().invoke(
        cli,
        ["attach-file", str(path), "--session", "conv_test", "--server", "proxy.example?o=123"],
    )
    assert result.exit_code == 1
    assert "Invalid server URL" in result.output
    read.assert_not_called()


def test_attach_file_offline(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    path = tmp_path / "example.txt"
    path.write_bytes(b"hello")
    base_url = "http://127.0.0.1:6767"
    client = Mock(side_effect=httpx.ConnectError("offline"))
    monkeypatch.delenv("TRIUNE_SERVER_URL", raising=False)
    monkeypatch.setattr("triune.cli._load_effective_config", dict)
    monkeypatch.setattr("triune.cli.ensure_local_triune_server", Mock(side_effect=AssertionError))
    monkeypatch.setattr(
        "triune.native.attachment_upload.native_attachment_response_id", lambda _: None
    )
    monkeypatch.setattr("triune.chat._remote_headers", lambda **kwargs: {})
    monkeypatch.setattr(httpx, "Client", client)

    result = CliRunner().invoke(cli, ["attach-file", str(path), "--session", "conv_test"])

    assert result.exit_code == 1
    assert "Could not attach file: offline" in result.output
    client.assert_called_once_with(base_url=base_url, headers={}, timeout=120, trust_env=False)
