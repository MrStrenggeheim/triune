// Modified for Triune.
import { describe, expect, it } from "vitest";

import {
  compactModelTriggerLabel,
  defaultModelLabel,
  formatModelEffortStatusLabel,
  formatStatusEffortLabel,
  formatStatusModelLabel,
  nativeModelLabel,
  nativeModelTooltip,
  normalizeEffortLabel,
} from "@/lib/composerModelLabel";

describe("catalog model labels", () => {
  it("keeps distinct qualified names when a catalog has no friendly labels", () => {
    const ids = ["team.alpha", "alpha", "other/alpha"];
    const rows = ids.map((id) => ({ id, model: id, displayName: id }));
    expect(rows.map(nativeModelLabel)).toEqual(ids);
    expect(ids.map((id) => formatStatusModelLabel(id, rows))).toEqual(ids);
  });
  // TRIUNE-FULL-AUDIT-6c298810483094
  it.skip.each([
    ["team.gpt-5-5", "team.gpt-5-5", "GPT-5.5"],
    ["gpt-5.6-luna", "team.gpt-5-6-luna", "GPT-5.6 Luna"],
    ["opus[1m]", "team.claude-opus-4-8[1m]", "Opus 4.8 (1M context)"],
    ["custom", "provider/custom-Model_v2", "Team model"],
  ])("uses the advertised label for %s without changing IDs", (id, model, displayName) => {
    const row = Object.freeze({ id, model, displayName, isDefault: true });
    expect(nativeModelLabel(row)).toBe(displayName);
    expect(defaultModelLabel([row])).toBe(`Default (${displayName})`);
    expect(compactModelTriggerLabel(defaultModelLabel([row]))).toBe(
      displayName.replace(" (1M context)", " 1M"),
    );
    expect(formatStatusModelLabel(model)).toBe(model);
    expect(formatStatusModelLabel(model, [row])).toBe(displayName);
    expect(formatStatusModelLabel(id, [row])).toBe(displayName);
    expect(row).toEqual({ id, model, displayName, isDefault: true });
  });

  // TRIUNE-FULL-AUDIT-726032d69028cc
  it.skip("condenses context capacity in the composer button label", () => {
    expect(compactModelTriggerLabel("Opus (1M context)")).toBe("Opus 1M");
    expect(compactModelTriggerLabel("Default (Opus (1M context))")).toBe("Opus 1M");
  });

  // TRIUNE-FULL-AUDIT-2b36b00ab066fb
  it.skip.each(["sonnet", "custom-id", "opus[1m]", "Unrecognized-ID"])(
    "does not rewrite %s when no display name is available",
    (id) => {
      expect(nativeModelLabel({ id })).toBe(id);
      expect(formatStatusModelLabel(id)).toBe(id);
      expect(compactModelTriggerLabel(id)).toBe(id);
    },
  );

  // TRIUNE-FULL-AUDIT-b124aebf071058
  it.skip("falls back to the provider model before an alias when the label is absent", () => {
    const row = { id: "alias", model: "provider/custom-Model_v2", isDefault: true };
    expect(nativeModelLabel(row)).toBe(row.model);
    expect(formatStatusModelLabel("alias", [row])).toBe(row.model);
    expect(defaultModelLabel([row])).toBe(`Default (${row.model})`);
  });

  // TRIUNE-FULL-AUDIT-9c8bd4d747dfb2
  it.skip("uses an alias's display name without guessing a version", () => {
    expect(nativeModelLabel({ id: "opus", displayName: "Opus" })).toBe("Opus");
  });

  // TRIUNE-FULL-AUDIT-837055e8c7f810
  it.skip.each(["team.gpt-6-astra", "gpt-6-astra"])(
    "keeps the transport id intact for %s",
    (model) => {
      const row = Object.freeze({ id: model, model, displayName: model, isDefault: true });
      expect(nativeModelLabel(row)).toBe(model);
      expect(defaultModelLabel([row])).toBe(`Default (${model})`);
      expect(formatStatusModelLabel(model, [row])).toBe(model);
      expect(row.model).toBe(model);
    },
  );

  // TRIUNE-FULL-AUDIT-8200d07cab4346
  it.skip("preserves a deliberate display name that contains a catalog namespace", () => {
    expect(
      nativeModelLabel({
        id: "gpt-6-astra",
        model: "team.gpt-6-astra",
        displayName: "team.gpt-6-astra (managed)",
      }),
    ).toBe("team.gpt-6-astra (managed)");
  });

  // TRIUNE-FULL-AUDIT-fbc08a14430da5
  it.skip.each(["team.gpt-6-astra", "gpt-6-astra"])(
    "formats provider-qualified Pi labels for %s without changing selection IDs",
    (displayName) => {
      const id = `triune-openai/${displayName}`;
      const row = Object.freeze({ id, model: id, displayName });
      expect(nativeModelLabel(row)).toBe(displayName);
      expect(formatStatusModelLabel(id, [row])).toBe(displayName);
      expect(row).toEqual({ id, model: id, displayName });
      expect(nativeModelLabel({ ...row, displayName: `${displayName} (team)` })).toBe(
        `${displayName} (team)`,
      );
    },
  );

  // TRIUNE-FULL-AUDIT-0822703e601efa
  it.skip("prefers an exact catalog ID over another row's provider model", () => {
    const rows = [
      { id: "alias", model: "selected-id", displayName: "Alias target" },
      { id: "selected-id", model: "provider/other", displayName: "Selected model" },
    ];
    expect(formatStatusModelLabel("selected-id", rows)).toBe("Selected model");
    expect(formatStatusModelLabel("provider/other", rows)).toBe("Selected model");
  });

  // TRIUNE-FULL-AUDIT-1f8c71e3077421
  it.skip("does not fold catalog prefixes or conflate context variants", () => {
    const rows = [{ id: "opus", model: "claude-opus-4-8", displayName: "Opus" }];
    expect(formatStatusModelLabel("team.claude-opus-4-8", rows)).toBe("team.claude-opus-4-8");
    expect(formatStatusModelLabel("claude-opus-4-8[1m]", rows)).toBe("claude-opus-4-8[1m]");
  });

  // TRIUNE-FULL-AUDIT-5aba1fd863f14f
  it.skip("replaces a raw status ID with its display name when metadata arrives", () => {
    const model = "gpt-5.6-luna";
    expect(formatStatusModelLabel(model)).toBe(model);
    expect(formatStatusModelLabel(model, [{ id: model, displayName: "GPT-5.6 Luna" }])).toBe(
      "GPT-5.6 Luna",
    );
  });

  // TRIUNE-FULL-AUDIT-fdfabc01cafced
  it.skip("names the exact model a row launches in its hover text", () => {
    expect(nativeModelTooltip({ id: "opus", model: "team.claude-opus-4-8[1m]" })).toBe(
      "team.claude-opus-4-8[1m]",
    );
    // A label that differs from the id only in case still gets the exact id.
    expect(nativeModelTooltip({ id: "GLM-5.3", displayName: "glm-5.3" })).toBe("GLM-5.3");
    const transport = "team.glm-5-3";
    expect(
      nativeModelTooltip({ id: transport, model: transport, displayName: transport }),
    ).toBeUndefined();
  });

  // TRIUNE-FULL-AUDIT-449746c0b6be6b
  it.skip.each([
    ["has no display name", { id: "glm-5.3" }],
    ["repeats its id as the label", { id: "glm-5.3", model: "glm-5.3", displayName: "glm-5.3" }],
    ["is the Fusion row", { id: "fusion", fusion: { combos: [], default: "fusion-a-sidekick-b" } }],
  ])("has no hover text when the row %s", (_case, row) => {
    expect(nativeModelTooltip(row)).toBeUndefined();
  });

  // TRIUNE-FULL-AUDIT-701e953929dad3
  it.skip("retains the unknown and unmarked default states", () => {
    expect(defaultModelLabel([{ id: "opus" }])).toBe("Default");
    expect(formatStatusModelLabel(null)).toBeNull();
    expect(formatStatusModelLabel("  ")).toBeNull();
  });
});

