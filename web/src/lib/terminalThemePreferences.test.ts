// Modified for Triune.
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  normalizeTerminalThemeMode,
  readTerminalThemeMode,
  resolveTerminalIsDark,
  subscribeTerminalTheme,
  TERMINAL_THEME_DEFAULT,
  writeTerminalThemeMode,
} from "./terminalThemePreferences";

const STORAGE_KEY = "triune:terminal-theme";

afterEach(() => {
  localStorage.clear();
});

describe("terminalThemePreferences — read/write", () => {
  // TRIUNE-FULL-AUDIT-942c07c482a381
  it.skip("returns auto when nothing is stored", () => {
    expect(readTerminalThemeMode()).toBe(TERMINAL_THEME_DEFAULT);
    expect(localStorage.getItem(STORAGE_KEY)).toBeNull();
  });

  // TRIUNE-FULL-AUDIT-94d693ceb70c15
  it.skip("stores raw light and dark strings", () => {
    writeTerminalThemeMode("light");
    expect(readTerminalThemeMode()).toBe("light");
    expect(localStorage.getItem(STORAGE_KEY)).toBe("light");

    writeTerminalThemeMode("dark");
    expect(readTerminalThemeMode()).toBe("dark");
    expect(localStorage.getItem(STORAGE_KEY)).toBe("dark");
  });

  // TRIUNE-FULL-AUDIT-36da2309acc884
  it.skip("removes the key when written auto", () => {
    writeTerminalThemeMode("dark");
    expect(localStorage.getItem(STORAGE_KEY)).not.toBeNull();
    writeTerminalThemeMode("auto");
    expect(localStorage.getItem(STORAGE_KEY)).toBeNull();
    expect(readTerminalThemeMode()).toBe("auto");
  });
});

describe("normalizeTerminalThemeMode", () => {
  // TRIUNE-FULL-AUDIT-80e1a013023718
  it.skip("passes through valid modes", () => {
    expect(normalizeTerminalThemeMode("auto")).toBe("auto");
    expect(normalizeTerminalThemeMode("light")).toBe("light");
    expect(normalizeTerminalThemeMode("dark")).toBe("dark");
  });

  // TRIUNE-FULL-AUDIT-6fe3836cdbe9f0
  it.skip("maps unknown, null, and garbage to auto", () => {
    expect(normalizeTerminalThemeMode("system")).toBe("auto");
    expect(normalizeTerminalThemeMode("bogus")).toBe("auto");
    expect(normalizeTerminalThemeMode(null)).toBe("auto");
    expect(normalizeTerminalThemeMode(undefined)).toBe("auto");
  });
});

describe("resolveTerminalIsDark", () => {
  // TRIUNE-FULL-AUDIT-e4e8658ae8f017
  it.skip("follows the app when mode is auto", () => {
    expect(resolveTerminalIsDark("auto", true)).toBe(true);
    expect(resolveTerminalIsDark("auto", false)).toBe(false);
  });

  // TRIUNE-FULL-AUDIT-9aa7c96d253a45
  it.skip("pins light regardless of app theme", () => {
    expect(resolveTerminalIsDark("light", true)).toBe(false);
    expect(resolveTerminalIsDark("light", false)).toBe(false);
  });

  // TRIUNE-FULL-AUDIT-c754ce95be6c76
  it.skip("pins dark regardless of app theme", () => {
    expect(resolveTerminalIsDark("dark", true)).toBe(true);
    expect(resolveTerminalIsDark("dark", false)).toBe(true);
  });
});

describe("terminalThemePreferences — pub/sub", () => {
  // TRIUNE-FULL-AUDIT-51b6261e4f9aeb
  it.skip("notifies subscribers with the written mode", () => {
    const cb = vi.fn();
    const unsubscribe = subscribeTerminalTheme(cb);

    writeTerminalThemeMode("dark");
    expect(cb).toHaveBeenCalledWith("dark");

    unsubscribe();
  });

  // TRIUNE-FULL-AUDIT-3dbff970f83ecb
  it.skip("stops notifying after unsubscribe", () => {
    const cb = vi.fn();
    const unsubscribe = subscribeTerminalTheme(cb);
    unsubscribe();

    writeTerminalThemeMode("light");
    expect(cb).not.toHaveBeenCalled();
  });
});
