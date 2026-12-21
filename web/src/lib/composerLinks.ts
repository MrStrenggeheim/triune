// Triune additions: PolyForm Noncommercial 1.0.0; see LICENSING.md.
export interface ComposerLink {
  start: number;
  token: string;
  href: string;
  label: string;
}

const httpScheme = /^https?:\/\//i;
const urlEnd = /[\s\p{Cc}<>"`\\\uFFFC]/u;
const bareBoundary = /[\s([{>"'“‘\uFFFC]/;
const markdownLabel = /\[((?:\\[^\r\n]|[^[\]\\\r\n])*)\]\([ \t]*/y;
const angleDestination = /[^\s\p{Cc}<>"`\\\uFFFC]+(?=>)/uy;
const markdownEnd = /(?:[ \t]+(?:"[^"\r\n]*"|'[^'\r\n]*'|\([^()\r\n]*\)))?[ \t]*\)/y;

function webUrl(href: string): URL | undefined {
  if (!httpScheme.test(href) || /^[/?#]/.test(href.slice(href.indexOf("://") + 3))) {
    return undefined;
  }
  try {
    const url = new URL(href);
    if (url.hostname && !url.username && !url.password) return url;
  } catch {
    // Keep an incomplete or invalid destination editable as text.
  }
  return undefined;
}

// Match the transcript's repo#number caption and pull-request icon convention.
export function composerPullRequestLabel(url: URL): string | undefined {
  if (url.protocol !== "https:" || url.hostname !== "github.com") return undefined;
  const match = url.pathname.match(/^\/[^/]+\/([^/]+)\/pull\/(\d+)\/?$/);
  return match ? `${match[1]}#${match[2]}` : undefined;
}

function rawLinkLabel(href: string): string {
  const address = href.replace(httpScheme, "");
  return address.length <= 24 ? address : address.split(/[/?#]/, 1)[0];
}

function urlSpanEnd(text: string, start: number, bare: boolean): number {
  const closing: string[] = [];
  let end = start;
  for (; end < text.length; end++) {
    const character = text[end];
    if (urlEnd.test(character)) break;
    if (character === "(") closing.push(")");
    else if (bare && character === "[") closing.push("]");
    else if (bare && character === "{") closing.push("}");
    else if (character === ")" || (bare && (character === "]" || character === "}"))) {
      if (closing.pop() !== character) break;
    }
  }
  return end;
}

function markdownDestination(text: string, start: number) {
  const wrapped = text[start] === "<";
  const hrefStart = start + Number(wrapped);
  angleDestination.lastIndex = hrefStart;
  if (wrapped && !angleDestination.test(text)) return undefined;
  const hrefEnd = wrapped ? angleDestination.lastIndex : urlSpanEnd(text, hrefStart, false);
  markdownEnd.lastIndex = hrefEnd + Number(wrapped);
  if (markdownEnd.test(text)) {
    return { href: text.slice(hrefStart, hrefEnd), end: markdownEnd.lastIndex };
  }
  return undefined;
}

/** Find display-only links by their exact UTF-16 ranges in the plain draft. */
export function inlineComposerLinks(text: string, includeTrailing = true): ComposerLink[] {
  if (!/https?:\/\//i.test(text)) return [];
  const links: ComposerLink[] = [];
  const markers =
    /^ {0,3}(?:> ?)*(?:(`{3,})[^`\r\n]*|(~{3,})[^\r\n]*)(?=\r?$)|`+|\uFFFC[^\uFFFC\s]+\uFFFC|\[|<|https?:\/\//gim;
  // Pair equal-length backtick runs in one pass so unmatched runs don't rescan the draft.
  const codeEnds = new Map<number, number>();
  const previousTicks = new Map<number, number>();
  for (const ticks of text.matchAll(/`+/g)) {
    const length = ticks[0].length;
    const previous = previousTicks.get(length);
    if (previous !== undefined) codeEnds.set(previous, ticks.index + length);
    previousTicks.set(length, ticks.index);
  }
  const add = (start: number, end: number, href: string, label?: string) => {
    const url = webUrl(href);
    if (url) {
      links.push({
        start,
        token: text.slice(start, end),
        href,
        label: label || composerPullRequestLabel(url) || rawLinkLabel(href),
      });
    }
  };

  // A clipboard URL parsed on its own can legitimately end in punctuation.
  if (includeTrailing && httpScheme.test(text) && !urlEnd.test(text)) {
    add(0, text.length, text);
    return links;
  }

  for (let match = markers.exec(text); match; match = markers.exec(text)) {
    const start = match.index;
    const marker = match[0];
    const delimiter = match[1] ?? match[2];
    if (delimiter) {
      const closingFence = new RegExp(
        `^ {0,3}(?:> ?)*${delimiter[0]}{${delimiter.length},}[ \\t]*(?=\\r?$)`,
        "gm",
      );
      closingFence.lastIndex = markers.lastIndex;
      markers.lastIndex = closingFence.exec(text) ? closingFence.lastIndex : text.length;
    } else if (marker.startsWith("`")) {
      markers.lastIndex = codeEnds.get(start) ?? markers.lastIndex;
    } else if (marker === "[") {
      markdownLabel.lastIndex = start;
      const label = markdownLabel.exec(text);
      if (!label) continue;
      const destination = markdownDestination(text, markdownLabel.lastIndex);
      if (!destination) {
        markers.lastIndex = urlSpanEnd(text, markdownLabel.lastIndex, false);
        continue;
      }
      markers.lastIndex = destination.end;
      if (text[start - 1] !== "!" && text[start - 1] !== "\\" && !label[1].includes("\uFFFC")) {
        add(start, destination.end, destination.href, label[1]);
      }
    } else if (marker === "<") {
      angleDestination.lastIndex = start + 1;
      const destination = angleDestination.exec(text);
      if (destination) {
        markers.lastIndex = angleDestination.lastIndex + 1;
        if (text[start - 1] !== "\\") add(start, markers.lastIndex, destination[0]);
      }
    } else if (httpScheme.test(marker) && (start === 0 || bareBoundary.test(text[start - 1]))) {
      const end = urlSpanEnd(text, markers.lastIndex, true);
      markers.lastIndex = end;
      if (!includeTrailing && end === text.length) continue;
      let href = text.slice(start, end);
      // Bare prose punctuation is ambiguous. Keep query/fragment suffixes verbatim.
      if (!/[?#]/.test(href)) href = href.replace(/[.,:;!?…'’”]+$/, "");
      add(start, start + href.length, href);
    }
  }
  return links;
}
