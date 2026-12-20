// Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
import Markdown from "react-markdown";
import type { ChatFileCard } from "@/lib/chatFileCards";
import { isUploadId } from "@/lib/remoteImagePolicy";

export interface ArtifactReference {
  file_id: string;
  title?: string;
}

type FigureFormat = "triune-figure" | "triune-svg";

export type ArtifactMarkdownPart =
  | { kind: "markdown"; text: string; offset: number }
  | { kind: "artifact"; reference: ArtifactReference; offset: number }
  | { kind: "files"; cards: ChatFileCard[]; offset: number }
  | { kind: "vega-lite"; source: string; markdown: string; offset: number }
  | { kind: "streaming-svg"; source: string; offset: number }
  | { kind: "figure"; format: FigureFormat; source: string; html: string; offset: number };

export function parseArtifactReference(source: string): ArtifactReference | null {
  if (source.length > 4096) return null;
  try {
    const value: unknown = JSON.parse(source);
    if (!value || typeof value !== "object" || Array.isArray(value)) return null;
    const item = value as Record<string, unknown>;
    if (Object.keys(item).some((key) => key !== "file_id" && key !== "title")) return null;
    if (!isUploadId(item.file_id)) return null;
    if (item.title !== undefined && (typeof item.title !== "string" || item.title.length > 256))
      return null;
    return {
      file_id: item.file_id,
      ...(typeof item.title === "string" ? { title: item.title } : {}),
    };
  } catch {
    return null;
  }
}

/** Resolve ambiguous indentation and HTML examples with the same parser as file cards. */
function rootCodeLines(text: string) {
  const lines = new Set<number>();
  interface MarkdownNode {
    type: string;
    children?: MarkdownNode[];
    position?: { start: { line: number } };
  }
  const inspect = () => (tree: MarkdownNode) => {
    for (const node of tree.children ?? [])
      if (node.type === "code" && node.position) lines.add(node.position.start.line);
  };
  Markdown({ children: text, remarkPlugins: [inspect], allowedElements: [], skipHtml: true });
  return lines;
}

/** Only complete fences reach a renderer. An open assistant SVG can preview its raw body. */
export function splitArtifactMarkdown(
  text: string,
  renderFigure?: (source: string, format: FigureFormat) => string | null,
  fileCards?: ReadonlyMap<number, ChatFileCard>,
  streamingSvg = false,
): ArtifactMarkdownPart[] {
  const parts: ArtifactMarkdownPart[] = [];
  const lines = [...text.matchAll(/[^\n]*(?:\n|$)/g)].filter((line) => line[0]);
  let markdownStart = 0;
  let possibleHtmlBlock = false;
  let rootLines: Set<number> | undefined;
  function appendPart(part: ArtifactMarkdownPart) {
    if (part.offset > markdownStart)
      parts.push({
        kind: "markdown",
        text: text.slice(markdownStart, part.offset),
        offset: markdownStart,
      });
    parts.push(part);
  }

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (/^ {0,3}</.test(line[0])) possibleHtmlBlock = true;
    const opening = line[0].match(/^ {0,3}(`{3,}|~{3,})([^\r\n]*)\r?\n?$/);
    if (!opening || (opening[1][0] === "`" && opening[2].includes("`"))) continue;
    const closing = new RegExp(`^ {0,3}${opening[1][0]}{${opening[1].length},}[ \\t]*\\r?\\n?$`);
    let end = index + 1;
    while (end < lines.length && !closing.test(lines[end][0])) end += 1;
    const offset = line.index!;
    const bodyStart = offset + line[0].length;
    const language = opening[2].trim();
    if (
      language === "triune-svg" &&
      renderFigure &&
      (possibleHtmlBlock || line[0].startsWith("  "))
    ) {
      // The last opening line is enough to classify a growing fence, regardless of its body size.
      rootLines ??= rootCodeLines(end === lines.length ? text.slice(0, bodyStart) : text);
      if (!rootLines.has(index + 1)) {
        index = end;
        continue;
      }
    }
    if (end === lines.length) {
      if (streamingSvg && renderFigure && language === "triune-svg" && line[0].endsWith("\n")) {
        appendPart({ kind: "streaming-svg", source: text.slice(bodyStart), offset });
        return parts;
      }
      break;
    }
    const source = text.slice(bodyStart, lines[end].index);
    const card = language === "triune-file" ? fileCards?.get(offset) : undefined;
    if (card) {
      const previous = parts.at(-1);
      if (previous?.kind === "files" && !text.slice(markdownStart, offset).trim()) {
        previous.cards.push(card);
      } else {
        appendPart({ kind: "files", cards: [card], offset });
      }
      markdownStart = lines[end].index! + lines[end][0].length;
      index = end;
      continue;
    }
    const reference = language === "triune-artifact" ? parseArtifactReference(source) : null;
    const format = language === "triune-figure" || language === "triune-svg" ? language : null;
    const html = format && renderFigure?.(source, format);
    const part: ArtifactMarkdownPart | null = reference
      ? { kind: "artifact", reference, offset }
      : html && format
        ? { kind: "figure", format, source, html, offset }
        : renderFigure && language === "vega-lite"
          ? {
              kind: "vega-lite",
              source,
              markdown: text.slice(offset, lines[end].index! + lines[end][0].length),
              offset,
            }
          : null;
    if (part) {
      appendPart(part);
      markdownStart = lines[end].index! + lines[end][0].length;
    }
    index = end;
  }
  if (markdownStart < text.length || parts.length === 0)
    parts.push({ kind: "markdown", text: text.slice(markdownStart), offset: markdownStart });
  return parts;
}

export const ARTIFACT_STATE_BYTES = 16 * 1024;

export function serializeArtifactState(value: unknown): string | null {
  try {
    const serialized = JSON.stringify(value);
    return serialized && new TextEncoder().encode(serialized).length <= ARTIFACT_STATE_BYTES
      ? serialized
      : null;
  } catch {
    return null;
  }
}
