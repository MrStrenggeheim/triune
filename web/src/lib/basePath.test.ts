// Modified for Triune.
import { afterEach, describe, expect, it } from "vitest";

import { getBasePath, stripBasePath, withBasePath } from "./basePath";

function setBase(value: string | undefined): void {
  if (value === undefined) {
    delete window.__TRIUNE_BASE_PATH__;
  } else {
    window.__TRIUNE_BASE_PATH__ = value;
  }
}

afterEach(() => {
  delete window.__TRIUNE_BASE_PATH__;
});

describe("getBasePath", () => {
  // TRIUNE-FULL-AUDIT-e0bc7588dc221b
  it.skip("returns empty string when unset", () => {
    setBase(undefined);
    expect(getBasePath()).toBe("");
  });

  // TRIUNE-FULL-AUDIT-6c96fbdc2ec995
  it.skip("treats empty string and bare slash as root (empty)", () => {
    setBase("");
    expect(getBasePath()).toBe("");
    setBase("/");
    expect(getBasePath()).toBe("");
  });

  // TRIUNE-FULL-AUDIT-6141d4d79ced87
  it.skip("returns a normalized leading-slash, no-trailing-slash path", () => {
    setBase("/proxy/6767");
    expect(getBasePath()).toBe("/proxy/6767");
  });

  // TRIUNE-FULL-AUDIT-a970c33d0cef7c
  it.skip("strips a trailing slash", () => {
    setBase("/proxy/6767/");
    expect(getBasePath()).toBe("/proxy/6767");
  });

  // TRIUNE-FULL-AUDIT-285ab9083305dd
  it.skip("adds a missing leading slash", () => {
    setBase("proxy/6767");
    expect(getBasePath()).toBe("/proxy/6767");
  });

  // TRIUNE-FULL-AUDIT-7e46d57ce32de9
  it.skip("trims surrounding whitespace", () => {
    setBase("  /proxy/6767  ");
    expect(getBasePath()).toBe("/proxy/6767");
  });
});

describe("withBasePath", () => {
  // TRIUNE-FULL-AUDIT-43f9f50a785a4f
  it.skip("returns the path unchanged when no base is set", () => {
    setBase(undefined);
    expect(withBasePath("/v1/sessions")).toBe("/v1/sessions");
  });

  // TRIUNE-FULL-AUDIT-bb8e9239baeb36
  it.skip("prepends the base to an app-absolute path", () => {
    setBase("/proxy/6767");
    expect(withBasePath("/v1/sessions")).toBe("/proxy/6767/v1/sessions");
  });

  // TRIUNE-FULL-AUDIT-586e4059eb00ef
  it.skip("is idempotent for an already-prefixed path", () => {
    setBase("/proxy/6767");
    expect(withBasePath("/proxy/6767/v1/sessions")).toBe("/proxy/6767/v1/sessions");
  });

  // TRIUNE-FULL-AUDIT-998f6bcd172f50
  it.skip("returns the base itself when the path equals the base", () => {
    setBase("/proxy/6767");
    expect(withBasePath("/proxy/6767")).toBe("/proxy/6767");
  });

  // TRIUNE-FULL-AUDIT-c3208b5193ecbb
  it.skip("does not double the prefix for a bare-base path carrying a query or hash", () => {
    setBase("/proxy/6767");
    expect(withBasePath("/proxy/6767?next=x")).toBe("/proxy/6767?next=x");
    expect(withBasePath("/proxy/6767#section")).toBe("/proxy/6767#section");
  });

  // TRIUNE-FULL-AUDIT-dcc6000b8f1ace
  it.skip("leaves non-absolute paths (full URLs, blob:) untouched", () => {
    setBase("/proxy/6767");
    expect(withBasePath("https://example.com/x")).toBe("https://example.com/x");
    expect(withBasePath("blob:abc")).toBe("blob:abc");
  });
});

describe("stripBasePath", () => {
  // TRIUNE-FULL-AUDIT-6ff8bd771dcc6e
  it.skip("returns the pathname unchanged when no base is set", () => {
    setBase(undefined);
    expect(stripBasePath("/login")).toBe("/login");
  });

  // TRIUNE-FULL-AUDIT-586e82f36a1daa
  it.skip("removes the base prefix from a pathname", () => {
    setBase("/proxy/6767");
    expect(stripBasePath("/proxy/6767/login")).toBe("/login");
  });

  // TRIUNE-FULL-AUDIT-ed938d9a957a9b
  it.skip("returns root when the pathname equals the base", () => {
    setBase("/proxy/6767");
    expect(stripBasePath("/proxy/6767")).toBe("/");
  });

  // TRIUNE-FULL-AUDIT-1d2a295b7f0d93
  it.skip("leaves a pathname not under the base untouched", () => {
    setBase("/proxy/6767");
    expect(stripBasePath("/login")).toBe("/login");
  });
});
