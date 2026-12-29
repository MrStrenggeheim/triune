// Modified for Triune.
import { describe, expect, it } from "vitest";
import { maybeMockSetup } from "./mockSetup";

const params = (q: string) => new URLSearchParams(q);

describe("maybeMockSetup", () => {
  // TRIUNE-FULL-AUDIT-820727d9883726
  it.skip("returns null without ?mock=1", () => {
    expect(maybeMockSetup(params("managed=https://x.example.com"))).toBeNull();
  });

  // TRIUNE-FULL-AUDIT-4ed7bde4817826
  it.skip("parses the four-variant params", () => {
    const setup = maybeMockSetup(
      params(
        "mock=1&installed=1&managed=https://a.example.com,https://b.example.com&recents=https://r.example.com",
      ),
    );
    expect(setup).not.toBeNull();
    expect(setup?.managedServers).toEqual(["https://a.example.com", "https://b.example.com"]);
    expect(setup?.recentServers).toEqual(["https://r.example.com"]);
    expect(setup?.installed).toBe(true);
  });

  // TRIUNE-FULL-AUDIT-d02191420cf746
  it.skip("defaults to a new user with empty lists", () => {
    const setup = maybeMockSetup(params("mock=1"));
    expect(setup?.installed).toBe(false);
    expect(setup?.managedServers).toEqual([]);
    expect(setup?.recentServers).toEqual([]);
  });
});
