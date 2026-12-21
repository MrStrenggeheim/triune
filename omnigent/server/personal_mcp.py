"""Pin personal HTTPS connections and isolate explicitly configured account tokens."""

from __future__ import annotations

import asyncio
import ipaddress
import re
import socket

import httpx
from pydantic import Field

from omnigent.mcp_presets import McpPreset
from omnigent.server.mcp_registry import McpService
from omnigent.server.routes.connections_base import ConnectionError
from omnigent.util.ssrf import host_is_internal


class PersonalMcpService(McpService):
    """Only explicit chat attachment authorizes discovery on the personal endpoint."""

    tools: list[str] = Field(default_factory=list)
    preset_name: str

    @property
    def provider(self) -> str:
        return f"personal:{self.service_id}"

    def permits_tool(self, name: str) -> bool:
        return bool(re.fullmatch(r"[a-zA-Z0-9_.-]{1,128}", name)) and "__" not in name

    @classmethod
    def from_preset(
        cls, preset: McpPreset, user: str, generation: str | None
    ) -> PersonalMcpService:
        # Existing presets keep their original IDs until removal or a URL edit.
        return cls(
            id=preset.service_id(user, generation),
            preset_name=preset.name,
            title=preset.title,
            description=httpx.URL(preset.url).host,
            auth="none",
            url=preset.url,
            allowed_users=[user],
        )


async def public_address(url: httpx.URL) -> str:
    """Reject mixed/private DNS answers and pin one public address through TLS."""
    if url.scheme != "https" or not url.host or url.userinfo:
        raise ConnectionError("Personal MCP requires a public HTTPS endpoint")
    try:
        answers = await asyncio.get_running_loop().getaddrinfo(
            url.raw_host.decode("ascii"), url.port or 443, type=socket.SOCK_STREAM
        )
        addresses = [str(ipaddress.ip_address(answer[4][0])) for answer in answers]
    except (OSError, ValueError) as exc:
        raise ConnectionError("Could not resolve personal MCP endpoint") from exc
    if not addresses or any(host_is_internal(ip) for ip in addresses):
        raise ConnectionError("Personal MCP requires a public HTTPS endpoint")
    return addresses[0]


class PublicEndpointTransport(httpx.AsyncHTTPTransport):
    """Connect to the vetted IP while retaining Host and TLS name verification."""

    _authorization: tuple[httpx.URL, str] | None = None

    def authorize(self, url: str, token: str) -> None:
        self._authorization = (httpx.URL(url), token)

    def __init__(self) -> None:
        super().__init__(trust_env=False)
        self._address: str | None = None

    async def handle_async_request(self, request: httpx.Request) -> httpx.Response:
        if self._authorization and request.url != self._authorization[0]:
            raise ConnectionError("MCP account is restricted to the confirmed endpoint")
        if self._address is None:
            self._address = await public_address(request.url)
        if self._authorization:
            request.headers["Authorization"] = f"Bearer {self._authorization[1]}"
        request.extensions["sni_hostname"] = request.url.raw_host.decode("ascii")
        request.url = request.url.copy_with(host=self._address)
        return await super().handle_async_request(request)
