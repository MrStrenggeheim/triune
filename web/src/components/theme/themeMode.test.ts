// Modified for Triune.
import { describe, expect, it } from "vitest";
import {
  isThemeMode,
  nextThemeMode,
  normalizeResolvedTheme,
  normalizeThemeMode,
  themeModes,
} from "./themeMode";

describe("theme mode helpers", () => {
  // TRIUNE-FULL-AUDIT-abad5b367a586a
  it.skip("recognizes the supported selectable theme modes", () => {
    expect(themeModes).toEqual(["light", "dark", "system"]);
    expect(isThemeMode("light")).toBe(true);
    expect(isThemeMode("dark")).toBe(true);
    expect(isThemeMode("system")).toBe(true);
    expect(isThemeMode("sepia")).toBe(false);
    expect(isThemeMode(undefined)).toBe(false);
  });

  // TRIUNE-FULL-AUDIT-4cb25ec05d2a12
  it.skip("normalizes missing or unknown stored theme values to system", () => {
    expect(normalizeThemeMode("light")).toBe("light");
    expect(normalizeThemeMode("dark")).toBe("dark");
    expect(normalizeThemeMode("system")).toBe("system");
    expect(normalizeThemeMode("sepia")).toBe("system");
    expect(normalizeThemeMode(undefined)).toBe("system");
  });

  // TRIUNE-FULL-AUDIT-6bdea241b02b45
  it.skip("normalizes resolved theme values to the light/dark rendering modes", () => {
    expect(normalizeResolvedTheme("dark")).toBe("dark");
    expect(normalizeResolvedTheme("light")).toBe("light");
    expect(normalizeResolvedTheme("system")).toBe("light");
    expect(normalizeResolvedTheme(undefined)).toBe("light");
  });

  // TRIUNE-FULL-AUDIT-7588f0527a6d1c
  it.skip("cycles system → dark → light → system without a system theme", () => {
    expect(nextThemeMode("system")).toBe("dark");
    expect(nextThemeMode("dark")).toBe("light");
    expect(nextThemeMode("light")).toBe("system");
  });

  // TRIUNE-FULL-AUDIT-7841b376c2cbbb
  it.skip("skips redundant transition when the system theme matches the next mode", () => {
    expect(nextThemeMode("system", "dark")).toBe("light");
    // Explicit dark on a light system would render light identically, so the
    // light hop is skipped straight to system.
    expect(nextThemeMode("dark", "light")).toBe("system");
  });

  // TRIUNE-FULL-AUDIT-37eec6cebb7976
  it.skip("does not skip when the system theme differs from the next mode", () => {
    expect(nextThemeMode("system", "light")).toBe("dark");
    expect(nextThemeMode("dark", "dark")).toBe("light");
    expect(nextThemeMode("light", "light")).toBe("system");
  });
});
