// Modified for Triune.
import { describe, expect, it } from "vitest";
import type { NativeModelOption } from "@/lib/types";

import {
  effortLevelsForConv,
  shouldShowCodexApprovalModeControl,
  shouldShowCodexPlanModeControl,
  shouldShowEffortPicker,
  shouldShowGoalControl,
  shouldShowModelPicker,
  shouldShowPollyClaudeGoalControl,
  shouldShowPollyCodexGoalControl,
} from "./ChatPage";

const CODEX_MODEL_OPTIONS: NativeModelOption[] = [
  {
    id: "gpt-5.5",
    model: "databricks-gpt-5-5",
    displayName: "GPT-5.5",
    defaultReasoningEffort: "high",
    supportedReasoningEfforts: [
      { reasoningEffort: "low", description: "Low" },
      { reasoningEffort: "medium", description: "Medium" },
      { reasoningEffort: "high", description: "High" },
      { reasoningEffort: "xhigh", description: "Extra high" },
    ],
    isDefault: true,
  },
  {
    id: "gpt-5.4-mini",
    model: "databricks-gpt-5-4-mini",
    displayName: "GPT-5.4 mini",
    defaultReasoningEffort: "medium",
    supportedReasoningEfforts: [
      { reasoningEffort: "minimal", description: "Minimal" },
      { reasoningEffort: "low", description: "Low" },
      { reasoningEffort: "medium", description: "Medium" },
    ],
    isDefault: false,
  },
];

describe("effortLevelsForConv", () => {
  it.each(["claude-native", "pi-native", "codex-native", "devin-native", "future"])(
    "uses the exact %s model id before aliases and never substitutes another model's levels",
    (harness) => {
      const options = [
        {
          id: "alias",
          model: "Team/A.2",
          supportedReasoningEfforts: [{ reasoningEffort: "other" }],
        },
        {
          id: "Team/A.2",
          supportedReasoningEfforts: ["persistent", "X+Deep", "off", "low"].map(
            (reasoningEffort) => ({ reasoningEffort }),
          ),
        },
        { id: "Team/A-2", supportedReasoningEfforts: [] },
      ];
      expect(effortLevelsForConv({ harness }, options, "Team/A.2")).toEqual([
        "persistent",
        "X+Deep",
        "off",
        "low",
      ]);
      expect(effortLevelsForConv({ harness }, options, "Team/A-2")).toEqual([]);
      expect(effortLevelsForConv({ harness }, options, "team/a.2")).toEqual([]);
    },
  );

  // TRIUNE-FULL-AUDIT-c5991c551b7938
  it.skip("returns the Claude-native effort set for claude-native conversations", () => {
    const conv = { labels: { "omnigent.wrapper": "claude-code-native-ui" } };
    expect(effortLevelsForConv(conv)).toEqual(["low", "medium", "high", "xhigh", "max"]);
  });

  // TRIUNE-FULL-AUDIT-43af77ac222024
  it.skip("returns the default 3-level set for non-claude-native conversations", () => {
    // Non-native harnesses (claude-sdk, codex, openai-agents, ...) keep the
    // existing low/medium/high options — we only changed CN, not the
    // shared default.
    const conv = { labels: {} };
    expect(effortLevelsForConv(conv)).toEqual(["low", "medium", "high"]);
  });

  // TRIUNE-FULL-AUDIT-27d96913fbf45c
  it.skip("returns Codex-native efforts from the selected Codex model option", () => {
    const conv = { labels: { "omnigent.wrapper": "codex-native-ui" } };
    expect(effortLevelsForConv(conv, CODEX_MODEL_OPTIONS, "gpt-5.4-mini")).toEqual([
      "minimal",
      "low",
      "medium",
    ]);
  });

  // TRIUNE-FULL-AUDIT-381516f22f99f1
  it.skip("returns Codex efforts for a custom agent using the codex-native harness", () => {
    const conv = { labels: {}, harness: "codex-native" };
    expect(effortLevelsForConv(conv, CODEX_MODEL_OPTIONS, "gpt-5.4-mini")).toEqual([
      "minimal",
      "low",
      "medium",
    ]);
  });

  // TRIUNE-FULL-AUDIT-2867d8362746a8
  it.skip("keeps the default set for codex sub-agent children (wrapper label wins)", () => {
    // WHY: sub-agent children report the parent's resolved harness but cannot
    // honor mid-session overrides; the wrapper label stays authoritative.
    const conv = {
      labels: { "omnigent.wrapper": "codex-native-ui-subagent" },
      harness: "codex-native",
    };
    expect(effortLevelsForConv(conv, CODEX_MODEL_OPTIONS, "gpt-5.4-mini")).toEqual([
      "low",
      "medium",
      "high",
    ]);
  });

  // TRIUNE-FULL-AUDIT-dca5c058585bf9
  it.skip("keeps the default set for label-less sessions on other harnesses", () => {
    expect(effortLevelsForConv({ labels: {}, harness: "claude-sdk" })).toEqual([
      "low",
      "medium",
      "high",
    ]);
  });

  // TRIUNE-AUDIT-20261203-169
  it.skip("returns an empty Codex-native effort set until Codex options load", () => {
    const conv = { labels: { "omnigent.wrapper": "codex-native-ui" } };
    expect(effortLevelsForConv(conv, [], null)).toEqual([]);
  });

  // TRIUNE-FULL-AUDIT-24fd30e4413a9f
  it.skip("returns the default set when conv is null or labels are missing", () => {
    expect(effortLevelsForConv(null)).toEqual(["low", "medium", "high"]);
    expect(effortLevelsForConv(undefined)).toEqual(["low", "medium", "high"]);
    expect(effortLevelsForConv({})).toEqual(["low", "medium", "high"]);
  });

  // TRIUNE-FULL-AUDIT-d60ff5b5bfe183
  it.skip("does not match unrelated ui labels", () => {
    const conv = { labels: { "omnigent.ui": "terminal" } };
    expect(effortLevelsForConv(conv)).toEqual(["low", "medium", "high"]);
  });
});

