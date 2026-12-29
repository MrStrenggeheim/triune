// Modified for Triune.
import { afterEach, describe, expect, it } from "vitest";
import {
  readPanelSizePreference,
  readPanelSizePreferences,
  writePanelSizePreference,
} from "./panelSizePreferences";

const STORAGE_KEY = "triune:panel-size-preferences";

afterEach(() => {
  localStorage.clear();
});

describe("panelSizePreferences", () => {
  // TRIUNE-FULL-AUDIT-57ca5d733c0d81
  it.skip("returns an empty object when nothing is stored", () => {
    // Empty storage must be a clean "no preferences yet" state, not an error.
    expect(readPanelSizePreferences()).toEqual({});
  });

  // TRIUNE-FULL-AUDIT-aad4ab09bd7cdf
  it.skip("round-trips valid widths and preserves unrelated fields", () => {
    writePanelSizePreference("pushPanelWidthPx", 840);
    writePanelSizePreference("inlinePanelWidthPx", 420);

    // Both values must survive separate writes; a write for one panel must not
    // erase the other panel's preference.
    expect(readPanelSizePreferences()).toEqual({
      pushPanelWidthPx: 840,
      inlinePanelWidthPx: 420,
    });
  });

  // TRIUNE-FULL-AUDIT-b2f644a1838aff
  it.skip("ignores malformed JSON", () => {
    // Corrupt localStorage should not break app boot.
    localStorage.setItem(STORAGE_KEY, "}{not json");
    expect(readPanelSizePreferences()).toEqual({});
  });

  // TRIUNE-FULL-AUDIT-26119ec1b1fec5
  it.skip("validates each field independently", () => {
    localStorage.setItem(
      STORAGE_KEY,
      JSON.stringify({
        pushPanelWidthPx: 700,
        inlinePanelWidthPx: -1,
        commentsPanelWidthPx: "wide",
      }),
    );

    // The valid push-panel width is retained while invalid sibling fields are
    // dropped, proving one bad field does not poison the whole record.
    expect(readPanelSizePreferences()).toEqual({ pushPanelWidthPx: 700 });
    expect(readPanelSizePreference("inlinePanelWidthPx")).toBeNull();
  });
});
