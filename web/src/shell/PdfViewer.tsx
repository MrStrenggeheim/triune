import { readPreviewRange } from "@/lib/previewBytes";
import { ContentSkeleton } from "@/components/ui/loading";
// Modified for Triune.
import { FileSelectionMenu } from "./FileSelectionMenu";
// Render a PDF inline via react-pdf using authenticated ranges or a complete Blob.
//
// The pages render in a scrollable column fit to the container width, with a
// small toolbar for zoom and page count. This module is lazy-loaded from
// CodeViewer, so the react-pdf/pdf.js bundle and its worker only load when a PDF
// is actually opened.
//
// Comment support: text-layer selections open the comments panel (same flow as
// code/markdown/HTML). Saved comments paint browser-only highlight overlays on
// top of the rendered pages — nothing is written into the PDF bytes.

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Document, Page, pdfjs } from "react-pdf";
import type { PDFDocumentProxy, PDFPageProxy } from "pdfjs-dist";
import { useVirtualizer } from "@tanstack/react-virtual";
import "react-pdf/dist/Page/AnnotationLayer.css";
import "react-pdf/dist/Page/TextLayer.css";
import {
  ChevronLeftIcon,
  ChevronRightIcon,
  MinusIcon,
  PanelLeftIcon,
  PlusIcon,
} from "lucide-react";
import { fileContentToBlob, type FileContentResponse } from "@/hooks/useFileContent";
import type { Comment } from "@/hooks/useComments";
import { useCanEdit } from "@/hooks/usePermissions";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { SegmentedControl, SegmentedControlItem } from "@/components/ui/segmented-control";
import type { PdfDestination } from "@/lib/fileDocumentDestination";
import { cn } from "@/lib/utils";
import type { ActiveSelection } from "./codeViewerHelpers";
import {
  commentsMatchOffsets,
  decodePdfAnchor,
  encodePdfAnchor,
  findPageElement,
  getPageNumber,
  getSelectionNormalizedRects,
  highlightRectsForPage,
} from "./pdfCommentHelpers";
import { TruncatedBanner } from "./TruncatedBanner";
import { FileViewNotice } from "./FileViewNotice";
import "./pdfViewer.css";

// Point pdf.js at its worker via a real Worker instance, mirroring
// monacoSetup.ts. Only the `new Worker(new URL(..., import.meta.url))` pattern
// gets emitted as a content-hashed asset by BOTH Vite (standalone) and the
// embed library build (which the embedding application's bundler then re-emits). A
// `workerSrc` string — whether from `?url` or `new URL(...).toString()` — is
// treated as a generic asset and INLINED as a `data:` URL in the embed lib
// build; the browser can't load a module worker from a data: URL, which is why
// managed triune failed to render PDFs.
//
// Eager at module scope, but this module is lazy-loaded (only when a PDF opens,
// via CodeViewer) so the worker is created once and reused for the app
// lifetime. It bypasses pdf.js's fake-worker fallback, so a restrictive worker
// CSP or a non-Worker environment (jsdom) throws on import — importing tests
// must mock this module (CodeViewer.test.tsx already mocks ./PdfViewer).
// The app's pdfjs-dist must match react-pdf's; Dependabot skips it (.github/dependabot.yml).
pdfjs.GlobalWorkerOptions.workerPort = new Worker(
  new URL("pdfjs-dist/build/pdf.worker.min.mjs", import.meta.url),
  { type: "module" },
);

const MIN_SCALE = 0.5;
const MAX_SCALE = 3;
const SCALE_STEP = 0.25;
const EMPTY_COMMENTS: Comment[] = [];

// The canvas owns the painted pixels. PDF.js otherwise keeps decoded scans in
// its page cache after scrolling, even once react-pdf has discarded the canvas.
function releaseRaster(page: PDFPageProxy) {
  page.cleanup();
}

interface FloatingAnchor {
  x: number;
  y: number;
  selection: ActiveSelection;
}

export interface PdfViewerProps {
  data: FileContentResponse;
  conversationId: string;
  active?: boolean;
  destination?: PdfDestination;
  onPageChange?: (page: number) => void;
  comments?: Comment[];
  activeSelection?: ActiveSelection | null;
  onSetActiveSelection?: (sel: ActiveSelection | null) => void;
}

type PdfOutline = Awaited<ReturnType<PDFDocumentProxy["getOutline"]>>;
type PdfPageSizes = Record<number, { width: number; height: number }>;

