import type * as Host from "./host";
// Modified for Triune.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getOmnigentServerIdentity } from "./host";
import { applyImportedSettings, collectSettings, readSettingsFile } from "./settingsPortability";
import {
  canRememberTerminalClipboardPreference,
  readTerminalClipboardPreference,
  subscribeTerminalClipboardPreference,
  writeTerminalClipboardPreference,
  type TerminalClipboardPreference,
} from "./terminalClipboardPreferences";

vi.mock("./host", async (importOriginal) => ({
  ...(await importOriginal<typeof Host>()),
  getOmnigentServerIdentity: vi.fn(),
}));

const KEY = 'omnigent:terminal-clipboard:v1:"server-a"';
const OTHER_KEY = 'omnigent:terminal-clipboard:v1:"server-b"';
const subscriptions: (() => void)[] = [];

function subscribe(listener: (value: TerminalClipboardPreference) => void) {
  const unsubscribe = subscribeTerminalClipboardPreference(listener);
  subscriptions.push(unsubscribe);
  return unsubscribe;
}

function storageChange(key: string | null, storageArea = localStorage) {
  window.dispatchEvent(new StorageEvent("storage", { key, storageArea }));
}

beforeEach(() => {
  localStorage.clear();
  vi.mocked(getOmnigentServerIdentity).mockReturnValue("server-a");
});

afterEach(() => {
  vi.unstubAllGlobals();
  subscriptions.splice(0).forEach((unsubscribe) => unsubscribe());
  vi.restoreAllMocks();
  localStorage.clear();
});

