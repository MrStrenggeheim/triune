// Modified for Triune.
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_FILES_PANEL_PREFERENCES,
  readFilesPanelPreferences,
  subscribeFilesPanelPreferences,
  writeFilesPanelPreferences,
} from "./filesPanelPreferences";

const STORAGE_KEY = "triune:files-panel-preferences";

afterEach(() => {
  localStorage.clear();
});

describe("filesPanelPreferences", () => {
  // TRIUNE-FULL-AUDIT-5411d3f4124e1b
  it.skip("defaults the sort order when nothing is stored", () => {
    expect(readFilesPanelPreferences()).toEqual(DEFAULT_FILES_PANEL_PREFERENCES);
    expect(DEFAULT_FILES_PANEL_PREFERENCES.sort).toBe("alpha");
    expect(DEFAULT_FILES_PANEL_PREFERENCES.showAgentChanges).toBe(false);
  });

  // TRIUNE-FULL-AUDIT-9f9ed12e7df8f3
  it.skip.each(["recent", "size", "type", "alpha"] as const)(
    "retains an explicitly saved sort: %s",
    (sort) => {
      writeFilesPanelPreferences({ sort });
      expect(readFilesPanelPreferences()).toEqual({ sort, showAgentChanges: false });
    },
  );

  // TRIUNE-FULL-AUDIT-45343f19b218dd
  it.skip("falls back to defaults on malformed JSON", () => {
    // A non-JSON string must not throw; read swallows the parse error so a
    // corrupt entry can't break the panel.
    localStorage.setItem(STORAGE_KEY, "}{not json");
    expect(readFilesPanelPreferences()).toEqual(DEFAULT_FILES_PANEL_PREFERENCES);
  });

  // TRIUNE-FULL-AUDIT-54513dc1b3aad5
  it.skip("falls back to defaults when the stored value is not an object", () => {
    // Valid JSON but the wrong shape (an array) must be rejected wholesale.
    localStorage.setItem(STORAGE_KEY, JSON.stringify([true]));
    expect(readFilesPanelPreferences()).toEqual(DEFAULT_FILES_PANEL_PREFERENCES);
  });

  // TRIUNE-FULL-AUDIT-bb67f8407ae294
  it.skip("defaults sort when the stored value is invalid", () => {
    localStorage.setItem(STORAGE_KEY, JSON.stringify({ sort: "bogus" }));
    expect(readFilesPanelPreferences()).toEqual({ sort: "alpha", showAgentChanges: false });
  });

  // TRIUNE-FULL-AUDIT-e9551795254880
  it.skip("preserves the toggle when an older caller writes only sort", () => {
    writeFilesPanelPreferences({ showAgentChanges: true });
    writeFilesPanelPreferences({ sort: "alpha" });
    expect(readFilesPanelPreferences()).toEqual({ sort: "alpha", showAgentChanges: true });
    writeFilesPanelPreferences({ showAgentChanges: false });
    expect(readFilesPanelPreferences()).toEqual({ sort: "alpha", showAgentChanges: false });
  });

  // TRIUNE-FULL-AUDIT-a466e0e6a2a67e
  it.skip.each([undefined, "true", 1, null])(
    "defaults an invalid toggle: %s",
    (showAgentChanges) => {
      localStorage.setItem(STORAGE_KEY, JSON.stringify({ sort: "size", showAgentChanges }));
      expect(readFilesPanelPreferences()).toEqual({ sort: "size", showAgentChanges: false });
    },
  );

  // TRIUNE-FULL-AUDIT-c0852ea1ef9759
  it.skip("notifies subscribers for local writes and cross-tab changes, then unsubscribes", () => {
    const changed = vi.fn();
    const unsubscribe = subscribeFilesPanelPreferences(changed);
    writeFilesPanelPreferences({ showAgentChanges: true });
    expect(changed).toHaveBeenCalledTimes(1);
    window.dispatchEvent(new StorageEvent("storage", { key: "unrelated" }));
    expect(changed).toHaveBeenCalledTimes(1);
    window.dispatchEvent(new StorageEvent("storage", { key: STORAGE_KEY }));
    window.dispatchEvent(new StorageEvent("storage", { key: null }));
    expect(changed).toHaveBeenCalledTimes(3);
    unsubscribe();
    writeFilesPanelPreferences({ sort: "type" });
    window.dispatchEvent(new StorageEvent("storage", { key: STORAGE_KEY }));
    expect(changed).toHaveBeenCalledTimes(3);
  });
});