// Include the gutter in each stride. Unknown pages use a portrait estimate until mounted.
function pageLayout(count: number, sizes: PdfPageSizes, fittedWidth?: number) {
  const starts = [0];
  for (let page = 1; page <= count; page++) {
    const size = sizes[page] ?? { width: 612, height: 792 };
    starts.push(starts[page - 1] + ((fittedWidth ?? size.width) * size.height) / size.width + 16);
  }
  function indexAt(offset: number) {
    let low = 0;
    let high = count;
    while (low + 1 < high) {
      const mid = Math.floor((low + high) / 2);
      if (starts[mid] <= offset) low = mid;
      else high = mid;
    }
    return low;
  }
  return { starts, indexAt };
}

function rasterDensity(width: number, height: number, pages: number) {
  return Math.min(
    window.devicePixelRatio || 1,
    8192 / Math.max(width, height),
    Math.sqrt(24_000_000 / pages / width / height),
  );
}

async function pageForPdfDestination(
  document: PDFDocumentProxy,
  destination: string | unknown[],
): Promise<number | undefined> {
  const target =
    typeof destination === "string" ? await document.getDestination(destination) : destination;
  const page = target?.[0];
  if (typeof page === "number" && Number.isSafeInteger(page) && page >= 0) return page + 1;
  if (
    page &&
    typeof page === "object" &&
    "num" in page &&
    "gen" in page &&
    typeof page.num === "number" &&
    typeof page.gen === "number"
  ) {
    return (await document.getPageIndex({ num: page.num, gen: page.gen })) + 1;
  }
  return undefined;
}

function PdfOutlineList({
  outline,
  onSelect,
}: {
  outline: PdfOutline;
  onSelect: (destination: string | unknown[]) => void;
}) {
  return (
    <ul className="min-w-0 space-y-0.5">
      {outline.map((item, index) => (
        // eslint-disable-next-line react/no-array-index-key -- A PDF outline has immutable ordering and no entry IDs.
        <li key={`${index}:${item.title}`} className="min-w-0">
          {item.dest ? (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="w-full min-w-0 justify-start"
              onClick={() => onSelect(item.dest!)}
            >
              <span className="truncate">{item.title}</span>
            </Button>
          ) : (
            <span className="block truncate px-2 py-1 text-sm text-muted-foreground">
              {item.title}
            </span>
          )}
          {!!item.items.length && (
            <div className="pl-2">
              <PdfOutlineList outline={item.items} onSelect={onSelect} />
            </div>
          )}
        </li>
      ))}
    </ul>
  );
}

function PdfPageThumbnails({
  document,
  currentPage,
  pageSizes,
  onSelect,
  measure,
}: {
  document: PDFDocumentProxy;
  currentPage: number;
  pageSizes: PdfPageSizes;
  onSelect: (page: number) => void;
  measure: (page: number, viewport: { width: number; height: number }) => void;
}) {
  const list = useRef<HTMLDivElement>(null);
  const rows = useVirtualizer({
    count: document.numPages,
    getScrollElement: () => list.current,
    estimateSize: () => 136,
    overscan: 3,
  });
  useEffect(() => {
    rows.scrollToIndex(currentPage - 1, { align: "auto" });
  }, [currentPage, rows]);
  return (
    <div ref={list} className="min-h-0 flex-1 overflow-y-auto p-1" aria-label="Page thumbnails">
      <div className="relative" style={{ height: rows.getTotalSize() }}>
        {rows.getVirtualItems().map(({ index, key, start }) => {
          const page = index + 1;
          const size = pageSizes[page];
          const thumbnailWidth = size ? Math.min(64, (96 * size.width) / size.height) : 64;
          return (
            <Button
              key={key}
              type="button"
              variant={page === currentPage ? "secondary" : "ghost"}
              size="sm"
              aria-label={`Go to page ${page}`}
              aria-current={page === currentPage ? "page" : undefined}
              className="absolute inset-x-0 h-32 flex-col gap-1 overflow-hidden p-1"
              style={{ top: start }}
              onClick={() => onSelect(page)}
            >
              <div
                className="pointer-events-none flex h-24 items-center overflow-hidden"
                aria-hidden
              >
                <Page
                  pdf={document}
                  pageNumber={page}
                  width={thumbnailWidth}
                  renderMode={size ? "canvas" : "none"}
                  devicePixelRatio={1}
                  onRenderSuccess={releaseRaster}
                  onLoadSuccess={(loaded) => measure(page, loaded.getViewport({ scale: 1 }))}
                  renderTextLayer={false}
                  renderAnnotationLayer={false}
                  loading={null}
                />
              </div>
              <span className="tabular-nums">{page}</span>
            </Button>
          );
        })}
      </div>
    </div>
  );
}

