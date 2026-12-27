// Modified for Triune.
import { afterEach, describe, expect, it, vi } from "vitest";
import { readLastAgentId, writeLastAgentId } from "./agentPreferences";

vi.mock("./identity", () => ({ getCurrentUserId: () => "alice" }));

afterEach(() => {
  localStorage.clear();
  vi.restoreAllMocks();
});

describe("agentPreferences", () => {
  // TRIUNE-FULL-AUDIT-dd64f58ff2f946
  it.skip("returns null when nothing is stored", () => {
    // A first-time visitor has no pick on record — read must say so (null)
    // rather than invent an id, so the composer falls back to its default.
    expect(readLastAgentId()).toBeNull();
  });

  // TRIUNE-FULL-AUDIT-9214c9211d0dca
  it.skip("round-trips a written agent id", () => {
    writeLastAgentId("ag_polly");
    // The exact id written must come back — this is what seeds the picker
    // on the next visit.
    expect(readLastAgentId()).toBe("ag_polly");
  });

  // TRIUNE-FULL-AUDIT-55f8c8ad17e742
  it.skip("overwrites the previous pick", () => {
    writeLastAgentId("ag_one");
    writeLastAgentId("ag_two");
    // Only the latest pick matters; the preference is a single slot.
    expect(readLastAgentId()).toBe("ag_two");
  });

  // TRIUNE-FULL-AUDIT-4aba49e4bcf551
  it("reports failed writes and tolerates inaccessible storage", () => {
    // Private-mode / quota failures surface as throws from the Storage API.
    // Both helpers must swallow them — a broken preference must not break
    // session creation.
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("quota exceeded");
    });
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new Error("access denied");
    });
    expect(writeLastAgentId("ag_x")).toBe(false);
    expect(readLastAgentId()).toBeNull();
  });
});
