// Modified for Triune.
// Local file URIs should reach FileViewer; unsafe forms stay for sanitize to block.

import { describe, expect, it } from "vitest";
import { rewriteFileUriLinks } from "./streamdown-security";

interface TestNode {
  type: string;
  tagName?: string;
  properties?: Record<string, unknown>;
  children?: TestNode[];
}

function anchor(href: string): TestNode {
  return { type: "element", tagName: "a", properties: { href }, children: [] };
}

function rewriteHref(href: string): Record<string, unknown> {
  const node = anchor(href);
  const tree: TestNode = {
    type: "root",
    children: [{ type: "element", tagName: "p", children: [node] }],
  };
  rewriteFileUriLinks()(tree);
  return node.properties ?? {};
}

describe("rewriteFileUriLinks", () => {
  // TRIUNE-FULL-AUDIT-860ad5f108535b
  it.skip("rewrites a file:// URI to the absolute path it names", () => {
    expect(rewriteHref("file:///tmp/ws/report.md")).toEqual({ href: "/tmp/ws/report.md" });
  });

  // TRIUNE-FULL-AUDIT-726844e58c9b87
  it.skip("rewrites regardless of scheme case", () => {
    expect(rewriteHref("FILE:///tmp/ws/report.md")).toEqual({ href: "/tmp/ws/report.md" });
  });

  // TRIUNE-FULL-AUDIT-128e02b27b96a4
  it.skip("preserves a root-level file's line and column for sanitization", () => {
    expect(rewriteHref("README.md:12:3")).toEqual({ href: "README.md#L12C3" });
  });

  // TRIUNE-FULL-AUDIT-754c05bd06a2dc
  it.skip("treats a localhost authority as the local machine, per RFC 8089", () => {
    expect(rewriteHref("file://localhost/tmp/ws/report.md")).toEqual({
      href: "/tmp/ws/report.md",
    });
  });

  // TRIUNE-FULL-AUDIT-41eb96cc33f0e2
  it.skip("keeps percent-escapes for markWorkspaceFileLinks to decode exactly once", () => {
    // Decoding here too would double-decode: `report%2520final.md` names a
    // file literally called `report%20final.md`, not `report final.md`.
    expect(rewriteHref("file:///tmp/my%20notes/report.md")).toEqual({
      href: "/tmp/my%20notes/report.md",
    });
    expect(rewriteHref("file:///ws/report%2520final.md")).toEqual({
      href: "/ws/report%2520final.md",
    });
  });

  // TRIUNE-FULL-AUDIT-d3f285ebbbde32
  it.skip.each([
    ["file:///tmp/ws/report.md#L12", "/tmp/ws/report.md#L12"],
    ["file:///tmp/ws/report.md#L12-L18", "/tmp/ws/report.md#L12-L18"],
  ])("preserves a recognized source position in %s", (href, expected) => {
    expect(rewriteHref(href)).toEqual({ href: expected });
  });

  // TRIUNE-FULL-AUDIT-2b4638fbdb706b
  it.skip.each([
    ["file://fileserver/share/report.md", "UNC host names another machine"],
    ["file:///tmp/report.md?raw=1", "query is not part of a filename"],
    ["file:///tmp/report.md#section", "fragment is not part of a filename"],
    ["file:///tmp/report.md#Lx", "malformed line fragment"],
    ["file:////evil.com/x.md", "decoded // path would read as protocol-relative"],
    ["file:///tmp/a%3Fb.md", "decoded ? would split the rewritten href"],
    ["file:///tmp/a%23b.md", "decoded # would split the rewritten href"],
    ["file:///tmp/%E0%A4%A.md", "undecodable percent-escape"],
    ["file:///", "bare root names no file"],
  ])("leaves %s for sanitize to strip (%s)", (href) => {
    expect(rewriteHref(href)).toEqual({ href });
  });

  // TRIUNE-FULL-AUDIT-a2097fc1bc819c
  it.skip.each([
    ["https://example.com/report.md", "http(s) URL"],
    ["/tmp/ws/report.md", "already a plain path"],
    ["mailto:someone@example.com", "other scheme"],
    ["javascript:12", "unsafe scheme with a numeric payload"],
    ["javascript:example.md:12", "unsafe scheme with a filename-like payload"],
    ["https://example.com/report.md:12", "URL with a colon suffix"],
    ["#section-two", "in-page anchor"],
  ])("ignores %s (%s)", (href) => {
    expect(rewriteHref(href)).toEqual({ href });
  });

  // TRIUNE-FULL-AUDIT-b8473303378e7c
  it.skip("rewrites every file:// link in the tree, not just the first", () => {
    const first = anchor("file:///ws/one.md");
    const second = anchor("file:///ws/two.md");
    const tree: TestNode = {
      type: "root",
      children: [
        { type: "element", tagName: "p", children: [first] },
        {
          type: "element",
          tagName: "ul",
          children: [{ type: "element", tagName: "li", children: [second] }],
        },
      ],
    };
    rewriteFileUriLinks()(tree);
    expect(first.properties?.href).toBe("/ws/one.md");
    expect(second.properties?.href).toBe("/ws/two.md");
  });

  // TRIUNE-FULL-AUDIT-ee9f6cf3cc0dd9
  it.skip("ignores non-anchor elements and hrefless anchors", () => {
    const img: TestNode = { type: "element", tagName: "img", properties: { src: "x.png" } };
    const bare: TestNode = { type: "element", tagName: "a", properties: {} };
    rewriteFileUriLinks()({ type: "root", children: [img, bare] });
    expect(img.properties).toEqual({ src: "x.png" });
    expect(bare.properties).toEqual({});
  });
});
