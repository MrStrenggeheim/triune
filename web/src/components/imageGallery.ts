// PolyForm Noncommercial 1.0.0; see LICENSING.md.
// Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
import type { AnyBlock } from "@/lib/blocks";
import type { ConversationItem } from "@/lib/conversationItems";
import { normalizeAttachmentContent, type ChatAttachmentContent } from "@/lib/chatAttachments";
import { readChatFileMarkdown } from "@/lib/chatFileCards";
import { splitArtifactMarkdown } from "@/artifacts/artifactProtocol";
import { fetchSessionItemsPage } from "@/lib/sessionsApi";
import { isAllowedRemoteImageSource, parseSessionFileSource } from "@/lib/remoteImagePolicy";
import { isVideoFile } from "@/lib/video";

export const MAX_ATTACHMENT_PREVIEW_BYTES = 50 * 1024 * 1024;

export interface GalleryMedia {
  id: string;
  source: string;
  alt: string;
  kind?: "video";
  filename?: string;
  itemId?: string | null;
  sessionId: string;
  position?: number;
  occurrence?: number;
  uploadReceipt?: boolean;
}

/** Match by the session-scoped upload URL. Intentional repeated deliveries keep their own slots. */
function preferDeliveredMedia(images: GalleryMedia[]): GalleryMedia[] {
  if (!images.some((image) => image.uploadReceipt)) return images;
  const delivered = new Set(
    images.filter((image) => !image.uploadReceipt).map((image) => image.source),
  );
  return images.filter((image) => !image.uploadReceipt || !delivered.has(image.source));
}

export function isAttachmentVideo(filename: string, inline?: string): boolean {
  return isVideoFile(filename) || !!inline?.startsWith("data:video/");
}

