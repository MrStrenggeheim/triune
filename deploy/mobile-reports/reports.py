# Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
"""Private publisher inbox for user-initiated Triune content reports."""

import argparse
import asyncio
import os
import secrets
import sqlite3
import stat
import time
from collections.abc import Iterator
from contextlib import closing, contextmanager
from pathlib import Path

import uvicorn
from fastapi import FastAPI, HTTPException, Request, Response
from pydantic import ValidationError
from starlette.concurrency import run_in_threadpool
from starlette.requests import ClientDisconnect

from triune.server.routes._content_type import require_json_content_type
from triune.server.routes._oauth import SlidingWindowRateLimiter
from triune.server.routes.mobile_companion import ContentReport, ReportReceipt

MAX_REPORTS = 1000
MAX_REQUESTS_PER_MINUTE = 60
MAX_BYTES = 8192
UPLOAD_SECONDS = 5
RETENTION_SECONDS = 30 * 86400


def check_private(directory: Path) -> Path:
    path = directory / "reports.sqlite3"
    folder = directory.lstat()
    file = path.lstat()
    if (
        not directory.is_absolute()
        or folder.st_uid != os.getuid()
        or folder.st_mode != stat.S_IFDIR | 0o700
        or file.st_uid != os.getuid()
        or file.st_mode != stat.S_IFREG | 0o600
        or file.st_nlink != 1
    ):
        raise PermissionError("Use a private, owned 0700 directory and 0600 database")
    return path


@contextmanager
def database(directory: Path) -> Iterator[sqlite3.Connection]:
    uri = check_private(directory).as_uri() + "?mode=rw"
    with closing(sqlite3.connect(uri, uri=True, timeout=2)) as db, db:
        db.execute("PRAGMA synchronous=EXTRA")
        db.execute("PRAGMA secure_delete=ON")
        yield db


def initialize(directory: Path) -> None:
    if not directory.is_absolute():
        raise ValueError("Use an absolute path")
    directory.mkdir(mode=0o700)
    (directory / "reports.sqlite3").touch(mode=0o600, exist_ok=False)
    with database(directory) as db:
        db.execute(
            """CREATE TABLE reports (
                receipt TEXT PRIMARY KEY NOT NULL,
                received INTEGER NOT NULL,
                category TEXT NOT NULL,
                comment TEXT,
                resolved INTEGER
            )"""
        )


def store(directory: Path, report: ContentReport) -> ReportReceipt:
    receipt = ReportReceipt(receipt=secrets.token_hex(16))
    with database(directory) as db:
        # Serialize the quota check with the insert, including concurrent uploads.
        db.execute("BEGIN IMMEDIATE")
        if db.execute("SELECT COUNT(*) FROM reports").fetchone()[0] >= MAX_REPORTS:
            raise HTTPException(503, "Intake full")
        db.execute(
            "INSERT INTO reports (receipt, received, category, comment) VALUES (?, ?, ?, ?)",
            (receipt.receipt, int(time.time()), report.category, report.comment),
        )
    return receipt


def create_app(directory: Path) -> FastAPI:
    with database(directory) as db:
        db.execute("SELECT receipt FROM reports LIMIT 0")
    app = FastAPI(openapi_url=None, docs_url=None, redoc_url=None, redirect_slashes=False)
    limiter = SlidingWindowRateLimiter(MAX_REQUESTS_PER_MINUTE, 60, max_keys=1)

    @app.post("/intake", status_code=201)
    async def intake(request: Request, response: Response) -> ReportReceipt:
        if not limiter.allow("all", time.monotonic()):
            raise HTTPException(429, "Too many requests", headers={"Retry-After": "60"})
        require_json_content_type(request)
        if request.scope["query_string"] or any(
            key in request.headers for key in ("cookie", "authorization", "origin")
        ):
            raise HTTPException(400, "Unexpected metadata")
        if request.headers.get("content-encoding", "identity") != "identity":
            raise HTTPException(415, "Unsupported encoding")

        raw = bytearray()
        try:
            async with asyncio.timeout(UPLOAD_SECONDS):
                async for part in request.stream():
                    if len(raw) + len(part) > MAX_BYTES:
                        raise HTTPException(413, "Report too long")
                    raw.extend(part)
        except (ClientDisconnect, TimeoutError):
            raise HTTPException(408, "Incomplete upload") from None
        try:
            report = ContentReport.model_validate_json(raw)
        except ValidationError:
            raise HTTPException(422, "Invalid report") from None
        response.headers["Cache-Control"] = "no-store"
        try:
            return await run_in_threadpool(store, directory, report)
        except (OSError, sqlite3.Error):
            raise HTTPException(503, "Intake unavailable") from None

    return app


def server_config(directory: Path, port: int) -> uvicorn.Config:
    return uvicorn.Config(
        create_app(directory),
        host="127.0.0.1",
        port=port,
        proxy_headers=False,
        access_log=False,
        log_level="error",
        limit_concurrency=16,
        ws="none",
    )


def main(argv: list[str] | None = None) -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("directory", type=Path, help="Absolute path to the private inbox")
    commands = parser.add_subparsers(dest="action", required=True)
    commands.add_parser("init")
    commands.add_parser("serve").add_argument("--port", type=int, default=8765)
    commands.add_parser("list")
    for action in ("review", "resolve", "delete"):
        commands.add_parser(action).add_argument("receipt")
    commands.add_parser("expire").add_argument("--apply", action="store_true")
    args = parser.parse_args(argv)
    directory = args.directory
    if args.action == "init":
        initialize(directory)
        return
    if args.action == "serve":
        uvicorn.Server(server_config(directory, args.port)).run()
        return

    with database(directory) as db:
        if args.action == "list":
            print("receipt  received (UTC)  category  resolved (UTC)")
            for row in db.execute(
                """SELECT receipt, datetime(received, 'unixepoch'), category,
                          coalesce(datetime(resolved, 'unixepoch'), 'open')
                   FROM reports ORDER BY resolved IS NOT NULL, received"""
            ):
                print(*row, sep="  ")
            return
        if args.action == "expire":
            cutoff = int(time.time()) - RETENTION_SECONDS
            if args.apply:
                count = db.execute("DELETE FROM reports WHERE received <= ?", (cutoff,)).rowcount
            else:
                count = db.execute(
                    "SELECT COUNT(*) FROM reports WHERE received <= ?", (cutoff,)
                ).fetchone()[0]
        elif args.action == "review":
            row = db.execute(
                "SELECT category, comment FROM reports WHERE receipt = ?", (args.receipt,)
            ).fetchone()
            if row is None:
                parser.error("Unknown receipt")
            # Escape terminal controls, bidirectional overrides and clickable URL schemes.
            comment = repr(row[1]).replace(":", r"\x3a") if row[1] is not None else "[resolved]"
            print(row[0], comment)
            return
        elif args.action == "resolve":
            count = db.execute(
                """UPDATE reports SET resolved = ?, comment = NULL
                   WHERE receipt = ? AND resolved IS NULL""",
                (int(time.time()), args.receipt),
            ).rowcount
        elif args.action == "delete":
            count = db.execute("DELETE FROM reports WHERE receipt = ?", (args.receipt,)).rowcount
        else:
            parser.error("Unknown operation")
    if args.action == "expire":
        print("Deleted" if args.apply else "Eligible", count)
    elif count == 0:
        parser.error("Unknown receipt or already resolved")
    else:
        print("Resolved" if args.action == "resolve" else "Deleted")


if __name__ == "__main__":
    main()
