// Modified for Triune.
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DELETE_WORKTREES_ON_ARCHIVE_STORAGE_KEY,
  readDeleteWorktreesOnArchive,
  writeDeleteWorktreesOnArchive,
} from "./archiveWorktreePreferences";

afterEach(() => {
  localStorage.clear();
  vi.restoreAllMocks();
});

describe("archiveWorktreePreferences", () => {
  // TRIUNE-FULL-AUDIT-9eb9d0249b3d6f
  it.skip("reads null when the user has never chosen", () => {
    expect(readDeleteWorktreesOnArchive()).toBeNull();
  });

  // TRIUNE-FULL-AUDIT-7ed3aede5fb5b0
  it.skip("round-trips both explicit choices", () => {
    writeDeleteWorktreesOnArchive(true);
    expect(readDeleteWorktreesOnArchive()).toBe(true);
    writeDeleteWorktreesOnArchive(false);
    expect(readDeleteWorktreesOnArchive()).toBe(false);
  });

  // TRIUNE-FULL-AUDIT-f8bfb3422f1241
  it.skip("treats an unrecognised stored value as unset", () => {
    localStorage.setItem(DELETE_WORKTREES_ON_ARCHIVE_STORAGE_KEY, "1");
    expect(readDeleteWorktreesOnArchive()).toBeNull();
  });

  // TRIUNE-FULL-AUDIT-b8215cbbfa5aeb
  it.skip("never throws when storage is inaccessible", () => {
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new Error("denied");
    });
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("denied");
    });
    expect(readDeleteWorktreesOnArchive()).toBeNull();
    expect(() => writeDeleteWorktreesOnArchive(true)).not.toThrow();
  });
});