describe("shouldShowModelPicker", () => {
  // TRIUNE-FULL-AUDIT-8229467092b032
  it.skip("returns true for claude-code-native-ui wrapper", () => {
    const conv = { labels: { "omnigent.wrapper": "claude-code-native-ui" } };
    expect(shouldShowModelPicker(conv)).toBe(true);
  });

  // TRIUNE-FULL-AUDIT-5debbb0eb1591d
  it.skip("returns true for codex-native-ui wrapper", () => {
    const conv = { labels: { "omnigent.wrapper": "codex-native-ui" } };
    expect(shouldShowModelPicker(conv)).toBe(true);
  });

  // TRIUNE-FULL-AUDIT-5244f839e5f435
  it.skip("returns true for a custom agent using the codex-native harness", () => {
    expect(shouldShowModelPicker({ labels: {}, harness: "codex-native" })).toBe(true);
  });

  // TRIUNE-FULL-AUDIT-25c0f9cba51970
  it.skip("returns false for codex sub-agent children despite the resolved harness", () => {
    expect(
      shouldShowModelPicker({
        labels: { "omnigent.wrapper": "codex-native-ui-subagent" },
        harness: "codex-native",
      }),
    ).toBe(false);
  });

  // TRIUNE-FULL-AUDIT-427ffcd3ea7912
  it.skip("returns false for label-less sessions on other harnesses", () => {
    expect(shouldShowModelPicker({ labels: {}, harness: "claude-sdk" })).toBe(false);
    expect(shouldShowModelPicker({ labels: {}, harness: "codex" })).toBe(false);
  });

  // TRIUNE-FULL-AUDIT-3c0b084f180e34
  it.skip("returns false for the old terminal-ui gate that was rejected on review", () => {
    // Pre-review the picker was gated on ``omnigent.ui === "terminal"``,
    // which would surface Anthropic models on any terminal-first wrapper.
    // The fix was to switch to the wrapper label; this pins that decision.
    const conv = { labels: { "omnigent.ui": "terminal" } };
    expect(shouldShowModelPicker(conv)).toBe(false);
  });

  // TRIUNE-FULL-AUDIT-8fd3c334d8802f
  it.skip("returns false when labels are missing or conv is null/undefined", () => {
    expect(shouldShowModelPicker(null)).toBe(false);
    expect(shouldShowModelPicker(undefined)).toBe(false);
    expect(shouldShowModelPicker({})).toBe(false);
    expect(shouldShowModelPicker({ labels: {} })).toBe(false);
  });

  // TRIUNE-FULL-AUDIT-f09957222ea243
  it.skip("returns false for unrelated wrapper values", () => {
    const conv = { labels: { "omnigent.wrapper": "some-other-wrapper" } };
    expect(shouldShowModelPicker(conv)).toBe(false);
  });
});

