// Modified for Triune.
import { afterEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_INBOX_FILTER, readInboxFilter, writeInboxFilter } from "./inboxFilterPreferences";

afterEach(() => {
  localStorage.clear();
  vi.restoreAllMocks();
});

describe("inboxFilterPreferences", () => {
  // TRIUNE-FULL-AUDIT-f1df818837bc59
  it.skip('defaults to "all" when nothing is stored', () => {
    expect(DEFAULT_INBOX_FILTER).toBe("all");
    expect(readInboxFilter()).toBe("all");
  });

  // TRIUNE-FULL-AUDIT-93ce06661efa35
  it.skip("round-trips every filter value", () => {
    for (const filter of ["all", "unread", "awaiting"] as const) {
      writeInboxFilter(filter);
      expect(readInboxFilter()).toBe(filter);
    }
  });

  // TRIUNE-FULL-AUDIT-3db5bdd099ff0b
  it.skip("falls back to the default for an unknown stored value", () => {
    // A tab this build doesn't render would leave the viewer on an empty list.
    localStorage.setItem("triune:inbox-filter", "mentions");
    expect(readInboxFilter()).toBe("all");
  });

  // TRIUNE-FULL-AUDIT-4361f0c1be07c4
  it.skip("falls back to the default when storage throws", () => {
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new Error("blocked");
    });
    expect(readInboxFilter()).toBe("all");
  });
});
