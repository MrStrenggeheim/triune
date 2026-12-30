// Modified for Triune.
import { describe, expect, it } from "vitest";

import { CLAUDE_NATIVE_MODELS } from "@/lib/claudeNativeModels";
import {
  codexEffortLevelsForModel,
  findNativeModelOption,
  isCodexNativeModel,
} from "@/lib/codexNativeModels";
import type { NativeModelOption } from "@/lib/types";

const CODEX_MODEL_OPTIONS: NativeModelOption[] = [
  {
    id: "gpt-5.5",
    model: "gpt-5-5",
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
    model: "gpt-5-4-mini",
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

// Sol carries an "ultra" rung Luna does not.
const CODEX_BUNDLED_OPTIONS: NativeModelOption[] = [
  {
    id: "gpt-5.6-sol",
    model: "gpt-5.6-sol",
    displayName: "GPT-5.6-Sol",
    supportedReasoningEfforts: [
      { reasoningEffort: "low" },
      { reasoningEffort: "medium" },
      { reasoningEffort: "high" },
      { reasoningEffort: "xhigh" },
      { reasoningEffort: "max" },
      { reasoningEffort: "ultra" },
    ],
    isDefault: true,
  },
  {
    id: "gpt-5.6-luna",
    model: "gpt-5.6-luna",
    displayName: "GPT-5.6-Luna",
    supportedReasoningEfforts: [
      { reasoningEffort: "low" },
      { reasoningEffort: "medium" },
      { reasoningEffort: "high" },
      { reasoningEffort: "xhigh" },
      { reasoningEffort: "max" },
    ],
    isDefault: false,
  },
];

describe("CLAUDE_NATIVE_MODELS", () => {
  // TRIUNE-FULL-AUDIT-86d77b233e55fb
  it.skip("offers Claude Code tier aliases, not pinned version IDs", () => {
    // Pinned IDs ("claude-opus-4-7") break the moment a user's Claude
    // Code drops that version — the runner injects `/model <id>` and
    // Claude Code rejects the unknown model. Aliases resolve to whatever
    // the installed version supports, so the list never drifts. Guard
    // against a regression back to version-numbered IDs.
    const ids = CLAUDE_NATIVE_MODELS.map((m) => m.id);
    expect(ids).toEqual(["fable", "opus", "sonnet", "haiku"]);
    for (const id of ids) {
      expect(id).not.toMatch(/\d/); // an alias carries no version digits
    }
  });

  // TRIUNE-FULL-AUDIT-ca03b02354a80a
  it.skip("labels each alias by tier", () => {
    expect(CLAUDE_NATIVE_MODELS.map((m) => m.label)).toEqual(["Fable", "Opus", "Sonnet", "Haiku"]);
  });
});

describe("Codex model-list helpers", () => {
  // TRIUNE-FULL-AUDIT-fb489a6e2b826c
  it.skip("matches Codex picker aliases and provider-facing model ids", () => {
    expect(findNativeModelOption(CODEX_MODEL_OPTIONS, "gpt-5.5")?.id).toBe("gpt-5.5");
    expect(findNativeModelOption(CODEX_MODEL_OPTIONS, "gpt-5-5")?.id).toBe("gpt-5.5");
    expect(isCodexNativeModel(CODEX_MODEL_OPTIONS, "gpt-5.4-mini")).toBe(true);
    expect(isCodexNativeModel(CODEX_MODEL_OPTIONS, "gpt-5-4-mini")).toBe(true);
    expect(isCodexNativeModel(CODEX_MODEL_OPTIONS, "opus")).toBe(false);
  });

  // TRIUNE-FULL-AUDIT-b296851cdbfd0e
  it.skip("derives effort levels from the matched Codex model", () => {
    expect(codexEffortLevelsForModel(CODEX_MODEL_OPTIONS, "gpt-5.4-mini")).toEqual([
      "minimal",
      "low",
      "medium",
    ]);
  });

  // TRIUNE-FULL-AUDIT-0369a62d9ae8eb
  it.skip("keeps distinct Codex IDs separate when resolving effort levels", () => {
    expect(findNativeModelOption(CODEX_BUNDLED_OPTIONS, "gpt-5-6-luna")).toBeNull();
    expect(codexEffortLevelsForModel(CODEX_BUNDLED_OPTIONS, "gpt-5.6-luna")).toEqual([
      "low",
      "medium",
      "high",
      "xhigh",
      "max",
    ]);
  });

  // TRIUNE-FULL-AUDIT-b5d8a7f40cd208
  it.skip("does not throw when a native row carries a null model (cursor rows)", () => {
    const cursorRows = [
      { id: "auto", model: null, displayName: "Auto" },
      { id: "gpt-5.3-codex", model: null, displayName: "Codex 5.3" },
      { id: "composer-2.5", model: null, displayName: "Composer 2.5" },
    ] as unknown as NativeModelOption[];
    expect(() => findNativeModelOption(cursorRows, "default")).not.toThrow();
    expect(findNativeModelOption(cursorRows, "default")).toBeNull();
    // Exact id still resolves against null-model rows.
    expect(findNativeModelOption(cursorRows, "composer-2.5")?.id).toBe("composer-2.5");
  });

  // TRIUNE-FULL-AUDIT-caf1e3dce780a8
  it.skip("offers no effort levels until the model resolves to a Codex row", () => {
    // Codex reports `isDefault` off its bundled catalog, so it stays put even
    // when the session launched on something else. Borrowing that row's ladder
    // offers levels the running model rejects — "xhigh" here is only GPT-5.5's.
    // Both an unresolved model and an id Codex never advertised get nothing.
    expect(codexEffortLevelsForModel(CODEX_MODEL_OPTIONS, null)).toEqual([]);
    expect(codexEffortLevelsForModel(CODEX_MODEL_OPTIONS, "gpt-5.4")).toEqual([]);
  });
});
