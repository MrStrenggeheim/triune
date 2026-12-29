# Modified for Triune.
"""Public API for installed Triune extensions."""

from triune.extensions.api import (
    EXTENSION_API_VERSION,
    CommandContribution,
    ExtensionEntrypoints,
    ExtensionManifest,
    ExtensionPermission,
    ExtensionPluginState,
    PageContribution,
    PrimaryNavigationContribution,
)
from triune.extensions.conformance import check_extension_package
from triune.extensions.registry import (
    ENTRY_POINT_GROUP,
    SUPPORTED_EXTENSION_API_VERSIONS,
    ExtensionValidationError,
    extension_manifest,
    extension_manifests,
    plugin_state,
    validate_manifest,
)

__all__ = [
    "ENTRY_POINT_GROUP",
    "EXTENSION_API_VERSION",
    "SUPPORTED_EXTENSION_API_VERSIONS",
    "CommandContribution",
    "ExtensionEntrypoints",
    "ExtensionManifest",
    "ExtensionPermission",
    "ExtensionPluginState",
    "ExtensionValidationError",
    "PageContribution",
    "PrimaryNavigationContribution",
    "check_extension_package",
    "extension_manifest",
    "extension_manifests",
    "plugin_state",
    "validate_manifest",
]
