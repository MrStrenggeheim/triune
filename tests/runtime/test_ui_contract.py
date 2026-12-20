# Triune additions: PolyForm Noncommercial 1.0.0; see LICENSING.md.
# Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
"""Canonical catalog projection and real instruction composition boundaries."""

from __future__ import annotations

import os

import pytest

from omnigent.runtime.prompt import build_instructions_nullable, raw_author_instructions
from omnigent.runtime.ui_contract import (
    FIGURE_GUIDANCE,
    FILE_GUIDANCE,
    UI_CONTRACT_VERSION,
    append_ui_contract,
    native_ui_contract,
    ui_capabilities,
    ui_contract_tool_description,
)
from omnigent.spec import AgentSpec
from omnigent.spec.types import ExecutorSpec


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-6ed4dcb413a385"
)
def test_formatting_guidance_matches_the_chat_math_delimiters() -> None:
    startup = native_ui_contract("codex-native")
    formatting = ui_capabilities("codex-native")["groups"]["formatting"]["output"]
    for guidance in (startup, formatting):
        assert r"\(...\)" in guidance
        assert r"\[...\]" in guidance
        assert "$$" in guidance
        assert "$inline math$" not in guidance
        assert "$math$/$$math$$" not in guidance


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-e0cab16a736246"
)
def test_complete_catalog_is_gated_by_actual_advertised_tools() -> None:
    catalog = ui_capabilities(
        "codex-native", tool_names=["mcp__omnigent__upload_file", "sys_read_inbox"]
    )
    assert set(catalog["groups"]) == {
        "formatting",
        "figures",
        "questions",
        "plans",
        "agents",
        "shells",
        "files",
        "artifacts",
        "context",
        "workspace",
        "background",
        "notices",
        "browser",
        "skills",
        "policies",
        "discovery",
        "memory",
    }
    assert catalog["groups"]["files"]["tools"] == ["mcp__omnigent__upload_file"]
    assert catalog["groups"]["background"]["tools"] == ["sys_read_inbox"]
    assert catalog["groups"]["questions"]["tools"] == []
    assert catalog["groups"]["questions"]["availability"] == "conditional"
    assert all(
        group.get("scope")
        and group.get("input")
        and group.get("output")
        and group.get("lifecycle")
        and group.get("persistence")
        and group.get("limits")
        and group.get("fallback")
        for group in catalog["groups"].values()
    )


def test_flags_and_permissions_do_not_grant_hidden_operations() -> None:
    catalog = ui_capabilities(
        tool_names=["upload_file"],
        feature_flags={"inline_html_artifacts": False},
        permissions={"files": False},
    )
    assert catalog["groups"]["artifacts"]["availability"] == "unavailable"
    assert catalog["groups"]["files"]["availability"] == "unavailable"
    assert catalog["groups"]["agents"]["availability"] == "unavailable"
    assert catalog["groups"]["agents"]["tools"] == []


def test_inline_figures_are_tool_free_and_client_support_is_unverified() -> None:
    catalog = ui_capabilities(feature_flags={"inline_html_artifacts": False})
    figure = catalog["groups"]["figures"]
    assert figure["availability"] == "available"
    assert figure["tools"] == figure["catalog_tools"] == []
    assert figure["transport"] == "Top-level assistant Markdown fences: triune-svg, vega-lite"
    assert catalog["renderer"]["active_client_verified"] is False
    disabled = ui_capabilities(feature_flags={"figures": False})
    assert disabled["groups"]["figures"]["availability"] == "unavailable"
    assert figure["input"] == FIGURE_GUIDANCE
    assert (
        "When the user asks for SVG or you choose SVG, put the markup inline in a top-level "
        "triune-svg fence." in FIGURE_GUIDANCE
    )
    assert "download inline SVG directly" in FIGURE_GUIDANCE
    assert "ordinary svg fences for requested source or code examples" in FIGURE_GUIDANCE
    assert "Save the SVG to the workspace or attach it only on explicit request" in FIGURE_GUIDANCE
    assert (
        "vega-lite fences for Vega-Lite JSON with inline data and local parameters"
        in FIGURE_GUIDANCE
    )
    assert "Neither format needs a tool or upload" in FIGURE_GUIDANCE
    assert "uploaded HTML for custom interactions" in FIGURE_GUIDANCE
    assert "No scripts, file references or external resources" in figure["limits"]
    assert "visual_selection" not in catalog
    assert "ta-control-row" not in catalog["groups"]["artifacts"]["output"]


def test_inline_figure_guidance_precedes_file_delivery_instructions() -> None:
    spec = AgentSpec(spec_version=1, name="fresh", executor=ExecutorSpec())
    for guidance in (
        build_instructions_nullable(spec, None, []) or "",
        native_ui_contract("codex-native"),
        native_ui_contract("claude-native"),
        ui_contract_tool_description(),
    ):
        assert guidance.count(f"Triune UI contract {UI_CONTRACT_VERSION}") == 1
        assert guidance.count(FIGURE_GUIDANCE) == 1
        assert guidance.count(FILE_GUIDANCE) == 1
        assert guidance.index(FIGURE_GUIDANCE) < guidance.index(FILE_GUIDANCE)


