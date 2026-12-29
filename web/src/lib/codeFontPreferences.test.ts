// Modified for Triune.
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CODE_FONT_FAMILY_DEFAULT,
  CODE_FONT_FAMILY_FALLBACK,
  CODE_FONT_SIZE_DEFAULT,
  CODE_FONT_SIZE_MAX,
  CODE_FONT_SIZE_MIN,
  CODE_FONT_WEIGHT_DEFAULT,
  CODE_FONT_WEIGHT_HEAVIER,
  CODE_FONT_WEIGHT_NORMAL,
  codeFontFamilyForEditor,
  readCodeFont,
  readCodeFontFamily,
  readCodeFontSizePx,
  readCodeFontWeight,
  subscribeCodeFont,
  writeCodeFontFamily,
  writeCodeFontSizePx,
  writeCodeFontWeight,
} from "./codeFontPreferences";

const SIZE_STORAGE_KEY = "triune:code-font-size";
const FAMILY_STORAGE_KEY = "triune:code-font-family";
const WEIGHT_STORAGE_KEY = "triune:code-font-weight";

afterEach(() => {
  localStorage.clear();
});

describe("codeFontPreferences — size", () => {
  // TRIUNE-FULL-AUDIT-7c74e6cea9a0e0
  it.skip("returns the default when nothing is stored", () => {
    expect(readCodeFontSizePx()).toBe(CODE_FONT_SIZE_DEFAULT);
  });

  // TRIUNE-FULL-AUDIT-b5069f6fdf4d38
  it.skip("round-trips a valid size", () => {
    writeCodeFontSizePx(18);
    expect(readCodeFontSizePx()).toBe(18);
  });

  // TRIUNE-FULL-AUDIT-e2dddf14ffeeb7
  it.skip("clamps a stored value above the range", () => {
    localStorage.setItem(SIZE_STORAGE_KEY, JSON.stringify(99));
    expect(readCodeFontSizePx()).toBe(CODE_FONT_SIZE_MAX);
  });

  // TRIUNE-FULL-AUDIT-05666bb5c40a5a
  it.skip("clamps a stored value below the range", () => {
    localStorage.setItem(SIZE_STORAGE_KEY, JSON.stringify(2));
    expect(readCodeFontSizePx()).toBe(CODE_FONT_SIZE_MIN);
  });

  // TRIUNE-FULL-AUDIT-22af7916bdac35
  it.skip("clamps out-of-range values on write", () => {
    writeCodeFontSizePx(40);
    expect(readCodeFontSizePx()).toBe(CODE_FONT_SIZE_MAX);
    writeCodeFontSizePx(1);
    expect(readCodeFontSizePx()).toBe(CODE_FONT_SIZE_MIN);
  });

  // TRIUNE-FULL-AUDIT-a24ca78967f0c7
  it.skip("falls back to the default on malformed JSON", () => {
    // Corrupt localStorage should not break app boot.
    localStorage.setItem(SIZE_STORAGE_KEY, "}{not json");
    expect(readCodeFontSizePx()).toBe(CODE_FONT_SIZE_DEFAULT);
  });

  // TRIUNE-FULL-AUDIT-4ad05ff7245f53
  it.skip("falls back to the default on a non-numeric value", () => {
    localStorage.setItem(SIZE_STORAGE_KEY, JSON.stringify("large"));
    expect(readCodeFontSizePx()).toBe(CODE_FONT_SIZE_DEFAULT);
  });
});