function centered(message: string, tone: "muted" | "error" = "muted") {
  return (
    <div
      className={
        tone === "error"
          ? "flex items-center justify-center p-8 text-destructive text-ui"
          : "flex items-center justify-center p-8 text-muted-foreground text-ui"
      }
    >
      {message}
    </div>
  );
}

function PdfCommentHighlights({
  page,
  comments,
  activeSelection,
  onCommentClick,
}: {
  page: number;
  comments: Comment[];
  activeSelection: ActiveSelection | null;
  onCommentClick: (comment: Comment) => void;
}) {
  const highlights = highlightRectsForPage(page, comments, activeSelection);
  if (highlights.length === 0) return null;

  return (
    <div className="pdf-comment-layer" aria-hidden>
      {highlights.map((h) =>
        h.rects.map((rect) => (
          <div
            key={`${h.key}-${rect.x}-${rect.y}-${rect.w}-${rect.h}`}
            className={cn("pdf-comment", h.active && "pdf-comment-active")}
            style={{
              left: `${rect.x * 100}%`,
              top: `${rect.y * 100}%`,
              width: `${rect.w * 100}%`,
              height: `${rect.h * 100}%`,
            }}
            onClick={(e) => {
              e.stopPropagation();
              if (h.comment) onCommentClick(h.comment);
            }}
          />
        )),
      )}
    </div>
  );
}

