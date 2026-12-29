// Modified for Triune.
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_SESSION_FILTER,
  readSessionFilter,
  writeSessionFilter,
  readShowArchivedProjects,
  writeShowArchivedProjects,
} from "./sessionFilterPreferences";

afterEach(() => {
  localStorage.clear();
  vi.restoreAllMocks();
});

describe("sessionFilterPreferences", () => {
  // TRIUNE-FULL-AUDIT-bb495e4e15a750
  it.skip("persists project archive visibility independently of session visibility", () => {
    expect(readShowArchivedProjects()).toBe(false);
    writeSessionFilter("mine");
    writeShowArchivedProjects(true);
    expect(readShowArchivedProjects()).toBe(true);
    expect(readSessionFilter(true)).toBe("mine");
    writeShowArchivedProjects(false);
    expect(readShowArchivedProjects()).toBe(false);
  });
  // TRIUNE-FULL-AUDIT-d816dde4e37dc8
  it.skip('defaults to "mine" when nothing is stored', () => {
    // A first-time viewer lands on their own sessions rather than the whole list.
    expect(DEFAULT_SESSION_FILTER).toBe("mine");
    expect(readSessionFilter(true)).toBe("mine");
  });

  // TRIUNE-FULL-AUDIT-ebfd34c161d379
  it.skip("round-trips every filter value", () => {
    for (const filter of ["all", "mine", "shared", "archived"] as const) {
      writeSessionFilter(filter);
      expect(readSessionFilter(true)).toBe(filter);
    }
  });

  // TRIUNE-FULL-AUDIT-832dfac5516023
  it.skip("falls back to the default for an unknown stored value", () => {
    // Guards against a hand-edited entry or a filter this build dropped:
    // scoping the list to a slice with no menu entry would strand the viewer.
    localStorage.setItem("triune:session-filter", "starred");
    expect(readSessionFilter(true)).toBe("mine");

    localStorage.setItem("triune:session-filter", "");
    expect(readSessionFilter(true)).toBe("mine");
  });

  // TRIUNE-FULL-AUDIT-df692e88f54e12
  it.skip('ignores a stored "shared" on a single-user server', () => {
    // A loopback-only server drops "Shared sessions" from the menu, so honoring
    // it would show an empty list the viewer has no control to leave.
    writeSessionFilter("shared");
    expect(readSessionFilter(false)).toBe("mine");
    // Still honored where the option exists.
    expect(readSessionFilter(true)).toBe("shared");
  });

  // TRIUNE-FULL-AUDIT-5179dd0b0a32a5
  it.skip("keeps the other filters on a single-user server", () => {
    writeSessionFilter("archived");
    expect(readSessionFilter(false)).toBe("archived");
  });

  // TRIUNE-FULL-AUDIT-f56a7232b9a33c
  it.skip("never throws when storage is inaccessible", () => {
    // Private-mode / quota failures surface as throws from the Storage API.
    // Both helpers must swallow them — a broken preference must not break the
    // sidebar.
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("quota exceeded");
    });
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new Error("access denied");
    });
    expect(() => writeSessionFilter("mine")).not.toThrow();
    expect(readSessionFilter(true)).toBe("mine");
  });
});
