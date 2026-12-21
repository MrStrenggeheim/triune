// Triune additions: PolyForm Noncommercial 1.0.0; see LICENSING.md.
interface Range {
  from: number;
  to: number;
}

export interface MarkdownRange extends Range {
  kind: "quote" | "code" | "fence";
  language?: string;
}

const quotePrefix = /^(?: {0,3}>[ \t]?)+/;
const fenceMarker = /^ {0,3}(`{3,}|~{3,})(.*)$/;

function codeSpans(text: string, offset: number, ranges: MarkdownRange[]) {
  const runs = [...text.matchAll(/`+/g)];
  const nextRun = new Map<number, number>();
  const closing = new Map<number, number>();
  for (let index = runs.length - 1; index >= 0; index--) {
    const length = runs[index][0].length;
    const next = nextRun.get(length);
    if (next !== undefined) closing.set(index, next);
    nextRun.set(length, index);
  }
  for (let index = 0; index < runs.length; index++) {
    const from = runs[index].index;
    const end = closing.get(index);
    if (end === undefined) continue;
    let before = from;
    while (text[before - 1] === "\\") before--;
    if ((from - before) % 2 !== 0) continue;
    ranges.push({
      from: offset + from,
      to: offset + runs[end].index + runs[end][0].length,
      kind: "code",
    });
    index = end;
  }
}

/** Match only the syntax that receives treatment in the source editor. */
export function composerMarkdown(text: string): MarkdownRange[] {
  if (!/[`~>]/.test(text)) return [];
  const ranges: MarkdownRange[] = [];
  let fence: (Range & { marker: string; depth: number; language: string }) | undefined;
  let prose: (Range & { depth: number }) | undefined;
  const finishProse = () => {
    if (prose) codeSpans(text.slice(prose.from, prose.to), prose.from, ranges);
    prose = undefined;
  };
  let offset = 0;
  for (const line of text.split("\n")) {
    const from = offset;
    offset += line.length + 1;
    const prefix = line.match(quotePrefix)?.[0] ?? "";
    const depth = prefix.replace(/[^>]/g, "").length;
    const body = line.slice(prefix.length);
    const match = body.match(fenceMarker);
    if (fence && depth < fence.depth) fence = undefined;
    if (fence) {
      if (
        from >= fence.to &&
        depth === fence.depth &&
        match &&
        match[1][0] === fence.marker[0] &&
        match[1].length >= fence.marker.length &&
        !match[2].trim()
      ) {
        ranges.push({ from: fence.from, to: offset - 1, kind: "fence", language: fence.language });
        fence = undefined;
      }
      continue;
    }
    if (prefix) ranges.push({ from, to: offset - 1, kind: "quote" });
    const opensFence = match && (match[1][0] === "~" || !match[2].includes("`"));
    if (opensFence || !body.trim() || prose?.depth !== depth) finishProse();
    if (opensFence) {
      fence = {
        from,
        to: offset,
        marker: match[1],
        depth,
        language: match[2].trim().split(/\s/, 1)[0],
      };
    } else if (body.trim()) {
      if (prose) prose.to = offset - 1;
      else prose = { from: from + prefix.length, to: offset - 1, depth };
    }
  }
  finishProse();
  return ranges;
}

export function isLargeComposerPaste(text: string) {
  return text.length >= 2_000 || text.split("\n", 12).length === 12;
}
