"""Personal endpoint templates. Saving one never contacts the upstream service."""

import hashlib
import re
from urllib.parse import urlsplit

from pydantic import BaseModel, ConfigDict, Field, HttpUrl, field_validator


class McpPresetInput(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)

    title: str = Field(min_length=1, max_length=128)
    url: str = Field(min_length=1, max_length=2048)

    @field_validator("url")
    @classmethod
    def public_endpoint(cls, value: str) -> str:
        parsed = urlsplit(value)
        if (
            not value.startswith("https://")
            or any(c.isspace() or not c.isprintable() or c in "?#\\${}" for c in value)
            or not parsed.hostname
            or "@" in parsed.netloc
        ):
            raise ValueError("Expected an HTTPS endpoint without credentials or parameters")
        # Session attachment performs the usual DNS and network policy checks.
        HttpUrl(value)
        return value


class McpPreset(McpPresetInput):
    name: str

    def service_id(self, user: str, generation: str | None) -> str:
        identity = "\0".join((user, self.name, self.url))
        if generation:
            identity += "\0" + generation
        digest = hashlib.sha256(identity.encode()).hexdigest()[:16]
        slug = re.sub("[^a-z0-9]+", "-", self.name.lower())[:12].strip("-")
        return f"p-{slug or 'mcp'}-{digest}"


class McpPresets(BaseModel):
    presets: list[McpPreset] = Field(default_factory=list)
    generations: dict[str, str] = Field(default_factory=dict)
