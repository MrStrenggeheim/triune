// PolyForm Noncommercial 1.0.0; see LICENSING.md.
// Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).

export const SVG_NAMESPACE = "http://www.w3.org/2000/svg";
export const MAX_SVG_LENGTH = 256 * 1024;
export const SVG_IMAGE_PREFIX = "data:image/svg+xml;charset=utf-8,";

export function encodeSvg(svg: string) {
  try {
    return encodeURIComponent(svg);
  } catch {
    // A malformed UTF-16 sequence cannot be used in a data URL.
    return null;
  }
}

// Native Copy image uses the SVG's intrinsic dimensions, even when CSS sizes the <img>.
// Supply missing dimensions on the preview copy only and keep fluid layout in the wrapper.
function sizePreview(root: Element): boolean {
  const box = root
    .getAttribute("viewBox")
    ?.trim()
    .split(/[\s,]+/)
    .map(Number);
  if (box?.length !== 4 || !box.every(Number.isFinite)) return false;
  const [, , width, height] = box;
  if (width <= 0 || height <= 0) return false;

  const fixedPixels = (name: string) => {
    const value = root.getAttribute(name)?.trim();
    if (!value || value === "auto" || value.endsWith("%")) return undefined;
    return Number(value.replace(/px$/i, ""));
  };
  const fixedWidth = fixedPixels("width");
  const fixedHeight = fixedPixels("height");
  if (fixedWidth !== undefined && fixedHeight !== undefined) return false;

  // Keep small diagrams legible when pasted and bound the bitmap for large coordinate spaces.
  const longest = Math.max(width, height);
  const scale =
    fixedWidth !== undefined
      ? fixedWidth / width
      : fixedHeight !== undefined
        ? fixedHeight / height
        : Math.min(4096, Math.max(1024, longest)) / longest;
  if (!Number.isFinite(scale) || scale <= 0 || scale * longest > 4096) return false;
  if (fixedWidth === undefined) root.setAttribute("width", String(Math.max(1, width * scale)));
  if (fixedHeight === undefined) root.setAttribute("height", String(Math.max(1, height * scale)));
  return fixedWidth === undefined && fixedHeight === undefined;
}

/** Wrap SVG in a non-interactive image document, never insert it into the HTML DOM. */
export function renderInlineSvg(raw: string): string | null {
  if (raw.length > MAX_SVG_LENGTH || /<!DOCTYPE/i.test(raw)) return null;

  const document = new DOMParser().parseFromString(raw.trim(), "image/svg+xml");
  const root = document.documentElement;
  if (root.localName !== "svg" || document.querySelector("parsererror")) return null;
  if (root.namespaceURI !== SVG_NAMESPACE && root.namespaceURI !== null) return null;

  const title = Array.from(root.children).find(
    (child) => child.localName === "title" && child.namespaceURI === root.namespaceURI,
  );
  const alt = (title?.textContent?.trim() || "SVG figure")
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
  const fullWidth = sizePreview(root);

  // Accept ordinary SVG snippets that omit the namespace declaration.
  let svg = new XMLSerializer().serializeToString(root);
  if (root.namespaceURI === null) {
    if (root.hasAttribute("xmlns")) return null;
    svg = svg.replace(/^<svg(?=[\s/>])/, `<svg xmlns="${SVG_NAMESPACE}"`);
  }

  // Encoding keeps every author-controlled byte inside the image URL.
  // The browser's SVG image mode disables scripts, interaction and external resources.
  const encoded = encodeSvg(svg);
  if (encoded === null) return null;
  const source = SVG_IMAGE_PREFIX + encoded;

  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="color-scheme" content="light dark"><style>
html,body{margin:0;background:transparent}
.ta-root.svg-preview{color-scheme:light dark;background:transparent;min-width:0}
.svg-preview[data-theme="light"]{color-scheme:light}
.svg-preview[data-theme="dark"]{color-scheme:dark}
.svg-preview img{display:block;max-width:100%;height:auto;margin-inline:auto}
.svg-preview img.svg-fluid{width:100%}
.svg-preview[data-fit]{width:100vw}
.svg-preview[data-fit] img{max-height:round(down,var(--ta-max-body-height),1px);object-fit:contain}
</style></head><body><main class="ta-root svg-preview" data-ta-inline-svg><img${fullWidth ? ' class="svg-fluid"' : ""} src="${source}" alt="${alt}"></main></body></html>`;
}