describe("effort labels", () => {
  // TRIUNE-FULL-AUDIT-b7e4b3d2b60ccd
  it.skip("normalizes effort independently of the model ID", () => {
    expect(normalizeEffortLabel("xhigh")).toBe("xHigh");
    expect(normalizeEffortLabel("XHIGH")).toBe("xHigh");
    expect(formatStatusEffortLabel("high")).toBe("High");
    expect(formatStatusEffortLabel(null)).toBeNull();
    expect(formatStatusEffortLabel("")).toBeNull();
  });

  // TRIUNE-FULL-AUDIT-841684aa063249
  it.skip("joins the unmodified model ID and effort", () => {
    expect(formatModelEffortStatusLabel("claude-opus-4-8[1m]", "xhigh")).toBe(
      "claude-opus-4-8[1m] xHigh",
    );
    expect(formatModelEffortStatusLabel("gpt-5.5", null)).toBe("gpt-5.5");
    expect(formatModelEffortStatusLabel(null, "high")).toBe("High");
    expect(formatModelEffortStatusLabel(null, null)).toBeNull();
  });

  // TRIUNE-FULL-AUDIT-d4fafb1f2c6505
  it.skip("joins the catalog display name and effort without exposing the wire ID", () => {
    const row = {
      id: "picker-alias",
      model: "provider/custom-Model_v2",
      displayName: "Team model",
    };
    expect(formatModelEffortStatusLabel(row.model, "xhigh", [row])).toBe("Team model xHigh");
  });
});