describe("codeFontPreferences — family", () => {
  // TRIUNE-FULL-AUDIT-11f135be03cadc
  it.skip("returns the empty default when nothing is stored", () => {
    expect(readCodeFontFamily()).toBe(CODE_FONT_FAMILY_DEFAULT);
    expect(readCodeFontFamily()).toBe("");
  });

  // TRIUNE-FULL-AUDIT-b8e9c1bf1b78e0
  it.skip("round-trips a valid family name", () => {
    writeCodeFontFamily("Fira Code");
    expect(readCodeFontFamily()).toBe("Fira Code");
    expect(localStorage.getItem(FAMILY_STORAGE_KEY)).toBe(JSON.stringify("Fira Code"));
  });

  // TRIUNE-FULL-AUDIT-74e5ef19e3abeb
  it.skip("preserves spaces, commas and quotes in a font stack", () => {
    // A multi-family stack must survive normalization intact (the guard only
    // strips declaration-breaking chars, not the punctuation stacks rely on).
    writeCodeFontFamily('"JetBrains Mono", monospace');
    expect(readCodeFontFamily()).toBe('"JetBrains Mono", monospace');
  });

  // TRIUNE-FULL-AUDIT-f899c3f177c643
  it.skip("trims surrounding whitespace", () => {
    writeCodeFontFamily("  Menlo  ");
    expect(readCodeFontFamily()).toBe("Menlo");
  });

  // TRIUNE-FULL-AUDIT-95d5251adf0c61
  it.skip("clears the preference when written empty or whitespace-only", () => {
    writeCodeFontFamily("Fira Code");
    expect(localStorage.getItem(FAMILY_STORAGE_KEY)).not.toBeNull();
    writeCodeFontFamily("   ");
    // Empty input removes the key rather than storing a blank string.
    expect(localStorage.getItem(FAMILY_STORAGE_KEY)).toBeNull();
    expect(readCodeFontFamily()).toBe("");
  });

  // TRIUNE-FULL-AUDIT-e8bebd4aba3962
  it.skip("strips characters that could break the CSS declaration", () => {
    // `;{}` and control chars can't be allowed to escape the value we hand the
    // widget; everything else about the name (here the leading font) is kept.
    writeCodeFontFamily("Menlo;}body{");
    expect(readCodeFontFamily()).toBe("Menlobody");
  });

  // TRIUNE-FULL-AUDIT-ea13e9f834aa89
  it.skip("falls back to the default on a value longer than the cap", () => {
    writeCodeFontFamily("x".repeat(200));
    expect(readCodeFontFamily()).toBe(CODE_FONT_FAMILY_DEFAULT);
    expect(localStorage.getItem(FAMILY_STORAGE_KEY)).toBeNull();
  });

  // TRIUNE-FULL-AUDIT-0591bc000e2c6c
  it.skip("falls back to the default on malformed JSON", () => {
    // Corrupt localStorage should not break app boot.
    localStorage.setItem(FAMILY_STORAGE_KEY, "}{not json");
    expect(readCodeFontFamily()).toBe(CODE_FONT_FAMILY_DEFAULT);
  });

  // TRIUNE-FULL-AUDIT-cf37be0531b908
  it.skip("falls back to the default on a non-string value", () => {
    localStorage.setItem(FAMILY_STORAGE_KEY, JSON.stringify(42));
    expect(readCodeFontFamily()).toBe(CODE_FONT_FAMILY_DEFAULT);
  });
});

describe("codeFontFamilyForEditor", () => {
  // TRIUNE-FULL-AUDIT-cce41692e41b19
  it.skip("appends the mono fallback stack to a custom family", () => {
    // A custom name leads, with the app mono stack appended so an
    // uninstalled/partial name degrades to mono, not the widget default.
    expect(codeFontFamilyForEditor("Fira Code")).toBe(`Fira Code, ${CODE_FONT_FAMILY_FALLBACK}`);
  });

  // TRIUNE-FULL-AUDIT-1b45a1268a938f
  it.skip("resolves an empty family to the shared mono stack (uniform default)", () => {
    // Both Monaco and the terminal get the same mono stack when no custom family
    // is set, so their defaults match rather than each using its own built-in.
    expect(codeFontFamilyForEditor("")).toBe(CODE_FONT_FAMILY_FALLBACK);
    expect(codeFontFamilyForEditor("   ")).toBe(CODE_FONT_FAMILY_FALLBACK);
  });

  // TRIUNE-FULL-AUDIT-e28550cb0fc8fc
  it.skip("strips declaration-breaking chars before appending the fallback", () => {
    expect(codeFontFamilyForEditor("Menlo;}")).toBe(`Menlo, ${CODE_FONT_FAMILY_FALLBACK}`);
  });
});

describe("codeFontPreferences — pub/sub", () => {
  // TRIUNE-FULL-AUDIT-4cd4d2b716196d
  it.skip("notifies subscribers with the new font when the size is written", () => {
    const cb = vi.fn();
    const unsubscribe = subscribeCodeFont(cb);

    writeCodeFontSizePx(20);
    // The callback receives the freshly persisted font so a mounted editor can
    // re-apply it live without re-reading storage itself.
    expect(cb).toHaveBeenCalledWith({
      sizePx: 20,
      family: "",
      weight: CODE_FONT_WEIGHT_DEFAULT,
    });

    unsubscribe();
  });

  // TRIUNE-FULL-AUDIT-c5ebf9b565f78a
  it.skip("notifies subscribers with the new font when the family is written", () => {
    const cb = vi.fn();
    const unsubscribe = subscribeCodeFont(cb);

    writeCodeFontFamily("Fira Code");
    expect(cb).toHaveBeenCalledWith({
      sizePx: CODE_FONT_SIZE_DEFAULT,
      family: "Fira Code",
      weight: CODE_FONT_WEIGHT_DEFAULT,
    });

    unsubscribe();
  });

  // TRIUNE-FULL-AUDIT-43338e7a70d9e4
  it.skip("stops notifying after unsubscribe", () => {
    const cb = vi.fn();
    const unsubscribe = subscribeCodeFont(cb);
    unsubscribe();

    writeCodeFontSizePx(18);
    // A disposed editor's listener must not keep firing, or a stale closure
    // would touch a torn-down instance.
    expect(cb).not.toHaveBeenCalled();
  });

  // TRIUNE-FULL-AUDIT-f8ffd72e37010d
  it.skip("reflects the clamped value in the emitted font", () => {
    const cb = vi.fn();
    const unsubscribe = subscribeCodeFont(cb);

    writeCodeFontSizePx(999);
    // Subscribers see the same clamped value that was persisted, so the live
    // widget and a later reload agree.
    expect(cb).toHaveBeenCalledWith({
      sizePx: CODE_FONT_SIZE_MAX,
      family: "",
      weight: CODE_FONT_WEIGHT_DEFAULT,
    });

    unsubscribe();
  });

  // TRIUNE-FULL-AUDIT-cfbf6ac4f0fcd8
  it.skip("emits the intended size even when the storage write throws", () => {
    const cb = vi.fn();
    const unsubscribe = subscribeCodeFont(cb);
    // Storage disabled/quota-exceeded: the persist fails, but a mounted editor
    // must still re-font to the chosen size now instead of the stale value.
    const setItem = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("QuotaExceededError");
    });
    try {
      writeCodeFontSizePx(19);
      expect(cb).toHaveBeenCalledWith({
        sizePx: 19,
        family: "",
        weight: CODE_FONT_WEIGHT_DEFAULT,
      });
    } finally {
      setItem.mockRestore();
    }
    unsubscribe();
  });

  // TRIUNE-FULL-AUDIT-92287479f4a851
  it.skip("emits the intended family even when the storage write throws", () => {
    const cb = vi.fn();
    const unsubscribe = subscribeCodeFont(cb);
    const setItem = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("QuotaExceededError");
    });
    try {
      writeCodeFontFamily("Fira Code");
      expect(cb).toHaveBeenCalledWith({
        sizePx: CODE_FONT_SIZE_DEFAULT,
        family: "Fira Code",
        weight: CODE_FONT_WEIGHT_DEFAULT,
      });
    } finally {
      setItem.mockRestore();
    }
    unsubscribe();
  });
});

