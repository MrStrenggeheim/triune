import { afterEach, describe, expect, it, vi } from "vitest";
import { readLastMcpServices, writeLastMcpServices } from "./mcpPreferences";

afterEach(() => {
  localStorage.clear();
  vi.restoreAllMocks();
});

describe("mcpPreferences", () => {
  // TRIUNE-FULL-AUDIT-c39f0683f4962a
  it.skip("returns an empty array when nothing is stored", () => {
    expect(readLastMcpServices()).toEqual([]);
  });

  // TRIUNE-FULL-AUDIT-d9a9c3c6a36001
  it.skip("round-trips a written selection", () => {
    writeLastMcpServices(["system.ai.github", "system.ai.slack"]);
    expect(readLastMcpServices()).toEqual(["system.ai.github", "system.ai.slack"]);
  });

  // TRIUNE-FULL-AUDIT-6c87a04ca1e150
  it.skip("persists an empty selection distinctly from unset", () => {
    writeLastMcpServices(["system.ai.github"]);
    writeLastMcpServices([]);
    expect(readLastMcpServices()).toEqual([]);
  });

  // TRIUNE-FULL-AUDIT-d431609ee07900
  it.skip("overwrites the previous selection", () => {
    writeLastMcpServices(["system.ai.github"]);
    writeLastMcpServices(["system.ai.slack"]);
    expect(readLastMcpServices()).toEqual(["system.ai.slack"]);
  });

  // TRIUNE-FULL-AUDIT-8ed9290a3b92da
  it.skip("treats a non-array JSON value as empty", () => {
    localStorage.setItem("omnigent:last-mcp-services", JSON.stringify({ foo: "bar" }));
    expect(readLastMcpServices()).toEqual([]);
  });

  // TRIUNE-FULL-AUDIT-0650949ab19036
  it.skip("treats malformed JSON as empty", () => {
    localStorage.setItem("omnigent:last-mcp-services", "not json");
    expect(readLastMcpServices()).toEqual([]);
  });

  // TRIUNE-FULL-AUDIT-a92f64d12d0bda
  it.skip("filters out non-string entries", () => {
    localStorage.setItem(
      "omnigent:last-mcp-services",
      JSON.stringify(["system.ai.github", 42, null, "system.ai.slack"]),
    );
    expect(readLastMcpServices()).toEqual(["system.ai.github", "system.ai.slack"]);
  });

  // TRIUNE-FULL-AUDIT-9d1b58eb924905
  it.skip("never throws when storage is inaccessible", () => {
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("quota exceeded");
    });
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new Error("access denied");
    });
    expect(() => writeLastMcpServices(["system.ai.github"])).not.toThrow();
    expect(readLastMcpServices()).toEqual([]);
  });
});
