import { expect, it } from "vitest";
import { vaultWebsite } from "./vaultWebsite";

it("preserves the full sign-in path and canonical HTTPS host", () => {
  const site = vaultWebsite("https://Résumé.Example:443/tenant/Login%20Form/");
  expect(site?.origin).toBe("https://xn--rsum-bpad.example");
  expect(site?.pathname).toBe("/tenant/Login%20Form/");
});

it.each([
  "",
  "not a URL",
  "http://example.test",
  "https://example.test:8443/login",
  "https://localhost/login",
  "https://foo.localhost/login",
  "https://private.internal/",
  "https://printer.local/",
  "https://127.0.0.1/login",
  "https://[::1]/login",
  "https://127.1/",
  "https:///example.test",
  "https://example.test@other.test",
  "https://@other.test",
  "https://*.example.test",
  "https://example.test\\@other.test",
  "https://example.test/a?token=redacted",
  "https://example.test/#hidden",
  "https://example.test/path/../",
  "https://example.test/path/%2e%2E/",
  "https://example.test./",
  "https://example.test/\u202e",
])("blocks insecure or ambiguous destinations %s", (value) => {
  expect(vaultWebsite(value)).toBeNull();
});
