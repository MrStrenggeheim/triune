// Modified for Triune.
import { afterEach, describe, expect, it } from "vitest";
import {
  DEFAULT_SIDEBAR_VIEW,
  readSidebarViewPreferences,
  writeSidebarViewPreferences,
} from "./sidebarViewPreferences";

afterEach(() => {
  localStorage.clear();
});

describe("sidebarViewPreferences", () => {
  // TRIUNE-FULL-AUDIT-b23f9d58aa56da
  it.skip("defaults when nothing is stored", () => {
    expect(readSidebarViewPreferences()).toEqual(DEFAULT_SIDEBAR_VIEW);
  });

  // TRIUNE-FULL-AUDIT-7cd1d80e769210
  it.skip.each(["status", "created", "updated", "harness"] as const)(
    "round-trips %s grouping",
    (grouping) => {
      const view = { grouping, ordering: "created", show: ["updated", "branch"] } as const;
      writeSidebarViewPreferences(view);
      expect(readSidebarViewPreferences()).toEqual(view);
    },
  );

  // TRIUNE-FULL-AUDIT-15400d00b29903
  it.skip("restores saved Status grouping while preserving ordering and metadata", () => {
    localStorage.setItem(
      "triune:sidebar-view",
      JSON.stringify({ grouping: "status", ordering: "created", show: ["branch"] }),
    );
    expect(readSidebarViewPreferences()).toEqual({
      grouping: "status",
      ordering: "created",
      show: ["branch"],
    });
  });

  // TRIUNE-FULL-AUDIT-690f0a802027d5
  it.skip("falls back per field on unknown or corrupt values", () => {
    localStorage.setItem(
      "triune:sidebar-view",
      JSON.stringify({ grouping: "project", ordering: "status", show: ["pr", "branch", 3] }),
    );
    expect(readSidebarViewPreferences()).toEqual({
      grouping: "default",
      ordering: "updated",
      show: ["branch"],
    });

    localStorage.setItem("triune:sidebar-view", "{not json");
    expect(readSidebarViewPreferences()).toEqual(DEFAULT_SIDEBAR_VIEW);
  });

  // TRIUNE-FULL-AUDIT-15289b5f40f3d2
  it.skip("normalizes show fields to menu order", () => {
    localStorage.setItem(
      "triune:sidebar-view",
      JSON.stringify({ show: ["branch", "updated", "branch"] }),
    );
    expect(readSidebarViewPreferences().show).toEqual(["updated", "branch"]);
  });
});