def test_file_presentation_is_independent_of_upload_and_workspace_origin() -> None:
    assert ui_capabilities()["groups"]["files"]["input"] == FILE_GUIDANCE
    assert "inline chip for a file reference" in FILE_GUIDANCE
    assert "full native card for a file deliverable" in FILE_GUIDANCE
    assert "Both work for workspace files and chat uploads" in FILE_GUIDANCE
    assert "[label](attachment:FILE_ID)" in FILE_GUIDANCE
    assert "[label](/absolute/workspace/path.ext)" in FILE_GUIDANCE
    assert '```triune-file\n{"file_id":"FILE_ID","name":"file.ext"}\n```' in FILE_GUIDANCE
    assert '```triune-file\n{"path":"/absolute/workspace/path.ext"}\n```' in FILE_GUIDANCE
    assert "Worked" in FILE_GUIDANCE and "final answer" in FILE_GUIDANCE


def test_native_attachment_command_uses_captured_context_not_ambient_defaults() -> None:
    result = native_ui_contract(
        "codex-native", session_id="chat-1", server_url="https://server.example/custom-prefix"
    )
    assert (
        "triune attach-file PATH --session chat-1 --server https://server.example/custom-prefix"
        in result
    )
    assert "triune attach-file PATH" not in native_ui_contract("codex-native")
    assert "password" not in native_ui_contract(
        "codex-native", session_id="chat", server_url="https://user:password@example.com"
    )


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-4003eb2c3f84d0"
)
def test_fresh_spec_receives_catalog_with_original_author_text_preserved() -> None:
    author = "  Preserve this author role.  "
    spec = AgentSpec(spec_version=1, name="fresh", instructions=author, executor=ExecutorSpec())
    text = build_instructions_nullable(
        spec, "Request rule", [{"type": "function", "function": {"name": "sys_ui_capabilities"}}]
    )
    assert text is not None and text.startswith(author + "\n\nRequest rule\n\n")
    assert f"Triune UI contract {UI_CONTRACT_VERSION}" in text
    assert "Call sys_ui_capabilities" in text
    assert raw_author_instructions(spec) == author
    captured = build_instructions_nullable(
        spec, None, [], session_id="chat-actual", server_url="https://server.example/prefix"
    )
    assert "--session chat-actual --server https://server.example/prefix" in (captured or "")
    plain = AgentSpec(spec_version=1, name="fresh", executor=ExecutorSpec())
    assert "Triune UI contract" in (build_instructions_nullable(plain, None, []) or "")


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-d5571d5a0944ac"
)
def test_static_startup_contract_is_additive_and_repeatable() -> None:
    first = append_ui_contract("AUTHOR", "claude-native")
    assert first.startswith("AUTHOR\n\n")
    assert append_ui_contract(first, "claude-native") == first
    assert "triune-artifact" in first and 'data-triune-kit="1"' in first
    assert "no external CDN" in first
    assert "sys_read_inbox to collect" not in first
    assert len(first) < 8192


def test_every_advertised_tool_is_named_without_fabricating_availability() -> None:
    names = ["mcp__omnigent__sys_os_edit", "sys_policy_registry", "custom_analysis", "load_skill"]
    catalog = ui_capabilities("codex-native", tool_names=names)
    mapped = {tool for group in catalog["groups"].values() for tool in group["tools"]}
    assert mapped | set(catalog["tool_inventory"]["other_advertised"]) == set(names)
    assert catalog["groups"]["workspace"]["tools"] == ["mcp__omnigent__sys_os_edit"]
    assert catalog["groups"]["browser"]["tools"] == []
    assert catalog["groups"]["browser"]["availability"] == "conditional"
    startup = native_ui_contract("codex-native", tools=names)
    assert all(name in startup for name in names)
    assert "catalog only: web_search" in startup
    assert "A denial never authorizes bypass" in startup
    assert "reuse a known idle, agent-owned terminal in the same workspace" in startup
    assert "Launch independent work immediately in parallel" in startup
    assert "triune-svg" in startup and "vega-lite" in startup


@pytest.mark.skipif(
    os.getenv("TRIUNE_RUN_REVIEWED_TESTS") != "1", reason="TRIUNE-FULL-AUDIT-ed5db54748bd37"
)
def test_packaged_catalog_covers_registered_builtin_names() -> None:
    from omnigent.tools.builtins import BUILTIN_NAMES

    catalog = ui_capabilities()
    known = {tool for group in catalog["groups"].values() for tool in group["catalog_tools"]}
    assert known >= BUILTIN_NAMES
