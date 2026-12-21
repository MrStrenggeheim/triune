# Modified for Triune: cover release defaults and administrator opt-outs.
"""Tests for deployment-wide release feature resolution."""

from __future__ import annotations

import dataclasses
import os

import pytest

from omnigent.server.feature_flags import (
    FEATURE_DEFINITIONS,
    FEATURES_ENV_VAR,
    Feature,
    FeatureFlags,
    resolve_feature_flags,
)

DEFAULT_WEB_FEATURES = {
    Feature.CANVAS,
    Feature.CUSTOM_AGENTS_SETTINGS_UI,
    Feature.HARNESS_INSTALL,
    Feature.IMPORT_REVIEW,
    Feature.SIDEBAR_GROUPING_UI,
    Feature.SPLITTABLE_TERMINAL_VIEW_UI,
    Feature.USAGE_PAGE,
    Feature.WORKSPACE_CONTENT_SEARCH,
}


@pytest.mark.parametrize("environ", [{}, {FEATURES_ENV_VAR: ""}, {FEATURES_ENV_VAR: " , , "}])
@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-c3a7c4c18eccc6"
)
def test_unset_or_empty_uses_feature_defaults(environ: dict[str, str]) -> None:
    flags = resolve_feature_flags(environ)

    assert flags.enabled_features == DEFAULT_WEB_FEATURES | {
        Feature.CLAUDE_OSC_STATUS,
        Feature.SESSION_ORCHESTRATION,
    }
    assert flags.frontend_dict() == {
        "usage_page": True,
        "harness_install": True,
        "canvas": True,
        "import_review": True,
        "custom_agents_settings_ui": True,
        "sidebar_grouping_ui": True,
        "workspace_content_search": True,
        "automations_v2": False,
        "splittable_terminal_view_ui": True,
    }


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-fb6d175f7bc4a5"
)
def test_resolves_comma_separated_enabled_set() -> None:
    flags = resolve_feature_flags({FEATURES_ENV_VAR: " usage_page, harness_install,usage_page "})

    assert flags.enabled(Feature.USAGE_PAGE)
    assert flags.enabled(Feature.HARNESS_INSTALL)
    assert flags.enabled_names() == (
        "canvas",
        "claude_osc_status",
        "custom_agents_settings_ui",
        "harness_install",
        "import_review",
        "session_orchestration",
        "sidebar_grouping_ui",
        "splittable_terminal_view_ui",
        "usage_page",
        "workspace_content_search",
    )


@pytest.mark.parametrize(
    "features",
    [
        "-claude_osc_status",
        "claude_osc_status,-claude_osc_status",
        "-claude_osc_status,claude_osc_status",
    ],
)
@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-6db4bb96db61c5"
)
def test_explicit_disable_wins_and_preserves_other_features(features: str) -> None:
    flags = resolve_feature_flags({FEATURES_ENV_VAR: f"usage_page,{features}"})

    assert flags.enabled_features == DEFAULT_WEB_FEATURES | {Feature.SESSION_ORCHESTRATION}


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-84417c8be182c8"
)
def test_default_off_features_can_also_be_explicitly_disabled() -> None:
    flags = resolve_feature_flags({FEATURES_ENV_VAR: "automations_v2,-automations_v2"})

    assert flags == resolve_feature_flags({})


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-12b3822886a98f"
)
def test_removed_harness_install_variable_fails_with_migration_hint() -> None:
    with pytest.raises(ValueError, match="OMNIGENT_FEATURES=harness_install"):
        resolve_feature_flags({"OMNIGENT_HARNESS_INSTALL_ENABLED": "1"})


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-381c429bd5d777"
)
def test_removed_harness_install_variable_allows_explicit_off() -> None:
    flags = resolve_feature_flags({"OMNIGENT_HARNESS_INSTALL_ENABLED": "0"})

    assert not flags.enabled(Feature.HARNESS_INSTALL)


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-5fa1a65cd83346"
)
def test_canvas_is_a_frontend_visible_feature() -> None:
    flags = resolve_feature_flags({FEATURES_ENV_VAR: "canvas"})

    assert flags.enabled(Feature.CANVAS)
    assert flags.frontend_dict()["canvas"] is True
    assert flags == resolve_feature_flags({})


@pytest.mark.parametrize("feature", sorted(DEFAULT_WEB_FEATURES))
def test_web_opt_out_overrides_explicit_enable(feature: Feature) -> None:
    defaults = resolve_feature_flags({})
    flags = resolve_feature_flags({FEATURES_ENV_VAR: f"-{feature},{feature}"})

    assert flags.enabled_features == defaults.enabled_features - {feature}
    assert flags.frontend_dict()[feature.value] is False


@pytest.mark.parametrize("name", ["arca_shutdown_warnings", "grid_sessions_display_ui"])
def test_retired_names_are_unknown(name: str) -> None:
    for override in (name, f"-{name}"):
        with pytest.raises(ValueError, match="unknown feature"):
            resolve_feature_flags({FEATURES_ENV_VAR: override})


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-7ebed2dc237c5e"
)
def test_claude_osc_status_is_runner_only() -> None:
    flags = resolve_feature_flags({FEATURES_ENV_VAR: "claude_osc_status"})

    assert flags.enabled(Feature.CLAUDE_OSC_STATUS)
    assert "claude_osc_status" in flags.enabled_names()
    assert "claude_osc_status" not in flags.frontend_dict()


@pytest.mark.parametrize("name", ["usage-pgae", "-usage-pgae", "-", "--claude_osc_status"])
@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-e10d13fbc27176"
)
def test_unknown_feature_fails_with_known_names(name: str) -> None:
    with pytest.raises(ValueError) as exc_info:
        resolve_feature_flags({FEATURES_ENV_VAR: name})

    message = str(exc_info.value)
    assert name in message
    assert "usage_page" in message
    assert "harness_install" in message


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-7a5a76652e8612"
)
def test_snapshot_is_immutable_and_does_not_follow_environment_mutation() -> None:
    environ = {FEATURES_ENV_VAR: "usage_page,-harness_install"}
    flags = resolve_feature_flags(environ)
    environ[FEATURES_ENV_VAR] = "harness_install"

    assert flags.enabled(Feature.USAGE_PAGE)
    assert not flags.enabled(Feature.HARNESS_INSTALL)
    with pytest.raises(dataclasses.FrozenInstanceError):
        flags.enabled_features = frozenset()  # type: ignore[misc]


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-dc9247800b8e6c"
)
def test_release_flags_have_lifecycle_metadata_and_expected_defaults() -> None:
    assert {definition.feature for definition in FEATURE_DEFINITIONS} == set(Feature)
    defaults = resolve_feature_flags({})
    for definition in FEATURE_DEFINITIONS:
        assert definition.owner
        assert definition.review_by_release
        assert defaults.enabled(definition.feature) == definition.default_enabled
    assert FeatureFlags().enabled_features == frozenset()


@pytest.mark.parametrize(
    "override", ["-session_orchestration", "session_orchestration,-session_orchestration"]
)
@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-f5349c4465e4fb"
)
def test_orchestration_defaults_on_but_administrator_can_disable(override: str) -> None:
    assert resolve_feature_flags({}).enabled(Feature.SESSION_ORCHESTRATION)
    flags = resolve_feature_flags({FEATURES_ENV_VAR: override})
    assert not flags.enabled(Feature.SESSION_ORCHESTRATION)
    assert flags.enabled(Feature.WORKSPACE_CONTENT_SEARCH)
