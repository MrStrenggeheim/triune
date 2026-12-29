# Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
"""Single byte ranges for authorized download routes."""

import re
from dataclasses import dataclass

from fastapi import HTTPException, Request


@dataclass(frozen=True)
class DownloadRange:
    start: int
    stop: int
    headers: dict[str, str]


def download_range(request: Request, size: int, etag: str) -> DownloadRange:
    """Resolve one inclusive HTTP range to an exclusive interval bound to this version."""
    if request.headers.get("if-match", etag) not in (etag, "*"):
        raise HTTPException(412, "File changed. Reopen the preview.")
    match = re.fullmatch(r"bytes=([0-9]{0,20})-([0-9]{0,20})", request.headers["range"])
    if match and any(match.groups()):
        first, last = match.groups()
        start = int(first) if first else max(0, size - int(last))
        stop = min(size, int(last) + 1) if first and last else size
        if start < stop:
            return DownloadRange(
                start,
                stop,
                {
                    "Accept-Ranges": "bytes",
                    "Content-Range": f"bytes {start}-{stop - 1}/{size}",
                    "Content-Length": str(stop - start),
                    "ETag": etag,
                    "Cache-Control": "no-store",
                },
            )
    raise HTTPException(416, "Invalid file range", headers={"Content-Range": f"bytes */{size}"})