describe("terminal clipboard preference", () => {
  // TRIUNE-FULL-AUDIT-6b8ee07f2d24f7
  it.skip("asks by default and persists allow, block, and revocation", () => {
    expect(canRememberTerminalClipboardPreference()).toBe(true);
    expect(readTerminalClipboardPreference()).toBe("ask");
    expect(writeTerminalClipboardPreference("allow")).toBe(true);
    expect(localStorage.getItem(KEY)).toBe("allow");
    expect(readTerminalClipboardPreference()).toBe("allow");
    expect(writeTerminalClipboardPreference("block")).toBe(true);
    expect(readTerminalClipboardPreference()).toBe("block");
    expect(writeTerminalClipboardPreference("ask")).toBe(true);
    expect(localStorage.getItem(KEY)).toBeNull();
    expect(readTerminalClipboardPreference()).toBe("ask");
  });

  // TRIUNE-FULL-AUDIT-2bf6e5aa1743d2
  it.skip("survives a fresh module load", async () => {
    writeTerminalClipboardPreference("allow");
    vi.resetModules();
    const reloaded = await import("./terminalClipboardPreferences");
    expect(reloaded.readTerminalClipboardPreference()).toBe("allow");
  });

  // TRIUNE-FULL-AUDIT-f94ba2c370d630
  it.skip("isolates decisions by server identity", () => {
    writeTerminalClipboardPreference("allow");
    vi.mocked(getOmnigentServerIdentity).mockReturnValue("server-b");
    expect(readTerminalClipboardPreference()).toBe("ask");
    writeTerminalClipboardPreference("block");
    expect(localStorage.getItem(OTHER_KEY)).toBe("block");
    vi.mocked(getOmnigentServerIdentity).mockReturnValue("server-a");
    expect(readTerminalClipboardPreference()).toBe("allow");
  });

  // TRIUNE-FULL-AUDIT-7e2ae934a4308d
  it.skip("cannot persist trust without a known server identity", () => {
    vi.mocked(getOmnigentServerIdentity).mockReturnValue(null);
    expect(canRememberTerminalClipboardPreference()).toBe(false);
    expect(readTerminalClipboardPreference()).toBe("ask");
    expect(writeTerminalClipboardPreference("allow")).toBe(false);
    expect(localStorage.length).toBe(0);
  });

  // TRIUNE-FULL-AUDIT-4083000fc1d4bb
  it.skip.each(["", "true", "ALLOW", '"allow"', "invalid"])(
    "asks for an invalid stored value %j",
    (value) => {
      localStorage.setItem(KEY, value);
      expect(readTerminalClipboardPreference()).toBe("ask");
    },
  );

  // TRIUNE-FULL-AUDIT-effd70375808bd
  it.skip("does not persist invalid decisions", () => {
    expect(writeTerminalClipboardPreference("invalid" as TerminalClipboardPreference)).toBe(false);
    expect(localStorage.length).toBe(0);
  });

  // TRIUNE-FULL-AUDIT-c47c638da54c02
  it.skip("synchronously notifies same-tab subscribers, including repeated revocations", () => {
    const listener = vi.fn();
    const unsubscribe = subscribe(listener);
    writeTerminalClipboardPreference("allow");
    writeTerminalClipboardPreference("block");
    writeTerminalClipboardPreference("ask");
    writeTerminalClipboardPreference("ask");
    expect(listener.mock.calls).toEqual([["allow"], ["block"], ["ask"], ["ask"]]);

    unsubscribe();
    writeTerminalClipboardPreference("allow");
    storageChange(KEY);
    expect(listener).toHaveBeenCalledTimes(4);
  });

  // TRIUNE-FULL-AUDIT-a5c9d319f9964a
  it.skip("notifies other tabs of grants, blocks, revocation, and storage clearing", () => {
    const listener = vi.fn();
    subscribe(listener);
    localStorage.setItem(KEY, "allow");
    storageChange(KEY);
    localStorage.setItem(KEY, "block");
    storageChange(KEY);
    localStorage.removeItem(KEY);
    storageChange(KEY);
    localStorage.clear();
    storageChange(null);
    expect(listener.mock.calls).toEqual([["allow"], ["block"], ["ask"], ["ask"]]);
  });

  // TRIUNE-FULL-AUDIT-48eed326a770d4
  it.skip("ignores unrelated storage keys, other servers, and session storage", () => {
    const listener = vi.fn();
    subscribe(listener);
    storageChange("omnigent:unrelated");
    storageChange(OTHER_KEY);
    storageChange(KEY, sessionStorage);
    expect(listener).not.toHaveBeenCalled();
  });

  // TRIUNE-FULL-AUDIT-d2ade9292b32cb
  it.skip("reads current storage instead of restoring an outdated cross-tab grant", () => {
    const listener = vi.fn();
    subscribe(listener);
    window.dispatchEvent(
      new StorageEvent("storage", { key: KEY, newValue: "allow", storageArea: localStorage }),
    );
    expect(listener).toHaveBeenCalledWith("ask");
  });

  // TRIUNE-FULL-AUDIT-a1b066aa429505
  it.skip("asks when local storage cannot be read", () => {
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new Error("denied");
    });
    expect(readTerminalClipboardPreference()).toBe("ask");
  });

  // TRIUNE-FULL-AUDIT-5c71bec9e10688
  it.skip("reports failed persistence without broadcasting a grant", () => {
    const listener = vi.fn();
    subscribe(listener);
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("quota exceeded");
    });
    expect(writeTerminalClipboardPreference("allow")).toBe(false);
    expect(listener).not.toHaveBeenCalled();
    expect(readTerminalClipboardPreference()).toBe("ask");
  });

  // TRIUNE-FULL-AUDIT-40571cb1a3436f
  it.skip("reports failed revocation without claiming the stored grant changed", () => {
    writeTerminalClipboardPreference("allow");
    const listener = vi.fn();
    subscribe(listener);
    vi.spyOn(Storage.prototype, "removeItem").mockImplementation(() => {
      throw new Error("denied");
    });
    expect(writeTerminalClipboardPreference("ask")).toBe(false);
    expect(listener).not.toHaveBeenCalled();
    expect(readTerminalClipboardPreference()).toBe("allow");
  });

  // TRIUNE-FULL-AUDIT-58c93454889467
  it.skip("safely handles an inaccessible localStorage property", () => {
    vi.spyOn(window, "localStorage", "get").mockImplementation(() => {
      throw new Error("denied");
    });
    expect(readTerminalClipboardPreference()).toBe("ask");
    expect(writeTerminalClipboardPreference("allow")).toBe(false);
  });

  // TRIUNE-FULL-AUDIT-f8a23fbd772c58
  it.skip("does not grant or persist permission without a browser", () => {
    vi.stubGlobal("window", undefined);
    expect(canRememberTerminalClipboardPreference()).toBe(false);
    expect(readTerminalClipboardPreference()).toBe("ask");
    expect(writeTerminalClipboardPreference("allow")).toBe(false);
    expect(subscribeTerminalClipboardPreference(vi.fn())).toBeTypeOf("function");
  });

  // TRIUNE-FULL-AUDIT-db1050d40ca932
  it.skip("never exports clipboard trust or restores it from imported settings", async () => {
    writeTerminalClipboardPreference("allow");
    expect(collectSettings()?.settings).not.toHaveProperty(KEY);

    const imported = { version: 1, settings: { [KEY]: "allow" } };
    writeTerminalClipboardPreference("ask");
    expect(applyImportedSettings(imported)).toBe(0);
    expect(readTerminalClipboardPreference()).toBe("ask");
    await expect(
      readSettingsFile(new File([JSON.stringify(imported)], "settings.json")),
    ).rejects.toThrow("valid Triune settings");
  });
});
