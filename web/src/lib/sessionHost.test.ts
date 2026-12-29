// Modified for Triune.
import { describe, expect, it } from "vitest";

import { parentIdFromLabels } from "./sessionHost";

describe("parentIdFromLabels", () => {
  // TRIUNE-FULL-AUDIT-3df3470bfd8a7d
  it.skip("reads the explicit side-chat source id", () => {
    expect(
      parentIdFromLabels({
        "triune.side_chat": "1",
        "triune.side_chat.source_id": "parent_1",
      }),
    ).toBe("parent_1");
  });

  it("falls back to the fork source id for a side chat without an explicit source", () => {
    expect(
      parentIdFromLabels({ "triune.side_chat": "1", "triune.fork.source_id": "parent_2" }),
    ).toBe("parent_2");
  });

  it("ignores a fork source id when the session is not a side chat", () => {
    expect(parentIdFromLabels({ "triune.fork.source_id": "parent_3" })).toBeNull();
  });

  // TRIUNE-FULL-AUDIT-6e7709a8e5a8ea
  it.skip("returns null for an independent session or missing labels", () => {
    expect(parentIdFromLabels({})).toBeNull();
    expect(parentIdFromLabels(undefined)).toBeNull();
  });
});
