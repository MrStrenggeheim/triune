// PolyForm Noncommercial 1.0.0; see LICENSING.md.
// Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
import { describe, expect, it } from "vitest";
import { renderInlineSvg } from "./inlineSvg";

const namespace = "http://www.w3.org/2000/svg";
const parse = (raw: string) => new DOMParser().parseFromString(renderInlineSvg(raw)!, "text/html");
const imageSource = (doc: Document) => {
  const source = doc.querySelector("img")!.getAttribute("src")!;
  expect(source).toMatch(/^data:image\/svg\+xml;charset=utf-8,/);
  return new DOMParser().parseFromString(decodeURIComponent(source.split(",")[1]), "image/svg+xml");
};

describe("renderInlineSvg", () => {
  it.each([
    ['viewBox="-1 2 20 10"', 1024, 512, true],
    ['width="100%" viewBox="0,0,800,1200"', 800, 1200, true],
    ['viewBox="0 0 30000 60000"', 2048, 4096, true],
    ['width="640px" viewBox="0 0 4 3"', 640, 480, false],
    ['height="180" viewBox="0 0 4 3"', 240, 180, false],
    ['width="400" height="100" viewBox="0 0 4 3"', 400, 100, false],
  ] as const)(
    "gives native image copy a usable intrinsic size for %s",
    (attrs, width, height, fluid) => {
      const doc = parse(`<svg ${attrs}><circle r="2"/></svg>`);
      const root = imageSource(doc).documentElement;
      expect(parseFloat(root.getAttribute("width")!)).toBe(width);
      expect(parseFloat(root.getAttribute("height")!)).toBe(height);
      expect(doc.querySelector("img")!.classList.contains("svg-fluid")).toBe(fluid);
    },
  );

  it("preserves SVG dimensions, internal references and Unicode in an image", () => {
    const doc = parse(`<?xml version="1.0"?><svg xmlns="${namespace}" viewBox="0 0 200 100">
      <defs><linearGradient id="paint"><stop stop-color="#abc"/></linearGradient></defs>
      <rect width="200" height="100" fill="url(#paint)"/><text>Δ &amp; café</text>
    </svg>`);
    const svg = imageSource(doc);
    expect(svg.documentElement.namespaceURI).toBe(namespace);
    expect(svg.documentElement.getAttribute("viewBox")).toBe("0 0 200 100");
    expect(svg.querySelector("rect")?.getAttribute("fill")).toBe("url(#paint)");
    expect(svg.querySelector("text")?.textContent).toBe("Δ & café");
    expect(doc.querySelector("svg")).toBeNull();
  });

  it("accepts namespace-free snippets and preserves intrinsic dimensions", () => {
    const doc = parse('<svg width="640" height="320"><rect width="10"/></svg>');
    const svg = imageSource(doc);
    expect(doc.querySelector("img.svg-fluid")).toBeNull();
    expect(svg.documentElement.namespaceURI).toBe(namespace);
    expect(svg.documentElement.getAttribute("width")).toBe("640");
    expect(svg.documentElement.getAttribute("height")).toBe("320");
    expect(svg.querySelector("rect")?.namespaceURI).toBe(namespace);
  });

  it("keeps all author markup in the image rather than the HTML document", () => {
    const doc = parse(`<svg xmlns="${namespace}"><title>&lt;/style&gt; &quot;figure&quot;</title>
      <foreignObject><div xmlns="http://www.w3.org/1999/xhtml">Content</div></foreignObject>
    </svg>`);
    expect(doc.querySelectorAll("img")).toHaveLength(1);
    expect(doc.querySelector("svg, foreignObject, script, iframe, body div")).toBeNull();
    expect(imageSource(doc).querySelector("title")?.textContent).toBe('</style> "figure"');
    expect(doc.querySelector("img")?.getAttribute("alt")).toBe('</style> "figure"');
  });

  it("uses the root title as escaped alt text, or a fallback if absent", () => {
    const doc = parse(
      "<svg><title>  A &amp; B &quot; &lt; C  </title><g><title>Nested</title></g></svg>",
    );
    expect(doc.querySelector("img")?.getAttribute("alt")).toBe('A & B " < C');
    expect(
      parse("<svg><g><title>Nested</title></g></svg>").querySelector("img")?.getAttribute("alt"),
    ).toBe("SVG figure");
    expect(parse("<svg><title> </title></svg>").querySelector("img")?.getAttribute("alt")).toBe(
      "SVG figure",
    );
  });

  it("provides responsive sizing and light/dark overrides for the artifact theme bridge", () => {
    const doc = parse('<svg viewBox="0 0 10 10"/>');
    expect(doc.querySelector(".ta-root.svg-preview > img.svg-fluid")).not.toBeNull();
    expect(doc.querySelector('meta[name="color-scheme"]')?.getAttribute("content")).toBe(
      "light dark",
    );
    const css = doc.querySelector("style")?.textContent;
    expect(css).toContain("max-width:100%;height:auto");
    expect(css).toContain("img.svg-fluid{width:100%}");
    expect(css).toContain('[data-theme="light"]{color-scheme:light}');
    expect(css).toContain('[data-theme="dark"]{color-scheme:dark}');
  });

  it.each([
    "",
    "not SVG",
    "<html/>",
    "<svg><rect></svg>",
    "<svg/><svg/>",
    '<svg xmlns="urn:other"/>',
    "<!DOCTYPE svg><svg/>",
    `<svg>${" ".repeat(256 * 1024)}</svg>`,
  ])("rejects invalid or unsupported input %#", (raw) => {
    expect(renderInlineSvg(raw)).toBeNull();
  });
});