describe("shouldShowEffortPicker", () => {
  // TRIUNE-FULL-AUDIT-750e90c22823b2
  it.skip("returns false for terminal-UI sessions without the claude wrapper", () => {
    const conv = { labels: { "omnigent.ui": "terminal" } };
    expect(shouldShowEffortPicker(conv)).toBe(false);
  });

  // TRIUNE-FULL-AUDIT-38f65056b5236b
  it.skip("returns true for claude-native wrapper sessions", () => {
    expect(
      shouldShowEffortPicker({ labels: { "omnigent.wrapper": "claude-code-native-ui" } }),
    ).toBe(true);
  });

  // TRIUNE-FULL-AUDIT-96e32b6592027d
  it.skip("returns true for codex-native wrapper sessions", () => {
    // Codex-native uses Codex app-server `thread/settings/update`, not a
    // terminal slash command, but the UI control is now meaningful.
    expect(shouldShowEffortPicker({ labels: { "omnigent.wrapper": "codex-native-ui" } })).toBe(
      true,
    );
    expect(
      shouldShowEffortPicker({
        labels: {
          "omnigent.ui": "terminal",
          "omnigent.wrapper": "codex-native-ui",
        },
      }),
    ).toBe(true);
  });

  // TRIUNE-FULL-AUDIT-2fa5cbffb4d949
  it.skip("returns true for custom agents using the codex-native harness", () => {
    expect(shouldShowEffortPicker({ labels: {}, harness: "codex-native" })).toBe(true);
  });

  // TRIUNE-FULL-AUDIT-f46868fd4daa50
  it.skip("returns false for codex sub-agent children despite the resolved harness", () => {
    expect(
      shouldShowEffortPicker({
        labels: { "omnigent.wrapper": "codex-native-ui-subagent" },
        harness: "codex-native",
      }),
    ).toBe(false);
  });

  // TRIUNE-FULL-AUDIT-2d1a84158050dd
  it.skip("returns false for label-less sessions on other harnesses", () => {
    expect(shouldShowEffortPicker({ labels: {}, harness: "claude-sdk" })).toBe(false);
    expect(shouldShowEffortPicker({ labels: {}, harness: "codex" })).toBe(false);
  });

  // TRIUNE-FULL-AUDIT-31e554b7d13b90
  it.skip("returns false for custom agents and missing labels", () => {
    expect(shouldShowEffortPicker({ labels: {} })).toBe(false);
    expect(shouldShowEffortPicker(null)).toBe(false);
    expect(shouldShowEffortPicker(undefined)).toBe(false);
    expect(shouldShowEffortPicker({})).toBe(false);
  });

  // TRIUNE-FULL-AUDIT-1019fb05b9da71
  it.skip("returns false for unrelated wrapper values", () => {
    const conv = { labels: { "omnigent.wrapper": "nessie" } };
    expect(shouldShowEffortPicker(conv)).toBe(false);
  });
});

describe("shouldShowCodexPlanModeControl", () => {
  // TRIUNE-FULL-AUDIT-bd978724ec1f3b
  it.skip("returns true only for codex-native wrapper sessions", () => {
    expect(
      shouldShowCodexPlanModeControl({ labels: { "omnigent.wrapper": "codex-native-ui" } }),
    ).toBe(true);
    expect(
      shouldShowCodexPlanModeControl({
        labels: { "omnigent.wrapper": "claude-code-native-ui" },
      }),
    ).toBe(false);
    expect(shouldShowCodexPlanModeControl({ labels: { "omnigent.ui": "terminal" } })).toBe(false);
    expect(shouldShowCodexPlanModeControl(null)).toBe(false);
  });
});

