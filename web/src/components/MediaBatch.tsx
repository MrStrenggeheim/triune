// PolyForm Noncommercial 1.0.0; see LICENSING.md.
// Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
import { createContext, useContext, useLayoutEffect, useRef, type ReactNode } from "react";
import { normalizeAttachmentContent } from "@/lib/chatAttachments";
import { IMAGE_PREVIEW_MAX_HEIGHT } from "./ImageLightbox";
import { isAttachmentVideo } from "./imageGallery";
import Markdown from "react-markdown";
import { isPathologicalMarkdownText } from "@/lib/markdownText";
import { workspaceImageSource } from "./ai-elements/streamdown-security";
import "./mediaBatch.css";

const MediaBatchContext = createContext(false);
export const useMediaBatch = () => useContext(MediaBatchContext);

const MIN_MEDIA_CARD_WIDTH = 144;
const MIN_SHARED_PREVIEW_HEIGHT = 128;
const PREVIEW_BORDER_WIDTH = 2;

interface BatchPreview {
  ratio: number;
  framed?: boolean;
  fittedHeight?: number;
}

function previewWidth({ ratio, framed }: BatchPreview, height: number) {
  return ratio * height + (framed ? PREVIEW_BORDER_WIDTH : 0);
}

export function fitMediaBatch(previews: readonly BatchPreview[], width: number, gap: number) {
  const minimum = Math.min(width, MIN_MEDIA_CARD_WIDTH);
  const cardWidth = (preview: BatchPreview, height: number) =>
    Math.max(minimum, previewWidth(preview, height));
  const rows: BatchPreview[][] = [];
  let minimumRowWidth = 0;
  for (const preview of previews) {
    const minimumCardWidth = cardWidth(preview, MIN_SHARED_PREVIEW_HEIGHT);
    if (!rows.length || minimumRowWidth + gap + minimumCardWidth > width) {
      rows.push([preview]);
      minimumRowWidth = minimumCardWidth;
    } else {
      rows[rows.length - 1].push(preview);
      minimumRowWidth += gap + minimumCardWidth;
    }
  }
  return rows.flatMap((row, rowIndex) => {
    const available = width - gap * (row.length - 1);
    let height =
      row.length === 1
        ? Math.min(
            row[0].fittedHeight ?? IMAGE_PREVIEW_MAX_HEIGHT,
            Math.max(0, width - previewWidth(row[0], 0)) / row[0].ratio,
          )
        : IMAGE_PREVIEW_MAX_HEIGHT;
    const fits = (candidateHeight: number) =>
      row.reduce((total, preview) => total + cardWidth(preview, candidateHeight), 0) <= available;
    if (row.length > 1 && !fits(height)) {
      let lower = MIN_SHARED_PREVIEW_HEIGHT;
      for (let step = 0; step < 16; step++) {
        const middle = (height + lower) / 2;
        if (fits(middle)) lower = middle;
        else height = middle;
      }
      height = lower;
    }
    const widths = row.map((preview) => Math.min(width, Math.floor(cardWidth(preview, height))));
    const remaining = available - widths.reduce((total, card) => total + card, 0);
    return widths.map((card, index) => ({
      width: card,
      height,
      endMargin: rowIndex < rows.length - 1 && index === row.length - 1 ? remaining : 0,
    }));
  });
}

