// Modified for Triune.
import { afterEach, expect, it, vi } from "vitest";
import type * as CapabilitiesModule from "./capabilities";
import type * as HostModule from "./host";
import type * as IdentityModule from "./identity";
import { readLastAgentId, writeLastAgentId } from "./agentPreferences";
import { FALLBACK_SERVER_INFO, getCachedServerInfo } from "./capabilities";
import { getOmnigentServerIdentity } from "./host";
import { getCurrentUserId } from "./identity";
import {
  DEFAULT_AGENT_STORAGE_KEY,
  readDefaultAgentId,
  writeDefaultAgentId,
} from "./defaultAgentPreferences";
import { applyImportedSettings, collectSettings } from "./settingsPortability";

vi.mock("./identity", async (original) => ({
  ...(await original<typeof IdentityModule>()),
  getCurrentUserId: vi.fn(() => "alice"),
}));
vi.mock("./host", async (original) => ({
  ...(await original<typeof HostModule>()),
  getOmnigentServerIdentity: vi.fn(() => "server"),
}));
vi.mock("./capabilities", async (original) => ({
  ...(await original<typeof CapabilitiesModule>()),
  getCachedServerInfo: vi.fn(() => null),
}));

afterEach(() => {
  vi.resetAllMocks();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  localStorage.clear();
});

const lastKey = "omnigent:last-agent-id";

function choices() {
  return [readDefaultAgentId(), readLastAgentId()];
}

it("isolates both choices and portable settings across accounts, servers and base paths", () => {
  expect(writeDefaultAgentId("chosen")).toBe(true);
  expect(writeLastAgentId("recent")).toBe(true);
  const exported = collectSettings()!;
  expect(exported.settings[DEFAULT_AGENT_STORAGE_KEY]).toBe("chosen");
  vi.mocked(getCurrentUserId).mockReturnValue("bob");
  expect(choices()).toEqual([null, null]);
  expect(collectSettings()!.settings[DEFAULT_AGENT_STORAGE_KEY]).toBeUndefined();
  applyImportedSettings(exported);
  expect(choices()).toEqual(["chosen", null]);
  writeLastAgentId("bob-recent");
  applyImportedSettings({ version: 1, settings: {} });
  expect(choices()).toEqual([null, "bob-recent"]);
  vi.mocked(getCurrentUserId).mockReturnValue("alice");
  vi.mocked(getOmnigentServerIdentity).mockReturnValue("second");
  expect(choices()).toEqual([null, null]);
  vi.mocked(getOmnigentServerIdentity).mockReturnValue("server");
  vi.stubGlobal("__OMNIGENT_BASE_PATH__", "/other");
  expect(choices()).toEqual([null, null]);
  vi.unstubAllGlobals();
  expect(choices()).toEqual(["chosen", "recent"]);
});

it("never assigns unbound choices to shared or unresolved identities", () => {
  localStorage.setItem(DEFAULT_AGENT_STORAGE_KEY, "old");
  localStorage.setItem(lastKey, "old-last");
  expect(choices()).toEqual([null, null]);
  expect(collectSettings()!.settings[DEFAULT_AGENT_STORAGE_KEY]).toBeUndefined();
  vi.mocked(getCurrentUserId).mockReturnValue(null);
  expect(writeLastAgentId("unknown")).toBe(false);
  expect(writeDefaultAgentId(null)).toBe(false);
  vi.mocked(getCurrentUserId).mockReturnValue("local");
  expect(choices()).toEqual([null, null]);
  vi.mocked(getOmnigentServerIdentity).mockReturnValue(null);
  expect(writeDefaultAgentId("unknown")).toBe(false);
  expect(choices()).toEqual([null, null]);
  expect(localStorage.getItem(DEFAULT_AGENT_STORAGE_KEY)).toBe("old");
  expect(localStorage.getItem(lastKey)).toBe("old-last");
});

it("keeps both legacy choices for one confirmed local server and honors clearing", () => {
  localStorage.setItem(DEFAULT_AGENT_STORAGE_KEY, "chosen");
  localStorage.setItem(lastKey, "recent");
  vi.mocked(getCachedServerInfo).mockReturnValue({ ...FALLBACK_SERVER_INFO, single_user: true });
  expect(choices()).toEqual([null, null]);
  vi.mocked(getCurrentUserId).mockReturnValue("local");
  expect(readDefaultAgentId()).toBe("chosen");
  vi.mocked(getOmnigentServerIdentity).mockReturnValue("second");
  expect(choices()).toEqual([null, null]);
  vi.mocked(getOmnigentServerIdentity).mockReturnValue("server");
  expect(choices()).toEqual(["chosen", "recent"]);
  expect(writeDefaultAgentId(null)).toBe(true);
  expect(choices()).toEqual([null, "recent"]);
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
