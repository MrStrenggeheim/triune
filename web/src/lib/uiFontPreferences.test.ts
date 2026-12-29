// Modified for Triune.
import { afterEach, describe, expect, it, vi } from "vitest";
import { setEmbedScopeRoot } from "./host";
import {
  applyDesktopUiFontSize,
  applyStoredUiFontSize,
  applyUiFontFamily,
  readUiFontFamily,
  readUiFontSizePx,
  UI_FONT_FAMILY_DEFAULT,
  UI_FONT_SIZE_DEFAULT,
  UI_FONT_SIZE_MAX,
  UI_FONT_SIZE_MIN,
  UI_FONT_SIZE_MOBILE_DEFAULT,
  writeUiFontFamily,
  writeUiFontSizePx,
} from "./uiFontPreferences";

const STORAGE_KEY = "triune:ui-font-size";
const FAMILY_STORAGE_KEY = "triune:ui-font-family";

afterEach(() => {
  vi.unstubAllGlobals();
  localStorage.clear();
  setEmbedScopeRoot(null);
  document.documentElement.style.removeProperty("--desktop-ui-font-size");
  document.documentElement.style.removeProperty("--ui-font-family");
});

describe("uiFontPreferences", () => {
  // TRIUNE-FULL-AUDIT-7e36800ccd9994
  it.skip("returns the default when nothing is stored", () => {
    expect(readUiFontSizePx()).toBe(UI_FONT_SIZE_DEFAULT);
    expect(UI_FONT_SIZE_DEFAULT).toBe(13);
  });

  // TRIUNE-FULL-AUDIT-bdaf212f0e96e9
  it.skip("uses a 14px default on mobile without scaling explicit choices", () => {
    vi.stubGlobal("matchMedia", vi.fn().mockReturnValue({ matches: true }));
    expect(readUiFontSizePx()).toBe(UI_FONT_SIZE_MOBILE_DEFAULT);
    expect(UI_FONT_SIZE_MOBILE_DEFAULT).toBe(14);

    writeUiFontSizePx(12);
    expect(readUiFontSizePx()).toBe(12);
  });

  // TRIUNE-FULL-AUDIT-f5e1112f4633bb
  it.skip("round-trips a valid size", () => {
    writeUiFontSizePx(18);
    expect(readUiFontSizePx()).toBe(18);
  });

  // TRIUNE-FULL-AUDIT-e72b0ea6275f2c
  it.skip("clamps a stored value above the range", () => {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(99));
    expect(readUiFontSizePx()).toBe(UI_FONT_SIZE_MAX);
  });

  // TRIUNE-FULL-AUDIT-16ea08dd136c0d
  it.skip("clamps a stored value below the range", () => {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(4));
    expect(readUiFontSizePx()).toBe(UI_FONT_SIZE_MIN);
  });

  // TRIUNE-FULL-AUDIT-08ad4ef82a1cda
  it.skip("clamps out-of-range values on write", () => {
    writeUiFontSizePx(40);
    expect(readUiFontSizePx()).toBe(UI_FONT_SIZE_MAX);
    writeUiFontSizePx(2);
    expect(readUiFontSizePx()).toBe(UI_FONT_SIZE_MIN);
  });

  // TRIUNE-FULL-AUDIT-3a4e0189194196
  it.skip("falls back to the default on malformed JSON", () => {
    // Corrupt localStorage should not break app boot.
    localStorage.setItem(STORAGE_KEY, "}{not json");
    expect(readUiFontSizePx()).toBe(UI_FONT_SIZE_DEFAULT);
  });

  // TRIUNE-FULL-AUDIT-070c30297eceea
  it.skip("falls back to the default on a non-numeric value", () => {
    localStorage.setItem(STORAGE_KEY, JSON.stringify("large"));
    expect(readUiFontSizePx()).toBe(UI_FONT_SIZE_DEFAULT);
  });

  // TRIUNE-FULL-AUDIT-f764b6ab47e79c
  it.skip("applies the discrete desktop size on the document root", () => {
    applyDesktopUiFontSize(18);
    expect(document.documentElement.style.getPropertyValue("--desktop-ui-font-size")).toBe("18px");
  });

  // TRIUNE-FULL-AUDIT-7514f067fa8323
  it.skip("clamps before applying the desktop size", () => {
    applyDesktopUiFontSize(99);
    expect(document.documentElement.style.getPropertyValue("--desktop-ui-font-size")).toBe("18px");
  });

  // TRIUNE-FULL-AUDIT-edf5e8d5aa01aa
  it.skip("only applies an inline override when a saved choice exists", () => {
    applyDesktopUiFontSize(18);
    applyStoredUiFontSize();
    expect(document.documentElement.style.getPropertyValue("--desktop-ui-font-size")).toBe("");

    writeUiFontSizePx(12);
    applyStoredUiFontSize();
    expect(document.documentElement.style.getPropertyValue("--desktop-ui-font-size")).toBe("12px");
  });

  // TRIUNE-FULL-AUDIT-bd1781c59d2b47
  it.skip("applies onto the embed scope root when embedded, not the document root", () => {
    // Embedded, the scoped `.triune-app` redefines the font tokens locally, so
    // a value set on <html> is shadowed for the subtree — it must land on the
    // scope root instead.
    const scope = document.createElement("div");
    setEmbedScopeRoot(scope);
    applyDesktopUiFontSize(16);
    applyUiFontFamily("Comic Sans");
    expect(scope.style.getPropertyValue("--desktop-ui-font-size")).toBe("16px");
    expect(scope.style.getPropertyValue("--ui-font-family")).toBe("Comic Sans, var(--font-sans)");
    expect(document.documentElement.style.getPropertyValue("--desktop-ui-font-size")).toBe("");
    expect(document.documentElement.style.getPropertyValue("--ui-font-family")).toBe("");
  });
});