/** Same captured file/reference endpoints as ChatAttachment; never use the current workspace. */
export function galleryAttachmentSource(
  sessionId: string,
  attachment?: ChatAttachmentContent,
  reference?: string,
  itemId?: string | null,
): string | undefined {
  const file = normalizeAttachmentContent(attachment);
  if (file.error || file.file_id?.startsWith("pending:")) return undefined;
  const base = `/v1/sessions/${encodeURIComponent(sessionId)}`;
  if (file.file_id) return `${base}/resources/files/${encodeURIComponent(file.file_id)}/content`;
  const inline = file.image_url ?? file.file_data;
  if (isAttachmentVideo(file.filename ?? "", inline)) {
    return inline?.startsWith("data:video/") ? inline : undefined;
  }
  if (inline?.startsWith("data:image/")) return inline;
  if (inline && isAllowedRemoteImageSource(inline)) return inline;
  if (!reference) return undefined;
  if (reference.startsWith("data:image/")) return reference;
  if (isAllowedRemoteImageSource(reference)) return reference;
  let path = reference;
  if (/^file:/i.test(reference)) {
    try {
      const fileUrl = new URL(reference);
      if (fileUrl.hostname || fileUrl.search || fileUrl.hash) return undefined;
      path = decodeURIComponent(fileUrl.pathname);
      if (!path.startsWith("/") || path.startsWith("//") || path === "/" || /[?#]/.test(path))
        return undefined;
    } catch {
      return undefined;
    }
  }
  const stored = parseSessionFileSource(path);
  if (stored) return stored.sessionId === sessionId ? stored.path : undefined;
  if (/^(?:[a-z][\w+.-]*:|\/\/)/i.test(path) || !itemId) return undefined;
  return `${base}/attachments/references/${encodeURIComponent(itemId)}?${new URLSearchParams({ path })}`;
}

export async function galleryImagesFromItems(
  sessionId: string,
  items: readonly ConversationItem[],
): Promise<GalleryMedia[]> {
  if (
    !items.some(
      (item) =>
        "content" in item &&
        Array.isArray(item.content) &&
        item.content.some((block) => typeof block?.text === "string" && block.text.includes("![")),
    )
  ) {
    return extractGalleryImages(sessionId, items);
  }
  // Reuse the installed Markdown lexer: it handles code fences, reference images and nested labels.
  const [{ MarkdownManager }, { splitWorkspaceFileCitation }] = await Promise.all([
    import("@tiptap/markdown"),
    import("./ai-elements/streamdown-security"),
  ]);
  const parser = new MarkdownManager({ extensions: [] }).instance;
  return extractGalleryImages(sessionId, items, (text, add) => {
    parser.walkTokens(parser.lexer(text), (token) => {
      if (token.type !== "image") return;
      let reference = token.href;
      if (!/^(?:data:image\/|file:|https?:\/\/)/i.test(reference)) {
        if (/[?#]/.test(reference)) return;
        try {
          const decoded = decodeURIComponent(reference);
          if (!splitWorkspaceFileCitation(decoded).hasPosition) reference = decoded;
        } catch {
          // A literal percent is a valid captured filename.
        }
      }
      add(
        reference,
        token.text || token.href.split("/").at(-1) || "Image",
        token.href.startsWith("data:") ? undefined : token.href.split(/[\\/]/).at(-1),
      );
    });
  });
}

function extractGalleryImages(
  sessionId: string,
  items: readonly ConversationItem[],
  markdown?: (
    text: string,
    add: (reference: string, alt: string, filename?: string) => void,
  ) => void,
): GalleryMedia[] {
  const images: GalleryMedia[] = [];
  for (const item of items) {
    const raw = item as unknown as Record<string, unknown>;
    if (raw.is_meta === true) continue;
    const native =
      raw.type === "native_tool" && raw.item && typeof raw.item === "object"
        ? (raw.item as Record<string, unknown>)
        : raw;
    const content = Array.isArray(raw.content) ? raw.content : [];
    const attachments = Array.isArray(native.omnigent_attachments)
      ? native.omnigent_attachments
      : [];
    let ordinal = 0;
    const occurrences = new Map<string, number>();
    const add = (
      source: string | undefined,
      alt: string,
      filename?: string,
      kind?: "video",
      uploadReceipt = false,
    ) => {
      if (!source) return;
      const occurrence = occurrences.get(source) ?? 0;
      occurrences.set(source, occurrence + 1);
      images.push({
        id: `${item.id}:${ordinal++}`,
        source,
        alt,
        filename,
        itemId: item.id,
        sessionId,
        position: item.position,
        occurrence,
        kind,
        ...(uploadReceipt ? { uploadReceipt } : {}),
      });
    };
    const addFile = (file: ChatAttachmentContent, reference?: string) => {
      const filename = file.filename ?? reference?.split(/[\\/]/).at(-1);
      const data = file.image_url ?? file.file_data;
      const video = isAttachmentVideo(filename ?? "", data);
      if (
        video ||
        file.type === "input_image" ||
        file.type === "output_image" ||
        /\.(png|jpe?g|gif|webp|avif|svg|bmp|ico)$/i.test(filename ?? "") ||
        data?.startsWith("data:image/")
      )
        add(
          galleryAttachmentSource(sessionId, file, reference, item.id),
          filename || (video ? "Attached video" : "Attached image"),
          filename,
          video ? "video" : undefined,
          raw.phase === "commentary" && !!file.file_id,
        );
    };
    const addMarkdown = (text: string) => {
      if (text.includes("![")) {
        markdown?.(text, (reference, alt, filename) =>
          add(galleryAttachmentSource(sessionId, undefined, reference, item.id), alt, filename),
        );
      }
    };
    for (const block of [...content, ...attachments]) {
      if (!block || typeof block !== "object") continue;
      const value = block as Record<string, unknown>;
      if (
        (value.type === "input_text" || value.type === "output_text") &&
        typeof value.text === "string"
      ) {
        if (
          raw.role === "assistant" &&
          value.type === "output_text" &&
          value.text.includes("triune-file")
        ) {
          const { cards } = readChatFileMarkdown(value.text, sessionId);
          if (!cards.size) {
            addMarkdown(value.text);
            continue;
          }
          for (const part of splitArtifactMarkdown(value.text, { fileCards: cards })) {
            if (part.kind === "files") {
              for (const card of part.cards) addFile(card.attachment ?? {}, card.reference);
            } else if (part.kind === "markdown") addMarkdown(part.text);
          }
        } else addMarkdown(value.text);
      } else {
        addFile(normalizeAttachmentContent(value));
      }
    }
  }
  return preferDeliveredMedia(images);
}

/** Convert only persisted transcript content, including rows outside the mounted viewport. */
export function galleryItemsFromBlocks(blocks: readonly AnyBlock[]): ConversationItem[] {
  const items = new Map<
    string,
    { id: string; position?: number; role?: string; phase?: string; content: unknown[] }
  >();
  for (const block of blocks) {
    const { itemId, position } = block.ctx;
    if (!itemId || itemId.startsWith("live:")) continue;
    let content: readonly unknown[];
    switch (block.type) {
      case "user_message":
        if (block.isMeta || block.pending) continue;
        content = block.content;
        break;
      case "text_done":
        content = [{ type: "output_text", text: block.fullText }, ...(block.attachments ?? [])];
        break;
      case "native_tool":
        if (!Array.isArray(block.data.omnigent_attachments)) continue;
        content = block.data.omnigent_attachments;
        break;
      case "file":
        content = [{ type: "output_file", file_id: block.fileId, filename: block.filename }];
        break;
      default:
        continue;
    }
    const item = items.get(itemId);
    if (item) item.content.push(...content);
    else
      items.set(itemId, {
        id: itemId,
        position,
        role: block.type === "text_done" ? "assistant" : undefined,
        phase: block.type === "text_done" ? block.phase : undefined,
        content: [...content],
      });
  }
  return [...items.values()] as ConversationItem[];
}

export function galleryAttachmentSeeds(sessionId: string, items: readonly ConversationItem[]) {
  return extractGalleryImages(sessionId, items);
}

/** Each request is bounded; publish pages as they arrive without mounting transcript rows. */
export async function loadChatGallery(
  sessionId: string,
  signal: AbortSignal,
  onPage?: (page: GalleryMedia[]) => void,
): Promise<GalleryMedia[]> {
  let cursor: string | undefined;
  const seen = new Set<string>();
  const pages: GalleryMedia[][] = [];
  for (;;) {
    signal.throwIfAborted();
    // Every cursor depends on the preceding page.
    // oxlint-disable-next-line no-await-in-loop
    const page = await fetchSessionItemsPage(sessionId, { olderThan: cursor, limit: 100, signal });
    signal.throwIfAborted();
    // oxlint-disable-next-line no-await-in-loop
    const images = await galleryImagesFromItems(sessionId, page.items);
    signal.throwIfAborted();
    pages.unshift(images);
    onPage?.(images);
    if (!page.hasMore) break;
    const next = page.items[0]?.id;
    if (!next || seen.has(next)) throw new Error("Media history returned an invalid cursor.");
    seen.add(next);
    cursor = next;
  }
  return preferDeliveredMedia(pages.flat());
}

export function galleryImageKey(image: GalleryMedia): string {
  return JSON.stringify([image.itemId, image.source, image.occurrence ?? 0]);
}

/** Older pages prepend; canonical positions also place live and already loaded rows. */
export function mergeGalleryImages(older: GalleryMedia[], newer: GalleryMedia[]): GalleryMedia[] {
  const images = new Map<string, GalleryMedia>();
  for (const image of [...older, ...newer]) {
    const key = galleryImageKey(image);
    if (!images.has(key)) images.set(key, image);
  }
  return preferDeliveredMedia([...images.values()]).sort(
    (a, b) => (a.position ?? Infinity) - (b.position ?? Infinity),
  );
}

export function gallerySwipe(
  dx: number,
  dy: number,
  zoom: number,
): "previous" | "next" | "dismiss" | null {
  if (zoom > 1) return null;
  if (Math.abs(dx) >= 56 && Math.abs(dx) > Math.abs(dy) * 1.5) return dx < 0 ? "next" : "previous";
  if (Math.abs(dy) >= 80 && Math.abs(dy) > Math.abs(dx) * 1.5) return "dismiss";
  return null;
}
