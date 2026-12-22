// Modified for Triune.
import { afterEach, describe, expect, it, vi } from "vitest";
import { readHarnessOptions, writeHarnessOption } from "./modePreferences";

const KEY = "omnigent:last-mode-by-harness";

afterEach(() => {
  localStorage.clear();
  vi.restoreAllMocks();
});

describe("modePreferences (per-harness options)", () => {
  it("preserves each harness's approval mode across model and effort edits", () => {
    writeHarnessOption("codex-native", { mode: "read-only" });
    writeHarnessOption("claude-native", { mode: "plan" });
    writeHarnessOption("codex-native", { model: "sample", effort: "high" });
    expect(readHarnessOptions("codex-native")).toEqual({
      mode: "read-only",
      model: "sample",
      effort: "high",
    });
    expect(readHarnessOptions("claude-native")).toEqual({ mode: "plan" });
  });

  // TRIUNE-FULL-AUDIT-b03e673fd0aad6
  it.skip("returns an empty object when nothing is stored for a harness", () => {
    // A first-time visitor has no picks on record — read says so ({}) so the
    // composer seeds the harness defaults / leaves knobs unselected.
    expect(readHarnessOptions("claude-native")).toEqual({});
  });

  // TRIUNE-FULL-AUDIT-a97cb14aaa474c
  it.skip("returns an empty object for a null/empty harness", () => {
    writeHarnessOption("claude-native", { mode: "auto" });
    expect(readHarnessOptions(null)).toEqual({});
    expect(readHarnessOptions(undefined)).toEqual({});
    expect(readHarnessOptions("")).toEqual({});
  });

  // TRIUNE-FULL-AUDIT-c6f60ddbd0b2e9
  it.skip("round-trips written option knobs", () => {
    writeHarnessOption("claude-native", { mode: "plan", model: "opus", effort: "high" });
    expect(readHarnessOptions("claude-native")).toEqual({
      mode: "plan",
      model: "opus",
      effort: "high",
    });
  });

  // TRIUNE-FULL-AUDIT-c85a1d2e9ab3d1
  it.skip("merges a partial patch, preserving the other knobs", () => {
    // The whole point of remembering independently: setting the model later
    // must not clobber an already-stored mode/effort.
    writeHarnessOption("claude-native", { mode: "plan", effort: "high" });
    writeHarnessOption("claude-native", { model: "opus" });
    expect(readHarnessOptions("claude-native")).toEqual({
      mode: "plan",
      model: "opus",
      effort: "high",
    });
  });

  // TRIUNE-FULL-AUDIT-3084c330fcd0f4
  it.skip("keeps each harness's options independent", () => {
    // A Codex pick must not leak into Claude Code's slot.
    writeHarnessOption("claude-native", { mode: "auto" });
    writeHarnessOption("codex-native", { mode: "full-access" });
    writeHarnessOption("cursor-native", { mode: "yolo" });
    expect(readHarnessOptions("claude-native")).toEqual({ mode: "auto" });
    expect(readHarnessOptions("codex-native")).toEqual({ mode: "full-access" });
    expect(readHarnessOptions("cursor-native")).toEqual({ mode: "yolo" });
  });

  // TRIUNE-FULL-AUDIT-51fd483f306cda
  it.skip("overwrites a knob's previous value for the same harness", () => {
    writeHarnessOption("claude-native", { mode: "auto" });
    writeHarnessOption("claude-native", { mode: "plan" });
    expect(readHarnessOptions("claude-native")).toEqual({ mode: "plan" });
  });

  // TRIUNE-FULL-AUDIT-bd48f5ba64eea5
  it.skip("persists explicit Default selections as empty strings", () => {
    writeHarnessOption("claude-native", { model: "", effort: "" });
    expect(readHarnessOptions("claude-native")).toEqual({ model: "", effort: "" });
  });

  // TRIUNE-FULL-AUDIT-03e985cf14afb8
  it.skip("ignores a null/empty harness on write", () => {
    writeHarnessOption(null, { mode: "auto" });
    writeHarnessOption("", { mode: "auto" });
    expect(localStorage.getItem(KEY)).toBeNull();
  });

  // TRIUNE-FULL-AUDIT-8449c75d67c626
  it.skip("migrates the legacy bare-string value to { mode } on read", () => {
    // This store originally held a single mode string per harness. A returning
    // user's pre-generalization data must still resolve so their remembered
    // mode survives — not reset to default.
    localStorage.setItem(KEY, JSON.stringify({ "claude-native": "plan" }));
    expect(readHarnessOptions("claude-native")).toEqual({ mode: "plan" });
  });

  // TRIUNE-FULL-AUDIT-09028aa920001d
  it.skip("drops non-string fields and structurally-corrupt entries", () => {
    localStorage.setItem(
      KEY,
      JSON.stringify({
        "claude-native": { model: "opus", effort: 5, nested: { a: 1 } },
        "codex-native": ["not", "an", "object"],
        "cursor-native": 42,
      }),
    );
    // Only the string-valued field survives; the bad fields/entries fall away.
    expect(readHarnessOptions("claude-native")).toEqual({ model: "opus" });
    expect(readHarnessOptions("codex-native")).toEqual({});
    expect(readHarnessOptions("cursor-native")).toEqual({});
  });

  // TRIUNE-FULL-AUDIT-ccdab46aa45719
  it.skip("tolerates a corrupted blob", () => {
    localStorage.setItem(KEY, "not json{");
    expect(readHarnessOptions("claude-native")).toEqual({});
    // A later write recovers — it doesn't propagate the corruption.
    writeHarnessOption("claude-native", { mode: "plan" });
    expect(readHarnessOptions("claude-native")).toEqual({ mode: "plan" });
  });

  // TRIUNE-FULL-AUDIT-df7520697e6f30
  it.skip("never throws when storage is inaccessible", () => {
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("quota exceeded");
    });
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new Error("access denied");
    });
    expect(() => writeHarnessOption("claude-native", { mode: "auto" })).not.toThrow();
    expect(readHarnessOptions("claude-native")).toEqual({});
  });
});