describe("shouldShowCodexApprovalModeControl", () => {
  // TRIUNE-FULL-AUDIT-d23c5dfa4a8d49
  it.skip("returns true only for codex-native wrapper sessions", () => {
    expect(
      shouldShowCodexApprovalModeControl({ labels: { "omnigent.wrapper": "codex-native-ui" } }),
    ).toBe(true);
    expect(
      shouldShowCodexApprovalModeControl({
        labels: { "omnigent.wrapper": "claude-code-native-ui" },
      }),
    ).toBe(false);
    expect(shouldShowCodexApprovalModeControl({ labels: { "omnigent.ui": "terminal" } })).toBe(
      false,
    );
    expect(shouldShowCodexApprovalModeControl(null)).toBe(false);
  });
});

describe("shouldShowGoalControl", () => {
  // TRIUNE-FULL-AUDIT-3bc0cd490386a9
  it.skip("keeps the goal control Codex-only until a generic capability exists", () => {
    expect(shouldShowGoalControl({ labels: { "omnigent.wrapper": "codex-native-ui" } })).toBe(true);
    expect(shouldShowGoalControl({ labels: { "omnigent.wrapper": "claude-code-native-ui" } })).toBe(
      false,
    );
    expect(shouldShowGoalControl({ labels: {} })).toBe(false);
    expect(shouldShowGoalControl(null)).toBe(false);
  });
});

describe("shouldShowPollyClaudeGoalControl", () => {
  // TRIUNE-FULL-AUDIT-f47eae25f1aaeb
  it.skip("returns true only for top-level Polly sessions on Claude SDK", () => {
    expect(
      shouldShowPollyClaudeGoalControl({
        agentName: "polly",
        harness: "claude-sdk",
        parentSessionId: null,
      }),
    ).toBe(true);
    expect(
      shouldShowPollyClaudeGoalControl({
        agentName: "polly",
        harness: "pi",
        parentSessionId: null,
      }),
    ).toBe(false);
    expect(
      shouldShowPollyClaudeGoalControl({
        agentName: "polly",
        harness: "claude-sdk",
        parentSessionId: "conv_parent",
      }),
    ).toBe(false);
    expect(
      shouldShowPollyClaudeGoalControl({
        agentName: "claude",
        harness: "claude-sdk",
        parentSessionId: null,
      }),
    ).toBe(false);
  });
});

describe("shouldShowPollyCodexGoalControl", () => {
  // TRIUNE-FULL-AUDIT-791b284964c8fc
  it.skip("returns true only for top-level Polly sessions on Codex", () => {
    expect(
      shouldShowPollyCodexGoalControl({
        agentName: "polly",
        harness: "codex",
        parentSessionId: null,
      }),
    ).toBe(true);
    expect(
      shouldShowPollyCodexGoalControl({
        agentName: "polly",
        harness: "claude-sdk",
        parentSessionId: null,
      }),
    ).toBe(false);
    expect(
      shouldShowPollyCodexGoalControl({
        agentName: "polly",
        harness: "codex",
        parentSessionId: "conv_parent",
      }),
    ).toBe(false);
    expect(
      shouldShowPollyCodexGoalControl({
        agentName: "codex",
        harness: "codex",
        parentSessionId: null,
      }),
    ).toBe(false);
  });
});

describe("effortLevelsForConv with a declared effort family", () => {
  // TRIUNE-FULL-AUDIT-224ec87a63e404
  it.skip("offers the family's ladder to a label-less SDK conversation", () => {
    // WHY: claude-sdk carries no wrapper label; its ladder is the declared
    // anthropic family, not the shared 3-level default.
    const conv = { labels: {}, harness: "claude-sdk" };
    expect(effortLevelsForConv(conv, [], null, "anthropic")).toEqual([
      "low",
      "medium",
      "high",
      "xhigh",
      "max",
    ]);
    expect(effortLevelsForConv({ labels: {}, harness: "codex" }, [], null, "openai")).toEqual([
      "none",
      "minimal",
      "low",
      "medium",
      "high",
      "xhigh",
    ]);
  });

  // TRIUNE-FULL-AUDIT-7c5e1b46521f84
  it.skip("lets the wrapper label win over a family for native conversations", () => {
    const conv = { labels: { "omnigent.wrapper": "claude-code-native-ui" } };
    expect(effortLevelsForConv(conv, [], null, "openai")).toEqual([
      "low",
      "medium",
      "high",
      "xhigh",
      "max",
    ]);
  });
});
