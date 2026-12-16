// PolyForm Noncommercial 1.0.0; see LICENSING.md.
// Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
import Markdown from "react-markdown";
import { isPathologicalMarkdownText } from "./markdownText";
import { isUploadId, parseSessionFileSource, sessionFileLink } from "./remoteImagePolicy";

export type ChatFileCard =
  | { reference: string; attachment?: never }
  | { attachment: { file_id: string; filename: string }; reference?: never };

function validName(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.trim().length > 0 &&
    value !== "." &&
    value !== ".." &&
    !/[\\/]/.test(value) &&
    !Array.from(value).some((char) => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127)
  );
}

function parseCard(source: string): ChatFileCard | null {
  if (source.length > 8192) return null;
  let value: unknown;
  try {
    value = JSON.parse(source);
  } catch {
    return null;
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const { path, file_id, name } = value as Record<string, unknown>;
  const fields = Object.keys(value).length;
  if (fields === 2 && isUploadId(file_id) && validName(name) && name.length <= 256)
    return { attachment: { file_id, filename: name } };
  if (fields !== 1 || typeof path !== "string" || parseSessionFileSource(path)) return null;
  // Only a captured workspace path can reach the reference API. Never reinterpret a URL as a file.
  const absolute = path.match(/^(?:\/|[A-Za-z]:[\\/])/);
  if (!absolute || (path.startsWith("/") && path.includes("\\"))) return null;
  const segments = path.slice(absolute[0].length).split(/[\\/]/);
  return segments.every(validName) ? { reference: path } : null;
}

interface MarkdownNode {
  type: string;
  children?: MarkdownNode[];
  lang?: string;
  meta?: string;
  value?: string;
  url?: string;
  position?: { start: { offset?: number }; end: { offset?: number } };
}

/** Match only root code blocks. Markdown parsers also emit code nodes for unclosed fences. */
export function readChatFileMarkdown(text: string, sessionId: string) {
  const cards = new Map<number, ChatFileCard>();
  const uploads = new Set<string>();
  if (!isPathologicalMarkdownText(text)) {
    const inspect = () => (tree: MarkdownNode) => {
      function visitLink(node: MarkdownNode) {
        if (node.type === "link" && node.url) {
          const file = sessionFileLink(node.url, sessionId);
          if (file) uploads.add(file.fileId);
        }
        node.children?.forEach(visitLink);
      }
      for (const node of tree.children ?? []) {
        visitLink(node);
        if (node.type !== "code" || node.lang !== "triune-file" || node.meta || !node.value)
          continue;
        const start = node.position?.start.offset;
        const end = node.position?.end.offset;
        if (start === undefined || end === undefined) continue;
        const block = text.slice(start, end);
        const opening = block.match(/^(`{3,}|~{3,})/)?.[0];
        const closing = block.slice(block.lastIndexOf("\n") + 1).trim();
        if (!opening || !closing.startsWith(opening) || !/^(`+|~+)$/.test(closing)) continue;
        const card = parseCard(node.value);
        if (!card) continue;
        cards.set(text.lastIndexOf("\n", start - 1) + 1, card);
        if (card.attachment) uploads.add(card.attachment.file_id);
      }
    };
    Markdown({ children: text, remarkPlugins: [inspect], allowedElements: [], skipHtml: true });
  }
  return { cards, uploads };
}
