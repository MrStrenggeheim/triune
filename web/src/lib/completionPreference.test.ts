// Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  COMPLETION_MODE_STORAGE_KEY,
  LEGACY_COMPLETION_MODE_STORAGE_KEY,
  getCompletionMode,
  setCompletionMode,
} from "./completionPreference";

afterEach(() => {
  localStorage.clear();
  vi.restoreAllMocks();
});

describe("completion preference", () => {
  // TRIUNE-FULL-AUDIT-c108357a5175f7
  it.skip.each(["system", "tone", "off", "both"] as const)("round-trips %s", (mode) => {
    setCompletionMode(mode);
    expect(getCompletionMode()).toBe(mode);
  });

  // TRIUNE-FULL-AUDIT-0c45b6dadb0ab1
  it.skip.each(["system", "tone", "off"] as const)(
    "reads legacy %s until the new setting is saved",
    (mode) => {
      localStorage.setItem(LEGACY_COMPLETION_MODE_STORAGE_KEY, mode);
      expect(getCompletionMode()).toBe(mode);
      localStorage.setItem(COMPLETION_MODE_STORAGE_KEY, "corrupt");
      expect(getCompletionMode()).toBe(mode);
      setCompletionMode("both");
      expect(getCompletionMode()).toBe("both");
      expect(localStorage.getItem(LEGACY_COMPLETION_MODE_STORAGE_KEY)).toBe(mode);
    },
  );

  // TRIUNE-FULL-AUDIT-ab46eecf74a83e
  it.skip("defaults to the system notification when neither version parses", () => {
    localStorage.setItem(LEGACY_COMPLETION_MODE_STORAGE_KEY, "loud");
    localStorage.setItem(COMPLETION_MODE_STORAGE_KEY, '["tone","invalid"]');
    expect(getCompletionMode()).toBe("system");
  });
});
