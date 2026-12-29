// Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  COMPLETION_MODE_STORAGE_KEY,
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

  it("uses the default for invalid channels", () => {
    localStorage.setItem(COMPLETION_MODE_STORAGE_KEY, '["tone","invalid"]');
    expect(getCompletionMode()).toBe("system");
  });
});
