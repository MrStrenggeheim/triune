# Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
"""Offline checks for the publisher inbox, including a real HTTPS loopback delivery."""

import asyncio
import re
from pathlib import Path
from tempfile import TemporaryDirectory

import certifi
import httpx
import pytest
import reports
import uvicorn
from fastapi import FastAPI

from tests._helpers.polling import poll_until_async
from triune.inner.egress.ca import ensure_ca
from triune.inner.egress.certs import HostCertCache
from triune.server.auth import UnifiedAuthProvider
from triune.server.routes.mobile_companion import MobilePolicy, create_mobile_router

SAMPLE = {"category": "unsafe", "comment": "Synthetic example only"}
JSON = {"Content-Type": "application/json"}


@pytest.fixture
def inbox():
    with TemporaryDirectory() as root:
        path = Path(root) / "inbox"
        reports.main([str(path), "init"])
        yield path


@pytest.fixture
async def client(inbox):
    transport = httpx.ASGITransport(app=reports.create_app(inbox))
    async with httpx.AsyncClient(transport=transport, base_url="https://publisher.test") as http:
        yield http


async def test_loopback_delivery(inbox, monkeypatch, capsys):
    # The production sender ignores environment trust overrides. Trust only this test CA.
    ca, key = ensure_ca(inbox.parent / "tls")
    monkeypatch.setattr(certifi, "where", lambda: str(ca))
    config = reports.server_config(inbox, 0)
    assert config.host == "127.0.0.1" and not config.access_log and not config.proxy_headers
    config.load()
    config.ssl = HostCertCache(ca, key).get_ssl_context("localhost")
    server = uvicorn.Server(config)
    serving = asyncio.create_task(server.serve())
    try:
        await poll_until_async(lambda: server.started)
        port = server.servers[0].sockets[0].getsockname()[1]
        policy = MobilePolicy.model_validate(
            {
                "disclosure": {
                    "operator": "Test",
                    "recipients": ["Example"],
                    "privacy_url": "https://studio.example.com/privacy/",
                },
                "reports_url": f"https://localhost:{port}/intake",
            }
        )
        auth = UnifiedAuthProvider(
            "header", local_single_user=False, header_name="X-Test-User", header_strip_prefix=""
        )
        app = FastAPI()
        app.include_router(create_mobile_router(auth, policy))
        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app), base_url="https://self-hosted.test"
        ) as sender:
            headers = {"X-Test-User": "tester@example.test", "Cookie": "example=synthetic"}
            response = await sender.post("/api/mobile/reports", headers=headers, json=SAMPLE)
            assert response.status_code == 201
            assert list(response.json()) == ["receipt"]
            receipt = response.json()["receipt"]
            assert re.fullmatch("[0-9a-f]{32}", receipt)
            monkeypatch.setattr(reports, "MAX_REPORTS", 1)
            full = await sender.post("/api/mobile/reports", headers=headers, json=SAMPLE)
            assert full.status_code == 502 and "receipt" not in full.json()
    finally:
        server.should_exit = True
        await serving

    logs = capsys.readouterr()
    assert SAMPLE["comment"] not in logs.out + logs.err
    # Reopen after shutdown, as the operator would.
    reports.main([str(inbox), "review", receipt])
    output = capsys.readouterr()
    assert output.out.strip() == "unsafe 'Synthetic example only'"
    assert SAMPLE["comment"] not in output.err
    with reports.database(inbox) as db:
        assert db.execute("SELECT receipt, category, comment FROM reports").fetchall() == [
            (receipt, "unsafe", "Synthetic example only")
        ]


async def test_rejects_excess_data_without_echo_or_logs(client, inbox, caplog, capsys):
    for payload in [
        {**SAMPLE, "metadata": {"session": 1}},
        {**SAMPLE, "category": "bogus"},
        {**SAMPLE, "comment": ["text"]},
        {**SAMPLE, "comment": "x" * 1001},
    ]:
        response = await client.post("/intake", json=payload)
        assert response.status_code == 422 and SAMPLE["comment"] not in response.text
    for headers in [{"Origin": "https://example.test"}, {"Cookie": "test=1"}]:
        assert (await client.post("/intake", headers=headers, json=SAMPLE)).status_code == 400
    assert (await client.post("/intake?extra=1", json=SAMPLE)).status_code == 400
    assert (await client.post("/intake", content="{}")).status_code == 415
    compressed = await client.post("/intake", headers={"Content-Encoding": "gzip"}, json=SAMPLE)
    assert compressed.status_code == 415
    malformed = await client.post("/intake", headers=JSON, content=SAMPLE["comment"])
    assert malformed.status_code == 422 and SAMPLE["comment"] not in malformed.text
    with reports.database(inbox) as db:
        assert db.execute("SELECT COUNT(*) FROM reports").fetchone() == (0,)
    assert (await client.post("/intake", json=SAMPLE)).status_code == 201
    captured = capsys.readouterr()
    assert SAMPLE["comment"] not in caplog.text + captured.out + captured.err


