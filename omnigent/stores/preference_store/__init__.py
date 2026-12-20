"""Authenticated workspace preference persistence contract."""

# Modified for Triune.

from typing import Protocol

from omnigent.configuration_profile import ConfigurationSave, ConfigurationSnapshot
from omnigent.mcp_presets import McpPreset, McpPresets
from omnigent.preference_sync import (
    PREFERENCE_PAGE_SIZE,
    PreferenceMutation,
    PreferenceNamespace,
    PreferencePage,
    PreferenceResult,
)


class McpPresetStore(Protocol):
    def read_mcp_presets(self, *, user_id: str | None) -> McpPresets: ...

    def set_mcp_preset(
        self, name: str, preset: McpPreset | None, *, user_id: str | None
    ) -> None: ...


class PreferenceStore(Protocol):
    def identity(self, user_id: str | None) -> PreferenceNamespace: ...

    def read(
        self, *, user_id: str | None, limit: int = PREFERENCE_PAGE_SIZE, cursor: str | None = None
    ) -> PreferencePage: ...

    def apply(self, operation: PreferenceMutation, *, user_id: str | None) -> PreferenceResult: ...

    def read_configuration(self, *, user_id: str | None) -> ConfigurationSnapshot: ...

    def save_configuration(
        self, operation: ConfigurationSave, *, user_id: str | None
    ) -> ConfigurationSnapshot: ...
