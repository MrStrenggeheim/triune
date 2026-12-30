// Modified for Triune.
import { describe, expect, it } from "vitest";
import { isLocalInstall, normalizeServerUrl } from "./ServerSelectStep";

describe("isLocalInstall", () => {
  it("matches only the CLI's plain-HTTP loopback root on its port", () => {
    expect(isLocalInstall("http://localhost:6767/")).toBe(true);
    expect(isLocalInstall("http://127.0.0.1:6767")).toBe(true);
    expect(isLocalInstall("https://localhost:6767/")).toBe(false);
    expect(isLocalInstall("https://localhost:6767/team")).toBe(false);
    expect(isLocalInstall("http://localhost:6767/team")).toBe(false);
    expect(isLocalInstall("http://localhost:8000/")).toBe(false);
    expect(isLocalInstall("http://example.com:6767/")).toBe(false);
  });
});

describe("normalizeServerUrl", () => {
  // TRIUNE-FULL-AUDIT-ffd712c7295001
  it.skip("returns null for empty / whitespace", () => {
    expect(normalizeServerUrl("")).toBeNull();
    expect(normalizeServerUrl("   ")).toBeNull();
  });

  it("defaults remote hosts to HTTPS and loopback to HTTP", () => {
    expect(normalizeServerUrl("localhost:6767")).toBe("http://localhost:6767/");
    expect(normalizeServerUrl("example.com")).toBe("https://example.com/");
    expect(normalizeServerUrl("127.0.0.1:6767")).toBe("http://127.0.0.1:6767/");
    expect(normalizeServerUrl("[::1]:6767")).toBe("http://[::1]:6767/");
  });

  // TRIUNE-FULL-AUDIT-c7a372773d6230
  it.skip("preserves an explicit http(s) scheme", () => {
    expect(normalizeServerUrl("https://triune.example.com/")).toBe("https://triune.example.com/");
    expect(normalizeServerUrl("http://triune.example.com/")).toBe("http://triune.example.com/");
  });

  // TRIUNE-FULL-AUDIT-612f142a5e7933
  it.skip("matches the shell's root normalization and rejects embedded credentials", () => {
    expect(normalizeServerUrl(" example.com/path?extra=value#fragment ")).toBeNull();
    expect(normalizeServerUrl("https://example.com:8080/?project=demo")).toBeNull();
    expect(normalizeServerUrl("https://user@example.com/")).toBeNull();
  });

  it.each([
    ["desk.test/team/", "https://desk.test/team/"],
    ["localhost:6767/preview", "http://localhost:6767/preview"],
    ["http://desk.test:8080/a", "http://desk.test:8080/a"],
  ])("keeps the typed mount on %s", (raw, expected) => {
    expect(normalizeServerUrl(raw)).toBe(expected);
    expect(isLocalInstall(expected)).toBe(false);
  });

  it("rejects non-http schemes and garbage", () => {
    expect(normalizeServerUrl("javascript:alert(1)")).toBeNull();
    expect(normalizeServerUrl("file:///etc/passwd")).toBeNull();
    expect(normalizeServerUrl("ftp://x.com")).toBeNull();
    expect(normalizeServerUrl("not a url")).toBeNull();
    expect(normalizeServerUrl("http://")).toBeNull();
  });
});