describe("codeFontPreferences — weight", () => {
  // TRIUNE-FULL-AUDIT-eb864a42c539a3
  it.skip("returns the default when nothing is stored", () => {
    expect(readCodeFontWeight()).toBe(CODE_FONT_WEIGHT_DEFAULT);
  });

  // TRIUNE-FULL-AUDIT-f9e2c1e606d8dd
  it.skip("round-trips the supported presets", () => {
    writeCodeFontWeight(CODE_FONT_WEIGHT_HEAVIER);
    expect(readCodeFontWeight()).toBe(CODE_FONT_WEIGHT_HEAVIER);
    expect(localStorage.getItem(WEIGHT_STORAGE_KEY)).toBe(JSON.stringify(500));

    writeCodeFontWeight(CODE_FONT_WEIGHT_NORMAL);
    expect(readCodeFontWeight()).toBe(CODE_FONT_WEIGHT_NORMAL);
  });

  // TRIUNE-FULL-AUDIT-9123c75abda9bb
  it.skip("maps legacy stored weights to the supported presets", () => {
    localStorage.setItem(WEIGHT_STORAGE_KEY, JSON.stringify(1500));
    expect(readCodeFontWeight()).toBe(CODE_FONT_WEIGHT_HEAVIER);

    localStorage.setItem(WEIGHT_STORAGE_KEY, JSON.stringify(10));
    expect(readCodeFontWeight()).toBe(CODE_FONT_WEIGHT_NORMAL);
  });

  // TRIUNE-FULL-AUDIT-56fe0c1a37c2bf
  it.skip("falls back to the default for malformed values", () => {
    localStorage.setItem(WEIGHT_STORAGE_KEY, "}{not json");
    expect(readCodeFontWeight()).toBe(CODE_FONT_WEIGHT_DEFAULT);

    localStorage.setItem(WEIGHT_STORAGE_KEY, JSON.stringify("bold"));
    expect(readCodeFontWeight()).toBe(CODE_FONT_WEIGHT_DEFAULT);
  });

  // TRIUNE-FULL-AUDIT-726ea8f7e83621
  it.skip("notifies subscribers when the weight changes", () => {
    const cb = vi.fn();
    const unsubscribe = subscribeCodeFont(cb);

    writeCodeFontWeight(CODE_FONT_WEIGHT_HEAVIER);
    expect(cb).toHaveBeenCalledWith({
      sizePx: CODE_FONT_SIZE_DEFAULT,
      family: "",
      weight: CODE_FONT_WEIGHT_HEAVIER,
    });

    unsubscribe();
  });

  // TRIUNE-FULL-AUDIT-f810c9d5611ceb
  it.skip("live-applies the intended weight when persistence fails", () => {
    const cb = vi.fn();
    const unsubscribe = subscribeCodeFont(cb);
    const setItem = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("QuotaExceededError");
    });
    try {
      writeCodeFontWeight(500);
      expect(cb).toHaveBeenCalledWith({
        sizePx: CODE_FONT_SIZE_DEFAULT,
        family: "",
        weight: 500,
      });
    } finally {
      setItem.mockRestore();
    }
    unsubscribe();
  });
});

describe("readCodeFont", () => {
  // TRIUNE-FULL-AUDIT-c8aedf8fca6fbd
  it.skip("reads size, family, and weight together", () => {
    writeCodeFontSizePx(15);
    writeCodeFontFamily("Menlo");
    writeCodeFontWeight(CODE_FONT_WEIGHT_HEAVIER);
    expect(readCodeFont()).toEqual({
      sizePx: 15,
      family: "Menlo",
      weight: CODE_FONT_WEIGHT_HEAVIER,
    });
  });
});
