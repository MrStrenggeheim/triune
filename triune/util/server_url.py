# Modified for Triune.
"""Server addresses shared by the CLI, host and browser links."""

from __future__ import annotations

from dataclasses import dataclass
from urllib.parse import parse_qsl, urlsplit, urlunsplit


@dataclass(frozen=True)
class ServerUrl:
    """An HTTP(S) origin with an optional reverse proxy path."""

    api_base: str

    def __post_init__(self) -> None:
        raw = self.api_base.strip()
        try:
            parts = urlsplit(raw)
            port = parts.port
        except ValueError:
            raise ValueError("Invalid Triune server address.") from None
        if (
            parts.scheme not in {"https", "http"}
            or not parts.hostname
            or parts.username is not None
            or port == 0
            or "\\" in raw
            or any(c.isspace() or ord(c) < 32 for c in raw)
        ):
            raise ValueError("Use an HTTP or HTTPS server URL without embedded credentials.")
        if any(key == "o" for key, _ in parse_qsl(parts.query, keep_blank_values=True)):
            raise ValueError("Workspace selectors are unsupported. Enter the Triune server URL.")
        base = urlunsplit((parts.scheme, parts.netloc, parts.path.rstrip("/"), "", ""))
        object.__setattr__(self, "api_base", base)

    @classmethod
    def from_api_base(cls, api_base: str) -> ServerUrl:
        """Return the server address without reading the local login store."""
        return cls(api_base=api_base)

    @property
    def display(self) -> str:
        """Browser and API traffic share a server mount."""
        return self.api_base


def display_server_url(base_url: str) -> str:
    """Return a safe display label even when reporting an invalid server URL."""
    try:
        return ServerUrl.from_api_base(base_url).display
    except ValueError:
        return "(invalid server URL)"