describe("uiFontPreferences — family", () => {
  // TRIUNE-FULL-AUDIT-239fb35fc2f478
  it.skip("returns the empty default when nothing is stored", () => {
    expect(readUiFontFamily()).toBe(UI_FONT_FAMILY_DEFAULT);
    expect(readUiFontFamily()).toBe("");
  });

  // TRIUNE-FULL-AUDIT-35341296aa11de
  it.skip("round-trips a valid family name", () => {
    writeUiFontFamily("Inter");
    expect(readUiFontFamily()).toBe("Inter");
    expect(localStorage.getItem(FAMILY_STORAGE_KEY)).toBe(JSON.stringify("Inter"));
  });

  // TRIUNE-FULL-AUDIT-916bdad83d891a
  it.skip("preserves spaces, commas and quotes in a font stack", () => {
    // A multi-family stack must survive normalization intact (the guard only
    // strips declaration-breaking chars, not the punctuation stacks rely on).
    writeUiFontFamily('"Times New Roman", serif');
    expect(readUiFontFamily()).toBe('"Times New Roman", serif');
  });

  // TRIUNE-FULL-AUDIT-1d275a584dff84
  it.skip("trims surrounding whitespace", () => {
    writeUiFontFamily("  Georgia  ");
    expect(readUiFontFamily()).toBe("Georgia");
  });

  // TRIUNE-FULL-AUDIT-12f1903eb0967f
  it.skip("clears the preference when written empty or whitespace-only", () => {
    writeUiFontFamily("Inter");
    expect(localStorage.getItem(FAMILY_STORAGE_KEY)).not.toBeNull();
    writeUiFontFamily("   ");
    // Empty input removes the key rather than storing a blank string.
    expect(localStorage.getItem(FAMILY_STORAGE_KEY)).toBeNull();
    expect(readUiFontFamily()).toBe("");
  });

  // TRIUNE-FULL-AUDIT-c7c8bce2cea8cc
  it.skip("strips characters that could break the CSS declaration", () => {
    // `;{}` and control chars can't be allowed to escape the custom-property
    // value; everything else about the name (here the leading font) is kept.
    writeUiFontFamily("Arial;}body{");
    expect(readUiFontFamily()).toBe("Arialbody");
  });

  // TRIUNE-FULL-AUDIT-e097cee8f695e7
  it.skip("falls back to the default on a value longer than the cap", () => {
    writeUiFontFamily("x".repeat(200));
    expect(readUiFontFamily()).toBe(UI_FONT_FAMILY_DEFAULT);
    expect(localStorage.getItem(FAMILY_STORAGE_KEY)).toBeNull();
  });

  // TRIUNE-FULL-AUDIT-b13c17ad68fa31
  it.skip("falls back to the default on malformed JSON", () => {
    // Corrupt localStorage should not break app boot.
    localStorage.setItem(FAMILY_STORAGE_KEY, "}{not json");
    expect(readUiFontFamily()).toBe(UI_FONT_FAMILY_DEFAULT);
  });

  // TRIUNE-FULL-AUDIT-90e95f1a86927b
  it.skip("falls back to the default on a non-string value", () => {
    localStorage.setItem(FAMILY_STORAGE_KEY, JSON.stringify(42));
    expect(readUiFontFamily()).toBe(UI_FONT_FAMILY_DEFAULT);
  });

  // TRIUNE-FULL-AUDIT-74dff7d7624a86
  it.skip("applies the family with the system stack appended as a fallback", () => {
    // The system stack is appended so an uninstalled/partial name degrades to
    // the app's default sans, not the browser's default serif.
    applyUiFontFamily("Inter");
    expect(document.documentElement.style.getPropertyValue("--ui-font-family")).toBe(
      "Inter, var(--font-sans)",
    );
  });

  // TRIUNE-FULL-AUDIT-e62e79a989ef52
  it.skip("removes the custom property when applied empty (System default)", () => {
    applyUiFontFamily("Inter");
    expect(document.documentElement.style.getPropertyValue("--ui-font-family")).toBe(
      "Inter, var(--font-sans)",
    );
    applyUiFontFamily("");
    // Removing the property lets the html rule fall back to var(--font-sans).
    expect(document.documentElement.style.getPropertyValue("--ui-font-family")).toBe("");
  });
});
