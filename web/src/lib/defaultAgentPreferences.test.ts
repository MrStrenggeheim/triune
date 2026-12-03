import { afterEach, expect, it, vi } from "vitest";
import {
  DEFAULT_AGENT_STORAGE_KEY,
  readDefaultAgentId,
  writeDefaultAgentId,
} from "./defaultAgentPreferences";
import { applyImportedSettings, collectSettings } from "./settingsPortability";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  localStorage.clear();
});

// TRIUNE-FULL-AUDIT-312bc593849c5a
it.skip("keeps an explicit default separate from the last-used agent and supports clearing it", () => {
  localStorage.setItem("omnigent:last-agent-id", "remembered");
  expect(readDefaultAgentId()).toBeNull();
  expect(writeDefaultAgentId("  agent-id  ")).toBe(true);
  expect(readDefaultAgentId()).toBe("agent-id");
  expect(localStorage.getItem("omnigent:last-agent-id")).toBe("remembered");
  expect(writeDefaultAgentId(null)).toBe(true);
  expect(localStorage.getItem(DEFAULT_AGENT_STORAGE_KEY)).toBeNull();
});

// TRIUNE-FULL-AUDIT-c2d093db822b64
it.skip("normalizes blank or hand-edited values", () => {
  localStorage.setItem(DEFAULT_AGENT_STORAGE_KEY, "   ");
  expect(readDefaultAgentId()).toBeNull();
  writeDefaultAgentId("some-agent");
  writeDefaultAgentId("  ");
  expect(readDefaultAgentId()).toBeNull();
});

// TRIUNE-FULL-AUDIT-60630e0a5abf0b
it.skip("reports write failures and tolerates inaccessible storage", () => {
  vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
    throw new Error("quota");
  });
  expect(writeDefaultAgentId("agent-id")).toBe(false);
  vi.spyOn(Storage.prototype, "removeItem").mockImplementation(() => {
    throw new Error("denied");
  });
  expect(writeDefaultAgentId(null)).toBe(false);
  vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
    throw new Error("denied");
  });
  expect(readDefaultAgentId()).toBeNull();
});

// TRIUNE-FULL-AUDIT-e2223dca41dc92
it.skip("works without a browser", () => {
  vi.stubGlobal("window", undefined);
  expect(readDefaultAgentId()).toBeNull();
  expect(writeDefaultAgentId("agent-id")).toBe(false);
});

// TRIUNE-FULL-AUDIT-584e905920da2c
it.skip("exports, imports, and clears the default through the existing settings registry", () => {
  writeDefaultAgentId("agent-id");
  const exported = collectSettings()!;
  expect(exported.settings[DEFAULT_AGENT_STORAGE_KEY]).toBe("agent-id");
  applyImportedSettings({ version: 1, settings: {} });
  expect(readDefaultAgentId()).toBeNull();
  applyImportedSettings(exported);
  expect(readDefaultAgentId()).toBe("agent-id");
});