async def test_no_read_or_admin_api(client):
    response = await client.post("/intake", json=SAMPLE)
    assert response.status_code == 201 and response.headers["cache-control"] == "no-store"
    receipt = response.json()["receipt"]
    for path in ["/intake", f"/intake/{receipt}", "/list", "/docs", "/openapi.json"]:
        result = await client.get(path)
        assert result.status_code in {404, 405} and SAMPLE["comment"] not in result.text
    assert (await client.delete(f"/intake/{receipt}")).status_code == 404


async def test_chunked_upload_size_and_timeout(client, monkeypatch):
    async def oversized():
        yield b" " * 8192
        yield b"{}"

    async def slow():
        yield b"{"
        await asyncio.sleep(1)
        yield b"}"

    assert (await client.post("/intake", headers=JSON, content=oversized())).status_code == 413
    monkeypatch.setattr(reports, "UPLOAD_SECONDS", 0.01)
    assert (await client.post("/intake", headers=JSON, content=slow())).status_code == 408


async def test_global_throttle_counts_invalid_attempts(inbox, monkeypatch):
    monkeypatch.setattr(reports, "MAX_REQUESTS_PER_MINUTE", 1)
    transport = httpx.ASGITransport(app=reports.create_app(inbox))
    async with httpx.AsyncClient(transport=transport, base_url="https://publisher.test") as http:
        assert (await http.post("/intake", json={})).status_code == 422
        result = await http.post("/intake", headers={"X-Forwarded-For": "192.0.2.1"}, json=SAMPLE)
        assert result.status_code == 429 and result.headers["retry-after"] == "60"


async def test_quota_serializes_writers(client, inbox, monkeypatch):
    monkeypatch.setattr(reports, "MAX_REPORTS", 1)
    attempts = await asyncio.gather(*(client.post("/intake", json=SAMPLE) for _ in range(3)))
    assert sorted(result.status_code for result in attempts) == [201, 503, 503]
    with reports.database(inbox) as db:
        assert db.execute("SELECT COUNT(*) FROM reports").fetchone() == (1,)


async def test_commit_failure_never_acknowledged(client, inbox):
    # A rollback-journal reader permits the INSERT but blocks the final exclusive lock.
    with reports.database(inbox) as reader:
        reader.execute("BEGIN")
        reader.execute("SELECT * FROM reports").fetchall()
        response = await client.post("/intake", json=SAMPLE)
        assert response.status_code == 503 and "receipt" not in response.json()
    with reports.database(inbox) as db:
        assert db.execute("SELECT COUNT(*) FROM reports").fetchone() == (0,)


async def test_permission_change_fails_closed(client, inbox):
    path = reports.check_private(inbox)
    inbox.chmod(0o755)
    with pytest.raises(PermissionError):
        reports.create_app(inbox)
    inbox.chmod(0o700)
    path.chmod(0o644)
    assert (await client.post("/intake", json=SAMPLE)).status_code == 503
    path.chmod(0o600)
    path.rename(inbox / "target")
    path.symlink_to("target")
    with pytest.raises(PermissionError):
        reports.create_app(inbox)


async def test_private_triage_and_expiry(client, inbox, capsys):
    def admin(*args):
        reports.main([str(inbox), *args])
        return capsys.readouterr().out

    sample = {"category": "other", "comment": "Example 文字\n\x1b[2J\u202e https://example.test"}
    receipt = (await client.post("/intake", json=sample)).json()["receipt"]
    listing = admin("list")
    assert receipt in listing and "open" in listing and "Example" not in listing
    expected = r"other 'Example 文字\n\x1b[2J\u202e https\x3a//example.test'"
    assert admin("review", receipt) == expected + "\n"
    assert admin("resolve", receipt) == "Resolved\n"
    assert "[resolved]" in admin("review", receipt)
    assert "open" not in admin("list")
    fresh = (await client.post("/intake", json={"category": "spam"})).json()["receipt"]
    with reports.database(inbox) as db:
        assert db.execute("SELECT comment FROM reports WHERE resolved IS NOT NULL").fetchone() == (
            None,
        )
        db.execute("UPDATE reports SET received = 0 WHERE receipt = ?", (receipt,))
    assert admin("expire") == "Eligible 1\n"
    assert receipt in admin("list")
    assert admin("expire", "--apply") == "Deleted 1\n"
    assert receipt not in admin("list") and fresh in admin("list")
    assert admin("delete", fresh) == "Deleted\n"
    assert fresh not in admin("list")
    with pytest.raises(SystemExit):
        admin("review", fresh)