/** Fit previews in DOM order while retaining their message and viewer ownership. */
export function MediaBatch({ children }: { children: ReactNode }) {
  const batchRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const batch = batchRef.current;
    if (!batch) return;
    let rowEnds: HTMLElement[] = [];
    const fit = () => {
      rowEnds.forEach((element) => element.style.removeProperty("margin-inline-end"));
      rowEnds = [];
      const cards = Array.from(batch.querySelectorAll<HTMLElement>("[data-media-preview]"));
      if (cards.length === 0) {
        batch.style.removeProperty("--media-batch-preferred-width");
        return;
      }
      const gap = parseFloat(getComputedStyle(batch).columnGap) || 0;
      const previews = cards.map((card) => ({
        ratio: Number(card.dataset.mediaPreview),
        framed: card.classList.contains("chat-attachment-media"),
        fittedHeight: Number(card.dataset.mediaFittedHeight) || undefined,
      }));
      // Keep shrink-wrapped message bubbles responsive after the cards have narrowed.
      const preferredWidth = previews.reduce(
        (total, preview) =>
          total + Math.max(MIN_MEDIA_CARD_WIDTH, previewWidth(preview, IMAGE_PREVIEW_MAX_HEIGHT)),
        gap * Math.max(0, cards.length - 1),
      );
      batch.style.setProperty("--media-batch-preferred-width", `${Math.ceil(preferredWidth)}px`);
      const width = batch.getBoundingClientRect().width;
      if (width <= 0) return;
      const fitted = fitMediaBatch(previews, width, gap);
      const sections = cards.map((card) => {
        const section = card.closest<HTMLElement>('[data-testid="assistant-text-section"]');
        return section?.parentElement === batch ? section : null;
      });
      const flattenedSections = new Set(
        sections.filter((section) => section && getComputedStyle(section).display === "contents"),
      );
      cards.forEach((card, index) => {
        const size = fitted[index];
        card.style.setProperty("--media-batch-width", `${size.width}px`);
        card.style.setProperty("--media-batch-height", `${size.height}px`);
        const section = sections[index];
        const itemId = section && flattenedSections.has(section) && section.dataset.searchItemId;
        if (size.endMargin > 0) {
          const flexItem = section && !flattenedSections.has(section) ? section : card;
          // Reserve this row's remaining space so the next preview wraps.
          flexItem.style.marginInlineEnd = `${size.endMargin}px`;
          rowEnds.push(flexItem);
        }
        // Display tracking needs a measurable box when the message wrapper has none.
        if (itemId) card.dataset.convergenceItemId = itemId;
        else card.removeAttribute("data-convergence-item-id");
      });
    };
    fit();
    const resize = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(fit);
    resize?.observe(batch);
    const mutations = new MutationObserver(fit);
    mutations.observe(batch, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["data-media-preview", "data-media-fitted-height"],
    });
    return () => {
      resize?.disconnect();
      mutations.disconnect();
      rowEnds.forEach((element) => element.style.removeProperty("margin-inline-end"));
    };
  }, []);

  return (
    <MediaBatchContext.Provider value={true}>
      <div
        ref={batchRef}
        data-media-batch
        className="not-prose my-2 flex min-w-0 max-w-full flex-wrap items-start gap-2"
        role="group"
        aria-label="Media previews"
      >
        {children}
      </div>
    </MediaBatchContext.Provider>
  );
}

export function isVisualAttachment(value: unknown): boolean {
  const attachment = normalizeAttachmentContent(value);
  return (
    !attachment.error &&
    (["image", "image_url", "input_image"].includes(attachment.type ?? "") ||
      /\.(png|jpe?g|gif|webp|avif|svg|bmp|ico)$/i.test(attachment.filename ?? "") ||
      (attachment.image_url ?? attachment.file_data)?.startsWith("data:image/") ||
      isAttachmentVideo(attachment.filename ?? "", attachment.image_url ?? attachment.file_data))
  );
}

/** Group consecutive visual entries without moving any intervening content. */
export function groupAdjacentMedia<T>(items: readonly T[], isVisual: (item: T) => boolean): T[][] {
  const groups: T[][] = [];
  let visual = false;
  for (const item of items) {
    const nextVisual = isVisual(item);
    if (nextVisual && visual) groups[groups.length - 1].push(item);
    else groups.push([item]);
    visual = nextVisual;
  }
  return groups;
}

/** Keep tiny images at natural pixels inside a proportioned 256px batch slot. */
export function mediaPreviewSize(
  size: { width: number; height: number } | undefined,
  batched: boolean,
) {
  if (!size || !batched) return size;
  return {
    width: (size.width / size.height) * IMAGE_PREVIEW_MAX_HEIGHT,
    height: IMAGE_PREVIEW_MAX_HEIGHT,
  };
}

