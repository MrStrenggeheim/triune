// Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
import { afterEach, describe, expect, it, vi } from "vitest";
import { getCompletionMode, setCompletionMode } from "./completionPreference";

afterEach(() => {
  localStorage.clear();
  vi.restoreAllMocks();
});

describe("completion preference", () => {
  it.each(["system", "tone", "off"] as const)("round-trips %s", (mode) => {
    setCompletionMode(mode);
    expect(getCompletionMode()).toBe(mode);
  });

  it("ignores an invalid stored value", () => {
    localStorage.setItem("omnigent:completion-mode", "loud");
    expect(getCompletionMode()).toBe("system");
  });
});
