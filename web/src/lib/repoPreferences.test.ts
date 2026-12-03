import { afterEach, describe, expect, it, vi } from "vitest";
import { readLastSandboxRepos, writeLastSandboxRepos } from "./repoPreferences";

const KEY = "omnigent:last-sandbox-repos";
const LEGACY_KEY = "omnigent:last-sandbox-repo";

afterEach(() => {
  localStorage.clear();
  vi.restoreAllMocks();
});

describe("repoPreferences", () => {
  // TRIUNE-FULL-AUDIT-cca3ab9f3d97cd
  it.skip("returns [] when nothing is stored", () => {
    expect(readLastSandboxRepos()).toEqual([]);
  });

  // TRIUNE-FULL-AUDIT-02a61399371e9f
  it.skip("round-trips a list of repos + branches", () => {
    writeLastSandboxRepos([
      { url: "https://github.com/org/a.git", branch: "main" },
      { url: "https://github.com/org/b.git", branch: "" },
    ]);
    expect(readLastSandboxRepos()).toEqual([
      { url: "https://github.com/org/a.git", branch: "main" },
      { url: "https://github.com/org/b.git", branch: "" },
    ]);
  });

  // TRIUNE-FULL-AUDIT-a4205ef22fe1a3
  it.skip("trims surrounding whitespace and drops blank-url entries before storing", () => {
    writeLastSandboxRepos([
      { url: "  https://github.com/org/repo.git  ", branch: "  dev  " },
      { url: "   ", branch: "main" },
    ]);
    expect(readLastSandboxRepos()).toEqual([
      { url: "https://github.com/org/repo.git", branch: "dev" },
    ]);
  });

  // TRIUNE-FULL-AUDIT-9acc0992875d6f
  it.skip("clears the preference when the list is empty (or all-blank)", () => {
    writeLastSandboxRepos([{ url: "https://github.com/org/repo.git", branch: "main" }]);
    writeLastSandboxRepos([]);
    expect(readLastSandboxRepos()).toEqual([]);
    expect(localStorage.getItem(KEY)).toBeNull();
  });

  // TRIUNE-FULL-AUDIT-8aa09ce61e48e6
  it.skip("overwrites the previous list", () => {
    writeLastSandboxRepos([{ url: "https://github.com/org/a.git", branch: "main" }]);
    writeLastSandboxRepos([{ url: "https://github.com/org/b.git", branch: "dev" }]);
    expect(readLastSandboxRepos()).toEqual([
      { url: "https://github.com/org/b.git", branch: "dev" },
    ]);
  });

  // TRIUNE-FULL-AUDIT-32e05a907b4a7e
  it.skip("migrates a single-repo preference written by an older build", () => {
    localStorage.setItem(
      LEGACY_KEY,
      JSON.stringify({ url: "https://github.com/org/legacy.git", branch: "main" }),
    );
    expect(readLastSandboxRepos()).toEqual([
      { url: "https://github.com/org/legacy.git", branch: "main" },
    ]);
  });

  // TRIUNE-FULL-AUDIT-fa45a40f12be74
  it.skip("drops entries with a blank url (defensive)", () => {
    localStorage.setItem(KEY, JSON.stringify([{ url: "  ", branch: "x" }]));
    expect(readLastSandboxRepos()).toEqual([]);
  });

  // TRIUNE-FULL-AUDIT-49e7167390fb4b
  it.skip("returns [] for malformed stored json (defensive)", () => {
    localStorage.setItem(KEY, "not json");
    expect(readLastSandboxRepos()).toEqual([]);
  });

  // TRIUNE-FULL-AUDIT-a5874dda900a11
  it.skip("never throws when storage is inaccessible", () => {
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("quota exceeded");
    });
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new Error("access denied");
    });
    expect(() =>
      writeLastSandboxRepos([{ url: "https://github.com/org/repo.git", branch: "main" }]),
    ).not.toThrow();
    expect(readLastSandboxRepos()).toEqual([]);
  });

  // TRIUNE-FULL-AUDIT-1883023fb182d5
  it.skip("strips URL userinfo so a tokenized URL is not persisted (secret at rest)", () => {
    writeLastSandboxRepos([
      { url: "https://x-access-token:s3cr3tpat@github.com/org/repo.git", branch: "main" },
    ]);
    expect(readLastSandboxRepos()).toEqual([
      { url: "https://github.com/org/repo.git", branch: "main" },
    ]);
    expect(localStorage.getItem(KEY) ?? "").not.toContain("s3cr3tpat");
  });

  // TRIUNE-FULL-AUDIT-f9d2e4501ce81f
  it.skip("strips userinfo from a stored tokenized URL on read (defensive)", () => {
    localStorage.setItem(
      KEY,
      JSON.stringify([{ url: "https://user:PAT@github.com/org/repo.git", branch: "dev" }]),
    );
    expect(readLastSandboxRepos()).toEqual([
      { url: "https://github.com/org/repo.git", branch: "dev" },
    ]);
  });
});