export function PdfViewer({
  data,
  conversationId,
  active = true,
  destination,
  onPageChange,
  comments = EMPTY_COMMENTS,
  activeSelection = null,
  onSetActiveSelection,
}: PdfViewerProps) {
  const canEdit = useCanEdit(conversationId);
  const [numPages, setNumPages] = useState(0);
  const [pdfDocument, setDocument] = useState<PDFDocumentProxy | null>(null);
  const [currentPage, setCurrentPage] = useState(1);
  const [pageField, setPageField] = useState("1");
  const [anchor, setAnchor] = useState({ index: 0, fraction: 0 });
  const lastScrollLayout = useRef<ReturnType<typeof pageLayout> | null>(null);
  const [sidebar, setSidebar] = useState<"pages" | "outline" | null>(null);
  const [outline, setOutline] = useState<PdfOutline | null>(null);
  const [navigationError, setNavigationError] = useState("");
  const lastDestination = useRef<PdfDestination | null>(null);
  const [errored, setErrored] = useState(false);
  const [scale, setScale] = useState(1);
  const containerRef = useRef<HTMLDivElement>(null);
  const [containerWidth, setContainerWidth] = useState<number | null>(null);
  const [floating, setFloating] = useState<FloatingAnchor | null>(null);
  const [opened, setOpened] = useState(active);
  if (active && !opened) setOpened(true);
  const [pageSizes, setPageSizes] = useState<PdfPageSizes>({});

  const commentsRef = useRef(comments);
  commentsRef.current = comments;
  const onSetActiveSelectionRef = useRef(onSetActiveSelection);
  onSetActiveSelectionRef.current = onSetActiveSelection;
  const activeSelectionRef = useRef(activeSelection);
  activeSelectionRef.current = activeSelection;
  const scrolledSelectionRef = useRef<ActiveSelection | null>(null);

  // PDF.js transfers its buffers, so each load needs fresh initial bytes.
  const pdfFile = useMemo(() => {
    if (data.truncated) return null;
    const source = data.pdfSource;
    if (!source) return fileContentToBlob(data);
    if (source.first.length === source.total)
      return new Blob([source.first.slice()], { type: "application/pdf" });
    const controller = new AbortController();
    const range = new pdfjs.PDFDataRangeTransport(source.total, source.first.slice(), true);
    // A flat page tree can trigger one simultaneous lookup per page at open.
    const pending: [number, number][] = [];
    let reading = 0;
    range.abort = () => {
      pending.length = 0;
      controller.abort();
    };
    const readNext = async () => {
      if (reading >= 6 || !pending.length || controller.signal.aborted) return;
      const [start, stop] = pending.shift()!;
      reading++;
      try {
        const { bytes } = await readPreviewRange(
          source.url,
          start,
          stop,
          controller.signal,
          source,
        );
        if (!controller.signal.aborted) range.onDataRange(start, bytes);
      } catch {
        if (!controller.signal.aborted) {
          range.abort();
          setErrored(true);
          setDocument(null);
        }
      } finally {
        reading--;
        void readNext();
      }
    };
    range.requestDataRange = (start, stop) => {
      if (controller.signal.aborted) return;
      pending.push([start, stop]);
      void readNext();
    };
    // Keep PDF.js's 64 KiB lookup granularity after the initial 256 KiB read.
    // Larger chunks pull entire scans when page dictionaries sit between images.
    return { range, disableStream: true, disableAutoFetch: true };
  }, [data]);

  useLayoutEffect(() => {
    setErrored(!!data.truncated);
    setNumPages(0);
    setDocument(null);
    setOutline(null);
    setAnchor({ index: 0, fraction: 0 });
    setCurrentPage(1);
    lastDestination.current = null;
    setPageSizes({});
  }, [data]);

  useEffect(() => {
    setPageField(String(currentPage));
    if (active && numPages) onPageChange?.(currentPage);
  }, [active, currentPage, numPages, onPageChange]);

  const goToPage = useCallback(
    (page: number) => {
      if (!Number.isSafeInteger(page) || page < 1 || page > numPages) return false;
      setCurrentPage(page);
      setPageField(String(page));
      lastScrollLayout.current = null;
      setAnchor({ index: page - 1, fraction: 0 });
      setNavigationError("");
      return true;
    },
    [numPages],
  );

  useEffect(() => {
    if (!active || !pdfDocument || !destination || lastDestination.current === destination) return;
    let cancelled = false;
    async function jump(pdf: PDFDocumentProxy, target: PdfDestination) {
      const page =
        "page" in target
          ? target.page
          : await pageForPdfDestination(pdf, target.name).catch(() => undefined);
      if (cancelled) return;
      lastDestination.current = target;
      if (!page || !goToPage(page))
        setNavigationError("The linked PDF destination could not be found.");
    }
    void jump(pdfDocument, destination);
    return () => {
      cancelled = true;
    };
  }, [active, destination, pdfDocument, goToPage]);

  useEffect(() => {
    if (!active || sidebar !== "outline" || !pdfDocument || outline !== null) return;
    let cancelled = false;
    void pdfDocument.getOutline().then(
      (items) => {
        if (!cancelled) setOutline(items ?? []);
      },
      () => {
        if (!cancelled) {
          setOutline([]);
          setNavigationError("The PDF outline could not be loaded.");
        }
      },
    );
    return () => {
      cancelled = true;
    };
  }, [active, pdfDocument, outline, sidebar]);

  // Measure the container so pages fit its width (minus padding) at scale 1.
  useEffect(() => {
    const el = containerRef.current;
    if (!active || !el || typeof ResizeObserver === "undefined") return;
    const measure = () => {
      if (el.clientWidth > 32) setContainerWidth(el.clientWidth);
      setHeight(el.clientHeight);
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [active]);

  // 32px accounts for the horizontal padding around the page column.
  const pageWidth = useMemo(
    () => (containerWidth ? Math.max(0, containerWidth - 32) * scale : undefined),
    [containerWidth, scale],
  );

  const [containerHeight, setHeight] = useState(0);
  const layout = useMemo(
    () => pageLayout(numPages, pageSizes, pageWidth),
    [numPages, pageSizes, pageWidth],
  );
  // Choose the visible pages and restore the scroll offset from the same
  // page-relative position. Using the old pixel offset mounts unrelated
  // pages during zoom and can clamp a distant jump to the old scroll height.
  const anchorIndex = Math.min(anchor.index, Math.max(0, numPages - 1));
  const top = numPages
    ? layout.starts[anchorIndex] +
      anchor.fraction * (layout.starts[anchorIndex + 1] - layout.starts[anchorIndex])
    : 0;
  useLayoutEffect(() => {
    const container = containerRef.current;
    if (!active || !container || lastScrollLayout.current === layout) return;
    lastScrollLayout.current = layout;
    container.scrollTop = top;
  }, [active, anchor, layout, top]);
  const first = Math.max(0, anchorIndex - 1);
  const end = Math.min(numPages, layout.indexAt(top + containerHeight) + 2);
  const measurePage = useCallback(
    (page: number, { width, height }: { width: number; height: number }) => {
      if (!(width > 0 && height > 0 && Number.isFinite(width + height))) return;
      setPageSizes((old) =>
        old[page]?.width === width && old[page]?.height === height
          ? old
          : { ...old, [page]: { width, height } },
      );
    },
    [],
  );

  const zoomOut = () => setScale((s) => Math.max(MIN_SCALE, s - SCALE_STEP));
  const zoomIn = () => setScale((s) => Math.min(MAX_SCALE, s + SCALE_STEP));
  const resetZoom = () => setScale(1);

  const handleCommentClick = useCallback((comment: Comment) => {
    onSetActiveSelectionRef.current?.({
      start_index: comment.start_index,
      end_index: comment.end_index,
      anchor_content: comment.anchor_content ?? "",
      comment_id: comment.id,
    });
    setFloating(null);
  }, []);

  // Scroll the page containing the active comment into view.
  useEffect(() => {
    if (!active || !numPages || scrolledSelectionRef.current === activeSelection) return;
    scrolledSelectionRef.current = activeSelection;
    if (!activeSelection) return;
    const commentAnchor = decodePdfAnchor(activeSelection.anchor_content);
    if (!commentAnchor) return;
    const pageEl = containerRef.current?.querySelector(
      `[data-page-number="${commentAnchor.page}"]`,
    ) as HTMLElement | null;
    if (pageEl) pageEl.scrollIntoView({ block: "center" });
    else goToPage(commentAnchor.page);
  }, [active, activeSelection, numPages, goToPage]);

  // Drop the native selection once our overlay covers it — otherwise the app
  // theme's ::selection highlight stacks underneath and looks misaligned.
  useEffect(() => {
    if (!active || !activeSelection) return;
    const sel = window.getSelection();
    if (sel && !sel.isCollapsed) sel.removeAllRanges();
  }, [active, activeSelection]);

  // Capture text-layer selections and show the floating "Add comment" button.
  useEffect(() => {
    const container = containerRef.current;
    if (!active || !container || !onSetActiveSelection) return;

    const handleMouseUp = (e: MouseEvent) => {
      const sel = window.getSelection();
      if (!sel || sel.rangeCount === 0) return;
      const range = sel.getRangeAt(0);

      if (sel.isCollapsed) {
        if (!container.contains(range.commonAncestorContainer)) return;
        // Highlight overlays activate comments on click; don't clear here.
        if ((e.target as Element).closest(".pdf-comment")) return;
        onSetActiveSelectionRef.current?.(null);
        setFloating(null);
        return;
      }

      if (!canEdit) return;
      if (!container.contains(range.commonAncestorContainer)) return;
      const text = sel.toString();
      if (!text.trim()) return;

      const pageEl = findPageElement(range.commonAncestorContainer, container);
      if (!pageEl) return;
      const rects = getSelectionNormalizedRects(range, pageEl);
      if (rects.length === 0) return;

      const page = getPageNumber(pageEl);
      const selection = encodePdfAnchor(page, rects, text);

      const existing = commentsRef.current.find(
        (c) => c.status === "draft" && commentsMatchOffsets(selection, c),
      );
      if (existing) {
        onSetActiveSelectionRef.current?.({
          start_index: existing.start_index,
          end_index: existing.end_index,
          anchor_content: existing.anchor_content ?? "",
          comment_id: existing.id,
        });
        setFloating(null);
        return;
      }

      const firstRect = range.getClientRects()[0] ?? range.getBoundingClientRect();
      setFloating({
        x: firstRect.left,
        y: firstRect.top - 6,
        selection,
      });
    };

    container.addEventListener("mouseup", handleMouseUp);
    return () => container.removeEventListener("mouseup", handleMouseUp);
  }, [active, canEdit, onSetActiveSelection]);

  // Dismiss the floating button on mousedown outside or scroll.
  useEffect(() => {
    if (!active) return;
    const handleMouseDown = (e: MouseEvent) => {
      if (!(e.target as HTMLElement).closest("[data-add-comment-btn]")) setFloating(null);
    };
    const handleScroll = () => setFloating(null);
    document.addEventListener("mousedown", handleMouseDown);
    window.addEventListener("scroll", handleScroll, true);
    return () => {
      document.removeEventListener("mousedown", handleMouseDown);
      window.removeEventListener("scroll", handleScroll, true);
    };
  }, [active]);

  useEffect(() => {
    setFloating(null);
  }, [scale, data]);

  if (errored) {
    const body = centered(
      data.truncated
        ? "PDF is too large to preview (truncated by the server)."
        : "Unable to render PDF. Reopen the file or download the original.",
    );
    if (!data.truncated) return body;
    return (
      <div className="flex h-full flex-col">
        <TruncatedBanner />
        {body}
      </div>
    );
  }

  return (
    <div
      className="flex h-full min-h-0 flex-col"
      onKeyDown={(event) => {
        if (
          !active ||
          event.defaultPrevented ||
          event.altKey ||
          event.ctrlKey ||
          event.metaKey ||
          event.shiftKey
        )
          return;
        if (
          (event.target as HTMLElement).closest("input, textarea, select, [contenteditable=true]")
        )
          return;
        const delta =
          event.key === "ArrowLeft" || event.key === "PageUp"
            ? -1
            : event.key === "ArrowRight" || event.key === "PageDown"
              ? 1
              : 0;
        if (delta && goToPage(currentPage + delta)) event.preventDefault();
      }}
    >
      <div className="workspace-control-header flex shrink-0 items-center justify-between gap-1 border-b border-border px-2">
        <div className="flex min-w-0 items-center gap-0.5">
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            disabled={!numPages}
            aria-label="PDF sidebar"
            aria-expanded={sidebar !== null}
            onClick={() => setSidebar((previous) => (previous ? null : "pages"))}
          >
            <PanelLeftIcon />
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            aria-label="Previous page"
            disabled={currentPage <= 1}
            onClick={() => goToPage(currentPage - 1)}
          >
            <ChevronLeftIcon />
          </Button>
          <form
            className="flex min-w-0 items-center gap-1"
            onSubmit={(event) => {
              event.preventDefault();
              if (!goToPage(Number(pageField))) {
                setPageField(String(currentPage));
                setNavigationError(`Enter a page number from 1 to ${numPages}.`);
              }
            }}
          >
            <Input
              aria-label="Page number"
              inputMode="numeric"
              value={pageField}
              disabled={!numPages}
              className="h-7 w-10 px-1 text-center tabular-nums"
              onChange={(event) => setPageField(event.target.value)}
              onBlur={() => setPageField(String(currentPage))}
            />
            <span
              className="shrink-0 text-xs text-muted-foreground tabular-nums"
              aria-label={`of ${numPages} pages`}
            >
              {numPages > 0 ? `/ ${numPages}` : ""}
            </span>
          </form>
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            aria-label="Next page"
            disabled={currentPage >= numPages}
            onClick={() => goToPage(currentPage + 1)}
          >
            <ChevronRightIcon />
          </Button>
        </div>
        <div className="flex items-center gap-1">
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            aria-label="Zoom out"
            disabled={scale <= MIN_SCALE}
            onClick={zoomOut}
          >
            <MinusIcon className="size-4" />
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            aria-label="Reset zoom"
            title="Reset zoom"
            disabled={scale === 1}
            onClick={resetZoom}
            className="w-12 tabular-nums text-muted-foreground"
          >
            {Math.round(scale * 100)}%
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            aria-label="Zoom in"
            disabled={scale >= MAX_SCALE}
            onClick={zoomIn}
          >
            <PlusIcon className="size-4" />
          </Button>
        </div>
      </div>

      {active && navigationError && <FileViewNotice path={data.path} message={navigationError} />}
      <div className="flex min-h-0 flex-1">
        {active && sidebar && pdfDocument && (
          <aside
            className="flex w-36 max-w-[45%] min-w-0 flex-col border-r border-border bg-card"
            aria-label="PDF navigation"
          >
            <SegmentedControl aria-label="PDF sidebar content" className="mx-auto my-1">
              <SegmentedControlItem
                label="Pages"
                active={sidebar === "pages"}
                onClick={() => setSidebar("pages")}
              >
                Pages
              </SegmentedControlItem>
              <SegmentedControlItem
                label="Outline"
                active={sidebar === "outline"}
                onClick={() => setSidebar("outline")}
              >
                Outline
              </SegmentedControlItem>
            </SegmentedControl>
            {sidebar === "pages" ? (
              <PdfPageThumbnails
                document={pdfDocument}
                currentPage={currentPage}
                pageSizes={pageSizes}
                measure={measurePage}
                onSelect={goToPage}
              />
            ) : (
              <div className="min-h-0 flex-1 overflow-auto p-1">
                {outline === null ? (
                  <ContentSkeleton label="Loading outline…" rows={3} />
                ) : outline.length ? (
                  <PdfOutlineList
                    outline={outline}
                    onSelect={(target) => {
                      void pageForPdfDestination(pdfDocument, target).then(
                        (page) => {
                          if (!page || !goToPage(page))
                            setNavigationError("The PDF outline destination could not be found.");
                        },
                        () => setNavigationError("The PDF outline destination could not be found."),
                      );
                    }}
                  />
                ) : (
                  <p className="px-1 py-2 text-xs text-muted-foreground">No document outline.</p>
                )}
              </div>
            )}
          </aside>
        )}
        <div
          ref={containerRef}
          style={{ overflowAnchor: "none" }}
          className="pdf-viewer relative min-h-0 min-w-0 flex-1 overflow-auto bg-muted/30 p-4"
          tabIndex={0}
          aria-label="PDF document"
          onScroll={(event) => {
            if (!numPages || !active) return;
            const container = event.currentTarget;
            const offset = Math.max(0, container.scrollTop);
            const index = layout.indexAt(offset);
            const start = layout.starts[index];
            setAnchor({ index, fraction: (offset - start) / (layout.starts[index + 1] - start) });
            const bottom =
              container.scrollTop > 0 &&
              container.scrollHeight - container.clientHeight - container.scrollTop <= 1;
            setCurrentPage(
              bottom
                ? numPages
                : 1 +
                    layout.indexAt(container.scrollTop + Math.min(container.clientHeight / 3, 120)),
            );
          }}
        >
          {opened && pdfFile && (
            <Document
              file={pdfFile}
              onLoadSuccess={(doc) => {
                setNumPages(doc.numPages);
                setDocument(doc);
              }}
              onItemClick={({ pageNumber }) => goToPage(pageNumber)}
              onLoadError={() => setErrored(true)}
              loading={<ContentSkeleton label="Loading PDF…" rows={8} className="min-h-64" />}
              error={centered("Unable to render PDF.", "error")}
              className="min-w-full w-max"
            >
              {/* Even a reduced-motion transition exposes the old height when restoring scroll. */}
              <div
                className="relative mx-auto transition-none"
                style={{ width: pageWidth ?? 612, height: layout.starts[numPages] - 16 }}
              >
                {Array.from({ length: end - first }, (_, offset) => {
                  const index = first + offset;
                  const pageNumber = index + 1;
                  const size = pageSizes[pageNumber];
                  const width = pageWidth ?? size?.width ?? 612;
                  const pageHeight = layout.starts[index + 1] - layout.starts[index] - 16;
                  const paint = active && !!size;
                  return (
                    <div
                      key={pageNumber}
                      data-pdf-page={pageNumber}
                      className="absolute left-0 transition-none"
                      style={{ top: layout.starts[index], width, height: pageHeight }}
                    >
                      <Page
                        pageNumber={pageNumber}
                        width={pageWidth}
                        devicePixelRatio={rasterDensity(width, pageHeight, end - first)}
                        onRenderSuccess={releaseRaster}
                        renderMode={paint ? "canvas" : "none"}
                        renderTextLayer={paint}
                        renderAnnotationLayer={paint}
                        onLoadSuccess={(page) =>
                          measurePage(pageNumber, page.getViewport({ scale: 1 }))
                        }
                        className="shadow-md"
                        loading={
                          <ContentSkeleton
                            label={`Rendering page ${pageNumber}…`}
                            rows={6}
                            className="min-h-64"
                          />
                        }
                      >
                        <PdfCommentHighlights
                          page={pageNumber}
                          comments={comments}
                          activeSelection={activeSelection}
                          onCommentClick={handleCommentClick}
                        />
                      </Page>
                    </div>
                  );
                })}
              </div>
            </Document>
          )}
        </div>
      </div>

      {active && floating && canEdit && onSetActiveSelection && (
        <FileSelectionMenu
          x={floating.x}
          y={floating.y}
          getText={() => window.getSelection()?.toString() ?? ""}
          onComment={() => onSetActiveSelection(floating.selection)}
          onClose={() => setFloating(null)}
        />
      )}
    </div>
  );
}
