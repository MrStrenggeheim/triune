// PolyForm Noncommercial 1.0.0; see LICENSING.md.
// Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
import { encodeSvg, MAX_SVG_LENGTH, SVG_IMAGE_PREFIX, SVG_NAMESPACE } from "./inlineSvg";

function readRoot(tag: string) {
  const root = new DOMParser().parseFromString(tag + "</svg>", "image/svg+xml").documentElement;
  if (root.localName !== "svg") return;
  if (root.hasAttribute("xmlns") && root.namespaceURI !== SVG_NAMESPACE) return;
  const box = root
    .getAttribute("viewBox")
    ?.trim()
    .split(/[\s,]+/)
    .map(Number);
  const [width, height] =
    box?.length === 4
      ? box.slice(2)
      : [Number(root.getAttribute("width")), Number(root.getAttribute("height"))];
  return {
    tag: root.namespaceURI ? tag : tag.replace(/^<svg/, `<svg xmlns="${SVG_NAMESPACE}"`),
    ratio: width > 0 && height > 0 && Number.isFinite(width / height) ? width / height : 2,
  };
}

// Only local paint servers and fragment references belong in the static preview.
// The browser's isolated SVG image mode remains the security boundary.
const external = /\b(?:href|src)\s*=\s*["'](?!#)|xml:base\s*=|@import|url\(\s*(?!["']?#|\s)/i;
const drawable = /^(?:circle|ellipse|image|line|path|polygon|polyline|rect|text|tspan|use)$/;
const definition = /^(?:defs|clipPath|mask|marker|pattern|symbol|filter)$/;

function initial() {
  return {
    source: "",
    root: undefined as ReturnType<typeof readRoot>,
    stack: [] as string[],
    start: -1,
    quote: "",
    until: "",
    styleStart: 0,
    end: 0,
    encoded: "",
    url: "",
    stopped: false,
  };
}

export type SvgPreview = ReturnType<typeof initial>;

/** Advance over the new suffix once. Only the image copy gets temporary closing tags. */
export function advanceSvg(source: string, previous?: SvgPreview): SvgPreview {
  if (source.length > MAX_SVG_LENGTH) return initial();
  const prior = previous && source.startsWith(previous.source) ? previous : initial();
  const next = { ...prior, source, stack: [...prior.stack] };
  if (prior.stopped) return next;
  if (/<!DOCTYPE/i.test(source.slice(Math.max(0, prior.source.length - 8)))) {
    return { ...next, stopped: true };
  }
  let end = prior.end;
  let depth = 0;
  for (let index = prior.source.length; index < source.length; index++) {
    const char = source[index];
    if (next.start < 0) {
      if (char === "<") next.start = index;
      else if (!next.root && !/\s/.test(char)) return { ...next, stopped: true };
      continue;
    }
    if (next.until) {
      if (char === ">" && source.endsWith(next.until, index + 1)) {
        next.start = -1;
        next.until = "";
      }
      continue;
    }
    if (next.quote) {
      if (char === next.quote) next.quote = "";
      continue;
    }
    if (char === '"' || char === "'") next.quote = char;
    const length = index - next.start + 1;
    if (length === 4 && source.startsWith("<!--", next.start)) next.until = "-->";
    if (length === 9 && source.startsWith("<![CDATA[", next.start)) next.until = "]]>";
    if (char !== ">") continue;

    const tag = source.slice(next.start, index + 1);
    next.start = -1;
    if (!next.root && /^<\?xml\s/.test(tag) && tag.endsWith("?>")) continue;
    const match = /^<(\/?)([\w:.-]+)(?=[\s/>])/.exec(tag);
    if (!match || external.test(tag)) return { ...next, stopped: true };
    const [, close, name] = match;
    if (!next.root) {
      if (name !== "svg" || close) return { ...next, stopped: true };
      next.root = readRoot(tag);
      if (!next.root) return { ...next, stopped: true };
      const encoded = encodeSvg(next.root.tag);
      if (encoded === null) return { ...next, stopped: true };
      next.encoded = SVG_IMAGE_PREFIX + encoded;
      next.end = index + 1;
      end = next.end;
    }
    if (close) {
      if (next.stack.pop() !== name) return { ...next, stopped: true };
      if (name === "style" && external.test(source.slice(next.styleStart, index))) {
        return { ...next, stopped: true };
      }
    } else if (!tag.endsWith("/>")) {
      if (next.stack.length >= 64) return { ...next, stopped: true };
      if (name === "style") next.styleStart = index + 1;
      next.stack.push(name);
      continue;
    }
    // Include real closers of the latest drawable's ancestors, excluding later open tags.
    if (
      next.stack.length < depth ||
      (drawable.test(name) && !next.stack.some((ancestor) => definition.test(ancestor)))
    ) {
      end = index + 1;
      depth = next.stack.length;
    }
    if (!next.stack.length) {
      next.stopped = true;
      break;
    }
  }
  if (end > next.end) {
    const encoded = encodeSvg(source.slice(next.end, end));
    if (encoded === null) return { ...next, stopped: true };
    next.encoded += encoded;
    next.end = end;
    const closing = next.stack
      .slice(0, depth)
      .reverse()
      .map((open) => `</${open}>`)
      .join("");
    next.url = next.encoded + encodeURIComponent(closing);
  }
  return next;
}
