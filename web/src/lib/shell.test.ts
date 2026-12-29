// Modified for Triune.
import { describe, expect, it } from "vitest";

import { quoteShellArgument } from "./shell";

describe("quoteShellArgument", () => {
  // TRIUNE-FULL-AUDIT-24ea4bf8f43394
  it.skip("keeps shell metacharacters inside one quoted argument", () => {
    expect(quoteShellArgument("https://example.com/api?profile=dev&glob=*")).toBe(
      "'https://example.com/api?profile=dev&glob=*'",
    );
  });

  // TRIUNE-FULL-AUDIT-ff8697a3ce1227
  it.skip("escapes embedded single quotes", () => {
    expect(quoteShellArgument("don't-expand")).toBe("'don'\"'\"'t-expand'");
  });
});
