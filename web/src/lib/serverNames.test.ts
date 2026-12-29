// Modified for Triune.
import { describe, expect, it } from "vitest";
import { ownServerName } from "./serverNames";

describe("ownServerName", () => {
  const names = { "https://triune.example": "Acme" };

  // TRIUNE-FULL-AUDIT-2a31eeee00ccf0
  it.skip("looks a name up by the URL's origin", () => {
    expect(ownServerName(names, "https://triune.example/c/1?x=1")).toBe("Acme");
  });

  // TRIUNE-FULL-AUDIT-26d4948856de31
  it.skip("is null for other origins, bad URLs, and no names", () => {
    expect(ownServerName(names, "https://other.example/")).toBeNull();
    expect(ownServerName(names, "not a url")).toBeNull();
    expect(ownServerName(undefined, "https://triune.example/")).toBeNull();
    // Inherited keys never count as names.
    expect(ownServerName(names, "https://constructor")).toBeNull();
  });
});