/** Render existing attachment components unchanged; do not flatten across messages or text. */
export function MediaBatchItems<T>({
  items,
  renderItem,
  isVisual = isVisualAttachment,
}: {
  items: readonly T[];
  renderItem: (item: T, index: number) => ReactNode;
  isVisual?: (item: T) => boolean;
}) {
  const batched = useMediaBatch();
  if (batched) return items.map(renderItem);
  let index = 0;
  return groupAdjacentMedia(items, isVisual).map((group) => {
    const start = index;
    const children = group.map((item) => renderItem(item, index++));
    return group.length > 1 && isVisual(group[0]) ? (
      <MediaBatch key={start}>{children}</MediaBatch>
    ) : (
      <span key={start} className="contents">
        {children}
      </span>
    );
  });
}

interface MarkdownNode {
  type: string;
  children?: MarkdownNode[];
  value?: string;
  url?: string;
  identifier?: string;
}

const visualMarkdownCache = new Map<string, boolean>();
let cachedMarkdownCharacters = 0;

/** Classify complete Markdown through the same syntax parser, never by stripping prose. */
export function isVisualOnlyMarkdown(text: string): boolean {
  if (!text.includes("![") || isPathologicalMarkdownText(text)) return false;
  const cached = visualMarkdownCache.get(text);
  if (cached !== undefined) return cached;
  let visual = false;
  const classify = () => (tree: MarkdownNode) => {
    const nodes = tree.children ?? [];
    const definitions = new Set(
      nodes
        .filter((node) => node.type === "definition" && node.url && workspaceImageSource(node.url))
        .map((node) => node.identifier),
    );
    const image = (node: MarkdownNode) =>
      (node.type === "image" && !!node.url && workspaceImageSource(node.url) !== null) ||
      (node.type === "imageReference" && definitions.has(node.identifier));
    const rendered = nodes.filter((node) => node.type !== "definition");
    visual =
      rendered.length > 0 &&
      rendered.every(
        (node) =>
          node.type === "paragraph" &&
          node.children?.some(image) &&
          node.children.every(
            (child) => image(child) || (child.type === "text" && !child.value?.trim()),
          ),
      );
  };
  // Markdown's synchronous export parses and returns elements without mounting or fetching.
  Markdown({ children: text, remarkPlugins: [classify], allowedElements: [], skipHtml: true });
  while (visualMarkdownCache.size >= 64 || cachedMarkdownCharacters + text.length > 131072) {
    const oldest = visualMarkdownCache.keys().next().value;
    if (oldest === undefined) break;
    visualMarkdownCache.delete(oldest);
    cachedMarkdownCharacters -= oldest.length;
  }
  visualMarkdownCache.set(text, visual);
  cachedMarkdownCharacters += text.length;
  return visual;
}

/** Attachments and authored image Markdown can share a slot without losing their message wrapper. */
export function isVisualOnlyMessage(text: string, attachments: readonly unknown[] = []): boolean {
  if (!attachments.every(isVisualAttachment)) return false;
  return text.trim() ? isVisualOnlyMarkdown(text) : attachments.length > 0;
}

/** Blank lines between adjacent preview-only paragraphs do not split a media run. */
export function remarkMediaBatches() {
  return (tree: MarkdownNode) => {
    const imageOnly = (node: MarkdownNode) =>
      node.type === "paragraph" &&
      !!node.children?.some((child) => child.type === "image" || child.type === "imageReference") &&
      node.children.every(
        (child) =>
          child.type === "image" ||
          child.type === "imageReference" ||
          (child.type === "text" && !child.value?.trim()),
      );
    const children: MarkdownNode[] = [];
    for (const node of tree.children ?? []) {
      const previous = children.at(-1);
      if (previous && imageOnly(previous) && imageOnly(node))
        previous.children!.push({ type: "text", value: " " }, ...node.children!);
      else children.push(node);
    }
    tree.children = children;
  };
}
