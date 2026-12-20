// PolyForm Noncommercial 1.0.0; see LICENSING.md.
// Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { StreamingSvg } from "./StreamingSvg";
import { advanceSvg, type SvgPreview } from "./streamingSvgPreview";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function readImage(url: string) {
  expect(url).toMatch(/^data:image\/svg\+xml;charset=utf-8,/);
  const raw = decodeURIComponent(url.slice(url.indexOf(",") + 1));
  const svg = new DOMParser().parseFromString(raw, "image/svg+xml").documentElement;
  expect(svg.namespaceURI).toBe("http://www.w3.org/2000/svg");
  return svg;
}

it("reveals children inside open groups across arbitrary token boundaries", () => {
  const source = `<?xml version="1.0"?>
    <svg viewBox="-5,0,90,30"><!-- " > </svg> --><g><g title='x > y'>
    <rect width="8"/><text title="a > b"><![CDATA[<fake/>]]>💡</text></g><g><path d="M`;
  let preview: SvgPreview | undefined;
  for (let length = 1; length <= source.length; length++) {
    preview = advanceSvg(source.slice(0, length), preview);
    if (length === source.indexOf("<text")) {
      expect(readImage(preview.url).querySelector("g > g > rect")).toBeTruthy();
    }
  }
  const svg = readImage(preview!.url);
  expect(svg.querySelector("text")?.textContent).toBe("<fake/>💡");
  expect(svg.querySelector("path")).toBeNull();
  expect(preview!.url).toBe(advanceSvg(source).url);
  const complete = advanceSvg(source + '0 1 L2 2"/></g></g></svg>', preview);
  expect(readImage(complete.url).querySelector("path")?.getAttribute("d")).toBe("M0 1 L2 2");
});

it("parses only the root once and prepares one image per batch of finished shapes", () => {
  const parse = vi.spyOn(DOMParser.prototype, "parseFromString");
  const encode = vi.spyOn(globalThis, "encodeURIComponent");
  const start = advanceSvg('<svg viewBox="0 0 12 3"><g>');
  const batch = advanceSvg(start.source + "<circle/>".repeat(124), start);
  const partial = advanceSvg(batch.source + '<path d="M 0 0', batch);
  expect(parse).toHaveBeenCalledOnce();
  expect(encode).toHaveBeenCalledTimes(3);
  expect(partial.url).toBe(batch.url);
  expect(readImage(batch.url).querySelectorAll("circle")).toHaveLength(124);
});

it.each([
  "<!DOCTYPE svg><svg><rect/>",
  '<svg xmlns="urn:other"><rect/>',
  '<svg><image href="https://invalid.example/a"/>',
  '<svg><use xlink:href="//invalid.example/a"/>',
  '<svg><style>@import "evil.css"</style><rect/>',
  '<svg><rect fill="url( https://invalid.example )"/>',
  "<svg><text>\ud800</text>",
  '<svg title="\udc00"><rect/>',
  "<svg>" + " ".repeat(256 * 1024) + "<rect/>",
])("withholds unsafe or unsupported image %#", (source) => {
  expect(advanceSvg(source).url).toBe("");
});

it("coalesces slow loads, retains the last success and ignores stale loads on rewrite", () => {
  const pending: HTMLImageElement[] = [];
  vi.stubGlobal("Image", function () {
    const image = document.createElement("img");
    pending.push(image);
    return image;
  });
  let source = '<svg viewBox="0 0 90 30"><defs><g id="mark"><rect/></g></defs>';
  const { container, rerender } = render(<StreamingSvg source={source} />);
  expect(container.querySelector("[data-inline-preview]")).toBeTruthy();
  expect(screen.getByRole("status")).toBeTruthy();
  expect(pending).toHaveLength(0);
  source += '<g><use href="#mark" fill="url(#paint)"/>';
  rerender(<StreamingSvg source={source} />);
  rerender(<StreamingSvg source={source + "<line/>"} />);
  source += "<line/><circle/>";
  rerender(<StreamingSvg source={source} />);
  expect(pending).toHaveLength(1);
  fireEvent.load(pending[0]);
  const image = screen.getByRole("img") as HTMLImageElement;
  expect(image.src).toBe(pending[0].src);
  expect(pending).toHaveLength(2);
  expect(readImage(pending[1].src).querySelector("circle")).toBeTruthy();
  expect(parseFloat(image.parentElement!.style.aspectRatio)).toBe(3);
  expect(readImage(image.src).querySelector("use")?.getAttribute("href")).toBe("#mark");
  expect(container.querySelector("svg, iframe")).toBeNull();
  source += "<ellipse/>";
  rerender(<StreamingSvg source={source} />);
  expect(pending).toHaveLength(2);
  fireEvent.error(pending[1]);
  expect(image.src).toBe(pending[0].src);
  expect(readImage(pending[2].src).querySelector("ellipse")).toBeTruthy();
  fireEvent.load(pending[2]);
  expect(screen.getByRole("img")).toBe(image);
  expect(image.src).toBe(pending[2].src);
  rerender(<StreamingSvg source={source + "<line/>"} />);
  rerender(<StreamingSvg source={source.replace("mark", "other")} />);
  expect(pending).toHaveLength(4);
  expect(screen.queryByRole("img")).toBeNull();
  fireEvent.load(pending[3]);
  expect(screen.queryByRole("img")).toBeNull();
  fireEvent.load(pending[4]);
  expect(screen.getByRole("img").getAttribute("src")).toBe(pending[4].src);
  rerender(<StreamingSvg source="<svg><pa" />);
  expect(screen.queryByRole("img")).toBeNull();
});
