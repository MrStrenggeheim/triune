// Modified for Triune.
import { TooltipButton } from "@/components/ui/tooltip";
import * as React from "react";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import * as DialogPrimitive from "radix-ui/dialog";
import {
  ZoomInIcon,
  ZoomOutIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  DownloadIcon,
  XIcon,
  ImageIcon,
  VideoIcon,
} from "lucide-react";

import { getEmbedRoot } from "@/lib/host";
import { Button } from "@/components/ui/button";
import { WorkspaceTabsScroller } from "@/shell/WorkspaceTabsScroller";
import { cn } from "@/lib/utils";
import { useChatImageGallery, type ChatGalleryScope } from "./ChatImageGallery";
import {
  galleryImageKey,
  gallerySwipe,
  MAX_ATTACHMENT_PREVIEW_BYTES,
  type GalleryMedia,
} from "./imageGallery";
import { parseSessionFileSource } from "@/lib/remoteImagePolicy";
import { authenticatedFetch } from "@/lib/identity";
import { readPreviewBlob } from "@/lib/previewBytes";
import { downloadBlob } from "@/lib/explorerOperations";
import { toast } from "@/lib/notifications";
import {
  peekSessionImage,
  isDecodedGalleryImage,
  loadSessionImageSource,
  markGalleryImageDecoded,
  retainGalleryBlob,
} from "./galleryMedia";
import { ContentSkeleton } from "@/components/ui/loading";

// Zoom bounds and step for the lightbox viewer. 1 = fit-to-viewport.
const MIN_ZOOM = 1;
const MAX_ZOOM = 8;
const ZOOM_STEP = 0.25;

/** Pointer travel that separates a pan from a click, in CSS pixels. */
const DRAG_SLOP_PX = 4;
const PAN_GUTTER = 8;

const PREVIEW_CONTROL_SURFACE =
  "bg-background/80 text-foreground shadow-sm ring-1 ring-foreground/10 backdrop-blur-xs";

/** Shared controls with one material and isolated overlay hit targets. */
const PreviewControl = React.forwardRef<
  HTMLButtonElement,
  React.ComponentProps<typeof Button> & { grouped?: boolean }
>(function PreviewControl({ grouped, className, onClick, onPointerDown, ...props }, ref) {
  return (
    <Button
      type="button"
      variant="ghost"
      size="icon"
      {...props}
      ref={ref}
      className={cn(
        !grouped && PREVIEW_CONTROL_SURFACE,
        "disabled:pointer-events-auto motion-reduce:transition-none [@media(any-pointer:coarse)]:min-h-11 [@media(any-pointer:coarse)]:min-w-11",
        className,
      )}
      onPointerDown={(event) => {
        event.stopPropagation();
        onPointerDown?.(event);
      }}
      onClick={(event) => {
        event.stopPropagation();
        onClick?.(event);
      }}
    />
  );
});

function useGalleryImageSource(source: string, initial?: string, enabled = true) {
  // External previews follow the browser's image path, never the session fetcher.
  const direct = initial || (/^(?:data:image\/|https?:\/\/)/i.test(source) ? source : undefined);
  const [resolved, setResolved] = useState<{ source: string; src?: string; error?: boolean }>();
  useEffect(() => {
    if (direct || !enabled) return;
    let cancelled = false;
    void loadSessionImageSource(source).then(
      (src) => {
        if (!cancelled) setResolved({ source, src });
      },
      () => {
        if (!cancelled) setResolved({ source, error: true });
      },
    );
    return () => {
      cancelled = true;
    };
  }, [source, direct, enabled]);
  const cached = enabled && !direct ? peekSessionImage(source) : undefined;
  return direct || cached
    ? { src: direct ?? cached, error: false }
    : resolved?.source === source
      ? resolved
      : {};
}

function GalleryThumbnail({
  acquire,
  initial,
  readyPreview,
  image,
  selected,
  index,
  onSelect,
}: {
  acquire: VideoSources;
  initial?: string;
  readyPreview?: string;
  image: GalleryMedia;
  selected: boolean;
  index: number;
  onSelect: () => void;
}) {
  const ref = useRef<HTMLButtonElement>(null);
  const [visible, setVisible] = useState(false);
  const video = image.kind === "video";
  useEffect(() => {
    const node = ref.current;
    if (!node) return;
    if (typeof IntersectionObserver === "undefined") {
      setVisible(true);
      return;
    }
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) {
        setVisible(true);
        observer.disconnect();
      }
    });
    observer.observe(node);
    return () => observer.disconnect();
  }, []);
  const frame = useGalleryVideoSource(
    acquire,
    video && (visible || selected) ? image.source : undefined,
  );
  const display = useGalleryImageSource(image.source, initial, !video && (visible || selected));
  const [decoded, setDecoded] = useState<string>();
  const ready =
    display.src &&
    (decoded === display.src || readyPreview === display.src || isDecodedGalleryImage(display.src));
  const [failed, setFailed] = useState<string>();
  const unavailable = video
    ? frame.failed
    : display.error || (!!display.src && failed === display.src);
  const loading = !unavailable && (video ? !frame.src || decoded !== frame.src : !ready);
  return (
    <Button
      ref={ref}
      type="button"
      variant="ghost"
      aria-label={`View ${video ? "video" : "image"} ${index + 1}: ${image.alt}`}
      aria-current={selected ? "true" : undefined}
      tabIndex={selected ? 0 : -1}
      data-gallery-image-id={galleryImageKey(image)}
      aria-busy={loading}
      aria-description={unavailable ? "Thumbnail unavailable" : undefined}
      className="h-16 w-20 shrink-0 p-0 motion-reduce:transition-none"
      onClick={onSelect}
    >
      <span
        data-gallery-thumbnail-visual
        className={cn(
          "relative flex h-12 w-16 items-center justify-center overflow-hidden rounded-md border bg-muted",
          selected ? "scale-110 border-2 border-primary" : "border-border",
        )}
      >
        {loading && <span aria-hidden="true" className="absolute inset-0 bg-muted" />}
        {video && frame.src && !unavailable && (
          <video
            src={frame.src}
            muted
            playsInline
            preload="auto"
            aria-hidden="true"
            className="pointer-events-none size-full object-cover"
            onLoadedMetadata={({ currentTarget }) => {
              if (Number.isFinite(currentTarget.duration))
                currentTarget.currentTime = Math.min(0.3, currentTarget.duration / 2);
            }}
            onLoadedData={() => setDecoded(frame.src)}
            onError={() => frame.setFailed(true)}
          />
        )}
        {video && (
          <VideoIcon
            aria-hidden="true"
            className={cn(
              "absolute size-4",
              loading || unavailable
                ? "text-muted-foreground"
                : "bottom-0.5 right-0.5 rounded-sm bg-background/80 p-0.5 text-foreground",
            )}
          />
        )}
        {!video && display.src && !unavailable && (
          <img
            src={display.src}
            alt=""
            loading={selected ? "eager" : "lazy"}
            referrerPolicy="no-referrer"
            className={cn("size-full object-cover", loading && "opacity-0")}
            onLoad={async (event) => {
              const node = event.currentTarget;
              const src = display.src;
              try {
                await node.decode?.();
                if (src) markGalleryImageDecoded(src);
                setDecoded(src);
              } catch {
                setFailed(src);
              }
            }}
            onError={() => setFailed(display.src)}
          />
        )}
        {!video && unavailable && <ImageIcon className="size-4 text-muted-foreground" />}
      </span>
    </Button>
  );
}

const THUMBNAIL_PITCH = 84; // 80px button and 4px gap.
const THUMBNAIL_OVERSCAN = 2;

function GalleryFilmstrip({
  acquire,
  images,
  selected,
  opening,
  viewKey,
  viewportRef,
  onSelect,
}: {
  acquire: VideoSources;
  images: GalleryMedia[];
  selected: number;
  opening: LightboxMedia | null;
  viewKey: number;
  viewportRef: React.RefObject<HTMLDivElement | null>;
  onSelect: (index: number) => void;
}) {
  const [windowState, setWindowState] = useState<{
    viewKey: number;
    first: number;
    last: number;
    selected: number;
  }>();
  const wheelGesture = useRef({ time: -Infinity, notchSize: 0 });
  const wheelIndex = useRef(selected);
  useLayoutEffect(() => {
    wheelIndex.current = selected;
    const viewport = viewportRef.current;
    if (!viewport) return;
    // Capture before the shared tab scroller translates a wheel event into pixel scrolling.
    const wheel = (event: WheelEvent) => {
      event.preventDefault();
      event.stopImmediatePropagation();
      const delta = Math.abs(event.deltaX) > Math.abs(event.deltaY) ? event.deltaX : event.deltaY;
      if (!delta) return;
      const gesture = wheelGesture.current;
      const fresh = event.timeStamp - gesture.time >= 160;
      gesture.time = event.timeStamp;
      // Pixel-mode mice repeat a fixed, coarse delta. Once deltas vary, consume the inertia tail.
      const magnitude = Math.abs(delta);
      if (fresh) {
        gesture.notchSize = Number.isInteger(magnitude) && magnitude >= 24 ? magnitude : 0;
      }
      if ((event.deltaX && event.deltaY) || magnitude !== gesture.notchSize) gesture.notchSize = 0;
      if (fresh || event.deltaMode !== 0 || gesture.notchSize > 0) {
        wheelIndex.current = Math.max(
          0,
          Math.min(images.length - 1, wheelIndex.current + Math.sign(delta)),
        );
        onSelect(wheelIndex.current);
      }
    };
    viewport.addEventListener("wheel", wheel, { capture: true, passive: false });
    return () => viewport.removeEventListener("wheel", wheel, true);
  }, [selected, onSelect, viewportRef, images.length]);
  const touchStart = useRef<React.Touch | null>(null);
  const measure = useCallback(() => {
    const viewport = viewportRef.current;
    const active = viewport?.querySelector<HTMLElement>('[aria-current="true"]');
    if (!viewport || !active) return;
    const frame = viewport.getBoundingClientRect();
    const relative = active.getBoundingClientRect().left - frame.left;
    const first = Math.floor(selected - relative / THUMBNAIL_PITCH) - THUMBNAIL_OVERSCAN;
    const last = first + Math.ceil(frame.width / THUMBNAIL_PITCH) + 2 * THUMBNAIL_OVERSCAN + 1;
    setWindowState((old) =>
      old?.first === first &&
      old.last === last &&
      old.selected === selected &&
      old.viewKey === viewKey
        ? old
        : { first, last, selected, viewKey },
    );
  }, [selected, viewKey, viewportRef]);
  useLayoutEffect(() => {
    const viewport = viewportRef.current;
    if (!viewport) return;
    const observer = new ResizeObserver(measure);
    observer.observe(viewport);
    return () => observer.disconnect();
  }, [measure, viewportRef]);
  const radius =
    Math.ceil((typeof window === "undefined" ? 768 : window.innerWidth) / (2 * THUMBNAIL_PITCH)) +
    THUMBNAIL_OVERSCAN;
  const previous = windowState?.viewKey === viewKey ? windowState : undefined;
  const delta = previous ? selected - previous.selected : 0;
  const first = Math.max(0, previous ? previous.first + delta : selected - radius);
  const last = Math.min(images.length, previous ? previous.last + delta : selected + radius + 1);
  const indexes = Array.from({ length: Math.max(0, last - first) }, (_, index) => first + index);
  if (selected < first || selected >= last) indexes.push(selected);
  return (
    <WorkspaceTabsScroller
      role="group"
      aria-label={images.some((entry) => entry.kind === "video") ? "Chat media" : "Chat images"}
      grow={false}
      activeAlignment="center"
      activeKey={`${viewKey}:${selected}`}
      viewportRef={viewportRef}
      alignOnContentResize={false}
      onScroll={measure}
      onTouchStart={(event) => {
        touchStart.current = event.touches.length === 1 ? event.touches[0] : null;
      }}
      onTouchCancel={() => {
        touchStart.current = null;
      }}
      onTouchEnd={(event) => {
        const start = touchStart.current;
        touchStart.current = null;
        if (!start) return;
        const end = event.changedTouches[0];
        const dx = start.clientX - end.clientX;
        const dy = start.clientY - end.clientY;
        const travel = Math.abs(dx) >= Math.abs(dy) ? dx : dy;
        if (Math.abs(travel) < 24) return;
        event.preventDefault();
        onSelect(selected + Math.sign(travel));
      }}
      containWheel
      data-scrollbar="hidden"
      className="gallery-thumbnail-roll w-full touch-none"
    >
      <div
        className="relative h-16 shrink-0"
        style={{ width: images.length * THUMBNAIL_PITCH - 4 }}
      >
        {indexes.map((index) => {
          const entry = images[index];
          return (
            <div
              key={galleryImageKey(entry)}
              className="absolute top-0"
              style={{ insetInlineStart: index * THUMBNAIL_PITCH }}
            >
              <GalleryThumbnail
                acquire={acquire}
                initial={
                  entry.kind === "video"
                    ? undefined
                    : entry.source === opening?.source
                      ? opening.src
                      : (peekSessionImage(entry.source) ??
                        opening?.gallery?.preview?.(entry.source))
                }
                readyPreview={entry.source === opening?.source ? opening.readyPreview : undefined}
                image={entry}
                index={index}
                selected={index === selected}
                onSelect={() => onSelect(index)}
              />
            </div>
          );
        })}
      </div>
    </WorkspaceTabsScroller>
  );
}

function nativeZoom(image: HTMLImageElement | null) {
  if (!image?.naturalWidth || !image.offsetWidth) return 0;
  const width = Number.parseFloat(getComputedStyle(image).width) || image.offsetWidth;
  return image.naturalWidth / (width * (window.devicePixelRatio || 1));
}

function clampZoom(z: number, native: number) {
  return Math.min(Math.max(MAX_ZOOM, native), Math.max(MIN_ZOOM, z));
}

function clampPan(offset: number, overflow: number, startInset: number, endInset: number) {
  const min = Math.min(0, -overflow - endInset);
  const max = Math.max(0, overflow + startInset);
  return Math.min(max, Math.max(min, offset));
}

interface LightboxMedia {
  src: string;
  alt: string;
  kind?: "video";
  filename?: string;
  source?: string;
  itemId?: string | null;
  occurrence?: number;
  gallery?: ChatGalleryScope | null;
  download?: () => void | Promise<void>;
  galleryId?: string;
  blob?: Blob;
  readyPreview?: string;
}

function matchesGalleryImage(entry: GalleryMedia, image: LightboxMedia | null): boolean {
  return (
    !!image &&
    entry.kind === image.kind &&
    entry.source === (image.source ?? image.src) &&
    (image.itemId ? entry.itemId === image.itemId : true) &&
    (image.occurrence === undefined || (entry.occurrence ?? 0) === image.occurrence)
  );
}

function withOpeningImage(opening: LightboxMedia, images: GalleryMedia[]): GalleryMedia[] {
  if (images.some((entry) => matchesGalleryImage(entry, opening))) return images;
  return [
    ...images,
    {
      id: "opened-image",
      source: opening.source ?? opening.src,
      alt: opening.alt,
      filename: opening.filename,
      kind: opening.kind,
      itemId: opening.itemId,
      occurrence: opening.occurrence,
      sessionId: opening.gallery!.conversationId,
    },
  ];
}

interface LightboxContextValue {
  open: (image: LightboxMedia) => void;
}

// No-op fallback so image components keep working (just non-zoomable) when
// rendered outside the provider — e.g. in isolated unit tests.
const NOOP: LightboxContextValue = { open: () => {} };

const LightboxContext = createContext<LightboxContextValue | null>(null);

export function useLightbox(): LightboxContextValue {
  return useContext(LightboxContext) ?? NOOP;
}

export const IMAGE_PREVIEW_MAX_HEIGHT = 256;

/** Fit intrinsic pixels without upscaling; CSS may further constrain the width. */
export function fitImagePreviewSize(width: number, height: number, maxWidth = Infinity) {
  if (!(width > 0 && height > 0 && maxWidth > 0) || !Number.isFinite(width + height))
    return undefined;
  const scale = Math.min(1, IMAGE_PREVIEW_MAX_HEIGHT / height, maxWidth / width);
  return { width: width * scale, height: height * scale };
}

/** Keep decoded geometry tied to its source when a retained preview changes files. */
export function useImagePreviewSize(src?: string) {
  const [loaded, setLoaded] = useState<{
    src?: string;
    size: { width: number; height: number };
  }>();
  return {
    size: loaded?.src === src ? loaded?.size : undefined,
    onLoad: (event: React.SyntheticEvent<HTMLImageElement>) => {
      const { naturalWidth, naturalHeight } = event.currentTarget;
      const size = fitImagePreviewSize(naturalWidth, naturalHeight);
      if (size) setLoaded({ src, size });
    },
  };
}

export interface ZoomableImageProps extends React.ComponentProps<"img"> {
  /** Display source. May be undefined while the image is still resolving. */
  src?: string;
  alt: string;
  /** Stable authorized source; blob URLs are only a display detail. */
  gallerySource?: string;
  galleryItemId?: string | null;
  gallerySessionId?: string | null;
  galleryBlob?: Blob;
  onDownload?: () => void | Promise<void>;
}

/**
 * An `<img>` wrapped in a `<button>` that opens it in the shared lightbox. The
 * button carries the interaction (click + Enter/Space + focus ring, all native
 * to a button); the inner `<img>` keeps its `role="img"` and alt-derived name,
 * so screen readers and tests still see a real image. Activation is a no-op
 * until `src` resolves. `className` styles the inner `<img>` (sizing,
 * `object-contain`, etc.) — the button is a layout-transparent wrapper.
 */
export function ZoomableImage({
  src,
  alt,
  className,
  gallerySource,
  galleryItemId,
  gallerySessionId,
  galleryBlob,
  onDownload,
  ...imgProps
}: ZoomableImageProps) {
  const { open } = useLightbox();
  const gallery = useChatImageGallery();
  const source = gallerySource ?? gallery?.imageSource ?? src;
  const itemId = galleryItemId ?? gallery?.imageItemId;
  const scope = gallerySessionId && gallerySessionId !== gallery?.conversationId ? null : gallery;
  const [loaded, setLoaded] = useState<string>();
  useLayoutEffect(() => {
    return src && source && loaded === src
      ? scope?.registerPreview?.(source, src, alt, itemId, galleryBlob)
      : undefined;
  }, [scope, source, src, alt, itemId, loaded, galleryBlob]);
  return (
    <TooltipButton
      type="button"
      aria-label={alt ? `Zoom image: ${alt}` : "Zoom image"}
      className="m-0 inline-flex min-w-0 max-w-full cursor-zoom-in appearance-none border-0 bg-transparent p-0 leading-none"
      onClick={() => {
        if (src)
          open({
            src,
            alt,
            source,
            itemId,
            gallery: scope,
            blob: galleryBlob,
            readyPreview: loaded === src ? src : undefined,
            download: onDownload,
          });
      }}
    >
      <img
        {...imgProps}
        src={src}
        alt={alt}
        className={className}
        onLoad={(event) => {
          if (scope && src) setLoaded(src);
          imgProps.onLoad?.(event);
        }}
      />
    </TooltipButton>
  );
}

/**
 * The zoomable image inside the lightbox card. Holds its own zoom/pan state and
 * is keyed by `src` in the provider so that state resets per image.
 *
 * Zoom: pinch, scroll wheel, the +/- toolbar buttons, or
 * double-click to toggle between fit and 2x. Pan: drag while zoomed in. The
 * image is `object-contain` within a fixed-size viewport that clips overflow,
 * so the zoomed image never escapes the card. Content clicks toggle overlays.
 */
function ZoomViewer({
  image,
  onClose,
  onNavigate,
  gallery,
  suppressClick,
  controlsVisible,
  onToggleControls,
}: {
  image: LightboxMedia;
  onClose: () => void;
  onNavigate: (direction: -1 | 1) => void;
  gallery: boolean;
  suppressClick: React.MutableRefObject<boolean>;
  controlsVisible: boolean;
  onToggleControls: () => void;
}) {
  const viewportRef = useRef<HTMLDivElement>(null);
  const imageRef = useRef<HTMLImageElement>(null);
  const panInsets = useRef({ left: 0, right: 0, top: 0, bottom: 0 });
  const panAxes = useRef({ x: false, y: false });
  const [view, setView] = useState({ zoom: MIN_ZOOM, x: 0, y: 0 });
  const [native, setNative] = useState(0);
  const inspecting = useRef(false);
  const viewRef = useRef(view);
  const { zoom, ...offset } = view;
  const pointers = useRef(new Map<number, { x: number; y: number }>());
  const dragRef = useRef<{
    pointerId: number;
    originX: number;
    originY: number;
    swipe: boolean;
    axisChosen: boolean;
  } | null>(null);
  const pinchRef = useRef<{
    distance: number;
    x: number;
    y: number;
    view: typeof view;
  } | null>(null);
  const pannedRef = suppressClick;
  const display = useGalleryImageSource(image.source ?? image.src, image.src);

  const applyView = useCallback((nextZoom: number, x: number, y: number) => {
    const ratio = nativeZoom(imageRef.current);
    const fittedZoom = inspecting.current && ratio ? ratio : clampZoom(nextZoom, ratio);
    const viewport = viewportRef.current;
    const preview = imageRef.current;
    // At rest the image is centered on the full stage. Each end of a drag
    // exposes the corresponding image edge just inside the visible controls.
    const overflowX = ((preview?.offsetWidth ?? 0) * fittedZoom - (viewport?.clientWidth ?? 0)) / 2;
    const overflowY =
      ((preview?.offsetHeight ?? 0) * fittedZoom - (viewport?.clientHeight ?? 0)) / 2;
    const { left, right, top, bottom } = panInsets.current;
    panAxes.current = {
      x: overflowX + Math.max(left, right) > 0,
      y: overflowY + Math.max(top, bottom) > 0,
    };
    const returningToFit = fittedZoom === MIN_ZOOM && viewRef.current.zoom > MIN_ZOOM;
    const next = {
      zoom: fittedZoom,
      x: returningToFit ? 0 : clampPan(x, overflowX, left, right),
      y: returningToFit ? 0 : clampPan(y, overflowY, top, bottom),
    };
    viewRef.current = next;
    setView(next);
  }, []);

  const clearGesture = useCallback(
    (viewport = viewportRef.current) => {
      const active = [...pointers.current.keys()];
      pointers.current.clear();
      dragRef.current = null;
      pinchRef.current = null;
      if (active.length) pannedRef.current = true;
      for (const pointerId of active) {
        if (viewport?.hasPointerCapture?.(pointerId)) viewport.releasePointerCapture(pointerId);
      }
    },
    [pannedRef],
  );

  const resetView = useCallback(() => {
    clearGesture();
    inspecting.current = false;
    applyView(MIN_ZOOM, 0, 0);
  }, [applyView, clearGesture]);

  const applyZoom = useCallback(
    (next: number) => {
      clearGesture();
      inspecting.current = false;
      applyView(next, viewRef.current.x, viewRef.current.y);
    },
    [applyView, clearGesture],
  );

  // Non-passive wheel handling keeps desktop zoom from scrolling the page.
  useEffect(() => {
    const el = viewportRef.current;
    if (!el) return;
    const onWheel = (event: WheelEvent) => {
      event.preventDefault();
      applyZoom(viewRef.current.zoom - Math.sign(event.deltaY) * ZOOM_STEP * 2);
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, [applyZoom]);

  const resizeView = useCallback(() => {
    clearGesture();
    setNative(nativeZoom(imageRef.current));
    const current = viewRef.current;
    applyView(current.zoom, current.x, current.y);
  }, [applyView, clearGesture]);

  useLayoutEffect(() => {
    const viewport = viewportRef.current;
    if (!viewport) return;
    const overlays = viewport.parentElement!.querySelectorAll<HTMLElement>("[data-pan-edge]");
    const measure = () => {
      const insets = { left: 0, right: 0, top: 0, bottom: 0 };
      for (const overlay of overlays) {
        if (!overlay.offsetWidth || !overlay.offsetHeight) continue;
        // Absolute controls share the stage's containing block. Layout offsets
        // also stay stable during the dialog's opening scale animation.
        switch (overlay.dataset.panEdge) {
          case "top":
            insets.top = Math.max(insets.top, overlay.offsetTop + overlay.offsetHeight);
            break;
          case "bottom":
            insets.bottom = Math.max(insets.bottom, viewport.clientHeight - overlay.offsetTop);
            break;
          case "left":
            insets.left = overlay.offsetLeft + overlay.offsetWidth;
            break;
          case "right":
            insets.right = viewport.clientWidth - overlay.offsetLeft;
            break;
        }
      }
      panInsets.current = {
        left: insets.left + PAN_GUTTER,
        right: insets.right + PAN_GUTTER,
        top: insets.top + PAN_GUTTER,
        bottom: insets.bottom + PAN_GUTTER,
      };
      resizeView();
    };
    const observer = new ResizeObserver(measure);
    overlays.forEach((overlay) => observer.observe(overlay));
    measure();
    observer.observe(viewport);
    if (imageRef.current) observer.observe(imageRef.current);
    window.addEventListener("resize", measure);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", measure);
      clearGesture(viewport);
    };
  }, [resizeView, clearGesture, gallery, controlsVisible]);

  // Rebase at each contact-count change so lifting a finger never jumps the image.
  const rebaseGesture = () => {
    const contacts = [...pointers.current.entries()];
    dragRef.current = null;
    pinchRef.current = null;
    if (contacts.length === 2) {
      const [, first] = contacts[0];
      const [, second] = contacts[1];
      pannedRef.current = true;
      pinchRef.current = {
        distance: Math.max(1, Math.hypot(second.x - first.x, second.y - first.y)),
        x: (first.x + second.x) / 2,
        y: (first.y + second.y) / 2,
        view: viewRef.current,
      };
    } else if (contacts.length === 1) {
      const [pointerId, point] = contacts[0];
      dragRef.current = {
        pointerId,
        originX: point.x,
        originY: point.y,
        swipe: viewRef.current.zoom === MIN_ZOOM && !pannedRef.current,
        axisChosen: false,
      };
    }
  };

  const onPointerDown = (event: React.PointerEvent<HTMLDivElement>) => {
    if (event.button > 0 || (event.isPrimary === false && event.pointerType !== "touch")) return;
    if (pointers.current.size >= 2) return;
    if (!pointers.current.size) pannedRef.current = false;
    pointers.current.set(event.pointerId, { x: event.clientX, y: event.clientY });
    event.currentTarget.setPointerCapture?.(event.pointerId);
    rebaseGesture();
  };
  const onPointerMove = (event: React.PointerEvent<HTMLDivElement>) => {
    const previous = pointers.current.get(event.pointerId);
    if (!previous) return;
    pointers.current.set(event.pointerId, { x: event.clientX, y: event.clientY });
    const pinch = pinchRef.current;
    if (pinch) {
      const [first, second] = [...pointers.current.values()];
      inspecting.current = false;
      const nextZoom = clampZoom(
        (pinch.view.zoom * Math.hypot(second.x - first.x, second.y - first.y)) / pinch.distance,
        native,
      );
      const ratio = nextZoom / pinch.view.zoom;
      const bounds = event.currentTarget.getBoundingClientRect();
      const centerX = bounds.left + bounds.width / 2;
      const centerY = bounds.top + bounds.height / 2;
      applyView(
        nextZoom,
        (first.x + second.x) / 2 - centerX - (pinch.x - centerX - pinch.view.x) * ratio,
        (first.y + second.y) / 2 - centerY - (pinch.y - centerY - pinch.view.y) * ratio,
      );
      return;
    }
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    const dx = event.clientX - drag.originX;
    const dy = event.clientY - drag.originY;
    if (Math.hypot(dx, dy) > DRAG_SLOP_PX) {
      pannedRef.current = true;
      if (!drag.axisChosen) {
        drag.axisChosen = true;
        if (panAxes.current[Math.abs(dx) > Math.abs(dy) ? "x" : "y"]) drag.swipe = false;
      }
    }
    const current = viewRef.current;
    if (!drag.swipe)
      applyView(
        current.zoom,
        current.x + event.clientX - previous.x,
        current.y + event.clientY - previous.y,
      );
  };
  const endDrag = (event: React.PointerEvent<HTMLDivElement>) => {
    if (!pointers.current.has(event.pointerId)) return;
    if (event.type !== "pointerup") {
      clearGesture();
      return;
    }
    const drag = dragRef.current;
    pointers.current.delete(event.pointerId);
    if (event.currentTarget.hasPointerCapture?.(event.pointerId))
      event.currentTarget.releasePointerCapture(event.pointerId);
    rebaseGesture();
    if (!drag || drag.pointerId !== event.pointerId) return;
    const dx = event.clientX - drag.originX;
    const dy = event.clientY - drag.originY;
    if (Math.hypot(dx, dy) > DRAG_SLOP_PX) pannedRef.current = true;
    const action = drag.swipe ? gallerySwipe(dx, dy, viewRef.current.zoom) : null;
    if (action && (gallery || action === "dismiss")) {
      pannedRef.current = true;
      event.preventDefault();
      if (action === "dismiss") onClose();
      else onNavigate(action === "next" ? 1 : -1);
    }
  };

  const onStageClick = (event: React.MouseEvent<HTMLDivElement>) => {
    if (pannedRef.current) return;
    if (event.target === event.currentTarget) {
      onClose();
      return;
    }
    // The two clicks of a double-click cancel, leaving chrome unchanged.
    onToggleControls();
  };

  const zoomed = zoom > MIN_ZOOM;

  return (
    <>
      <div
        ref={viewportRef}
        className="absolute inset-0 flex items-center justify-center overflow-hidden"
        data-testid="lightbox-stage"
        onClick={onStageClick}
        onDoubleClick={() => applyZoom(zoomed ? MIN_ZOOM : 2)}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={endDrag}
        onPointerCancel={endDrag}
        onLostPointerCapture={endDrag}
        style={{
          touchAction: "none",
          cursor:
            zoomed || panAxes.current.x || panAxes.current.y
              ? dragRef.current
                ? "grabbing"
                : "grab"
              : "default",
        }}
      >
        <img
          ref={imageRef}
          src={display.src}
          onLoad={resizeView}
          referrerPolicy="no-referrer"
          hidden={!display.src}
          alt={image.alt}
          draggable={false}
          className="max-h-full max-w-[94vw] origin-center bg-background object-contain transition-none select-none"
          style={{
            // Fractional centering must not blend adjacent pixels at 1:1.
            imageRendering: zoom === native ? "pixelated" : undefined,
            transform: `translate(${offset.x}px, ${offset.y}px) scale(${zoom})`,
          }}
        />
        {!display.src && !display.error && (
          <ContentSkeleton label="Loading image…" className="max-w-sm" />
        )}
        {display.error && (
          <p role="alert" className={cn("rounded-md px-3 py-2 text-sm", PREVIEW_CONTROL_SURFACE)}>
            Image unavailable. Close and reopen to retry.
          </p>
        )}
      </div>
      <div hidden={!controlsVisible}>
        <div
          data-pan-edge="top"
          style={{
            top: "calc(0.75rem + var(--omnigent-safe-top, 0px))",
          }}
          className={cn(
            "absolute left-1/2 flex h-10 -translate-x-1/2 items-center gap-0 rounded-md md:h-8 [@media(any-pointer:coarse)]:h-11",
            PREVIEW_CONTROL_SURFACE,
          )}
        >
          <PreviewControl
            grouped
            variant="ghost"
            size="icon"
            aria-label="Zoom out"
            disabled={zoom <= MIN_ZOOM}
            onClick={() => applyZoom(zoom - ZOOM_STEP * 2)}
          >
            <ZoomOutIcon />
          </PreviewControl>
          <PreviewControl
            grouped
            type="button"
            aria-label="Reset zoom"
            size="sm"
            className="h-10 min-w-[3ch] cursor-pointer text-center text-sm tabular-nums text-muted-foreground hover:text-foreground md:h-8"
            onClick={resetView}
          >
            {zoom === MIN_ZOOM ? "Fit" : `${Math.round(zoom * 100)}%`}
          </PreviewControl>
          <PreviewControl
            grouped
            variant="ghost"
            size="icon"
            aria-label="Zoom in"
            disabled={zoom >= Math.max(MAX_ZOOM, native)}
            onClick={() => applyZoom(zoom + ZOOM_STEP * 2)}
          >
            <ZoomInIcon />
          </PreviewControl>
          <PreviewControl
            grouped
            type="button"
            size="sm"
            aria-label="Native pixels"
            aria-pressed={!!native && zoom === native}
            disabled={!native}
            onClick={() => {
              clearGesture();
              inspecting.current = true;
              applyView(native, 0, 0);
            }}
          >
            1:1
          </PreviewControl>
        </div>
      </div>
    </>
  );
}

async function loadGalleryVideo(
  opening: LightboxMedia | null,
  source: string,
  signal: AbortSignal,
) {
  let blob =
    opening?.kind === "video" && (opening.source ?? opening.src) === source
      ? opening.blob
      : undefined;
  if (!blob) {
    if (source.startsWith("data:video/") && source.length <= 70 * 1024 * 1024) return source;
    const file = parseSessionFileSource(source);
    if (!file || file.sessionId !== opening?.gallery?.conversationId)
      throw new Error("Video unavailable.");
    const response = await authenticatedFetch(file.path, { signal });
    if (!response.ok) throw new Error("Video unavailable.");
    blob = await readPreviewBlob(response, MAX_ATTACHMENT_PREVIEW_BYTES);
  }
  signal.throwIfAborted();
  if (blob.size > MAX_ATTACHMENT_PREVIEW_BYTES) throw new Error("Video unavailable.");
  const url = URL.createObjectURL(blob);
  signal.addEventListener("abort", () => URL.revokeObjectURL(url), { once: true });
  return url;
}

// Share a request and URL only while this gallery's strip or player needs it.
function galleryVideoSources(opening: LightboxMedia | null) {
  const sources = new Map<
    string,
    { controller: AbortController; url: Promise<string>; users: number }
  >();
  return (source: string) => {
    let entry = sources.get(source);
    if (!entry) {
      const controller = new AbortController();
      const url = loadGalleryVideo(opening, source, controller.signal).catch((error) => {
        if (sources.get(source)?.controller === controller) sources.delete(source);
        throw error;
      });
      entry = { controller, url, users: 0 };
      sources.set(source, entry);
    }
    entry.users++;
    return {
      url: entry.url,
      release() {
        if (--entry.users === 0) {
          if (sources.get(source) === entry) sources.delete(source);
          entry.controller.abort();
        }
      },
    };
  };
}

type VideoSources = ReturnType<typeof galleryVideoSources>;

function useGalleryVideoSource(acquire: VideoSources, source?: string) {
  const [src, setSource] = useState<string>();
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    if (!source) return;
    let active = true;
    const request = acquire(source);
    void request.url.then(
      (url) => {
        if (active) setSource(url);
      },
      () => {
        if (active) setFailed(true);
      },
    );
    return () => {
      active = false;
      request.release();
    };
  }, [acquire, source]);
  return { src, failed, setFailed };
}

function GalleryVideo({ video, acquire }: { video: LightboxMedia; acquire: VideoSources }) {
  const ref = useRef<HTMLVideoElement>(null);
  const { src, failed, setFailed } = useGalleryVideoSource(acquire, video.source ?? video.src);
  useLayoutEffect(() => {
    const player = ref.current;
    return () => player?.pause();
  }, []);
  return (
    <div
      data-testid="lightbox-stage"
      className="absolute inset-x-0 flex items-center justify-center px-3"
      style={{
        top: "calc(3.5rem + var(--omnigent-safe-top, 0px))",
        bottom: "calc(6.75rem + var(--omnigent-safe-bottom, 0px))",
      }}
    >
      <video
        ref={ref}
        src={src}
        controls
        playsInline
        preload="metadata"
        aria-label={video.alt}
        hidden={!src || failed}
        className="max-h-full max-w-full bg-background object-contain"
        onError={() => setFailed(true)}
      />
      {!src && !failed && <ContentSkeleton label="Loading video…" className="max-w-sm" />}
      {failed && (
        <p role="alert" className={cn("rounded-md px-3 py-2 text-sm", PREVIEW_CONTROL_SURFACE)}>
          Video playback unavailable. Download the original to watch it.
        </p>
      )}
    </div>
  );
}

/** Provide the shared full-screen media viewer used by chat previews. */
export function ImageLightboxProvider({ children }: { children: React.ReactNode }) {
  const [image, setImage] = useState<LightboxMedia | null>(null);
  const [opening, setOpening] = useState<LightboxMedia | null>(null);
  const acquireVideo = useMemo(() => galleryVideoSources(opening), [opening]);
  const [images, setImages] = useState<GalleryMedia[]>([]);
  const video = image?.kind === "video";
  const mediaLabel = video || images.some((entry) => entry.kind === "video") ? "media" : "image";
  const exact = image?.galleryId
    ? images.findIndex(
        (entry) => galleryImageKey(entry) === image.galleryId && matchesGalleryImage(entry, image),
      )
    : -1;
  const selected =
    exact >= 0
      ? exact
      : Math.max(
          0,
          images.findIndex((entry) => matchesGalleryImage(entry, image)),
        );
  const rollRef = useRef<HTMLDivElement>(null);
  const restoreThumbnailFocus = useRef(false);
  const [viewKey, setViewKey] = useState(0);
  useLayoutEffect(() => {
    if (!restoreThumbnailFocus.current) return;
    restoreThumbnailFocus.current = false;
    rollRef.current
      ?.querySelector<HTMLButtonElement>('[aria-current="true"]')
      ?.focus({ preventScroll: true });
  }, [viewKey]);
  const [historyState, setHistoryState] = useState<"loading" | "ready" | "error">("ready");
  const [retry, setRetry] = useState(0);
  const suppressClick = useRef(false);
  const dialogRef = useRef<HTMLDivElement>(null);
  const [controlsVisible, setControlsVisible] = useState(true);
  const toggleControls = useCallback(() => {
    // Move focus out before hiding the overlay that currently owns it.
    dialogRef.current?.focus({ preventScroll: true });
    setControlsVisible((visible) => !visible);
  }, []);
  const openRequest = useRef(0);
  const show = useCallback((img: LightboxMedia) => {
    if (!img.kind && img.gallery && img.blob && img.source?.startsWith("/v1/")) {
      const owned = retainGalleryBlob(img.source, img.blob);
      markGalleryImageDecoded(owned);
    }
    setControlsVisible(true);
    setImage(img);
    setOpening(img);
    setImages(img.gallery ? withOpeningImage(img, img.gallery.seed?.() ?? []) : []);
    setHistoryState(img.gallery ? "loading" : "ready");
    setViewKey((key) => key + 1);
    suppressClick.current = false;
  }, []);
  const open = useCallback(
    (img: LightboxMedia) => {
      const request = ++openRequest.current;
      const authorized = img.gallery?.authorizeOpen?.() ?? true;
      if (authorized === true) show(img);
      else if (authorized !== false)
        void authorized.then((allowed) => {
          if (allowed && request === openRequest.current) show(img);
        });
    },
    [show],
  );
  const close = useCallback(() => {
    ++openRequest.current;
    setImage(null);
    setOpening(null);
    setImages([]);
  }, []);
  const value = useMemo(() => ({ open }), [open]);
  useEffect(() => {
    if (!opening?.gallery) {
      setHistoryState("ready");
      return;
    }
    const scope = opening.gallery;
    const update = (found: GalleryMedia[], status: "loading" | "ready" | "error" | "revoked") => {
      if (status === "revoked") {
        close();
        return;
      }
      setImages(withOpeningImage(opening, found));
      setHistoryState(status);
    };
    if (scope.watch) return scope.watch(update);
    const controller = new AbortController();
    setHistoryState("loading");
    void scope.load(controller.signal).then(
      (found) => {
        if (!controller.signal.aborted) update(found, "ready");
      },
      () => {
        if (!controller.signal.aborted) setHistoryState("error");
      },
    );
    return () => controller.abort();
  }, [opening, retry, close]);
  const select = useCallback(
    (index: number) => {
      const next = images[index];
      if (!next || index === selected) return;
      restoreThumbnailFocus.current = !!rollRef.current?.contains(document.activeElement);
      const isVideo = next.kind === "video";
      if (isVideo) {
        suppressClick.current = false;
        setControlsVisible(true);
      }
      setImage({
        src: isVideo ? "" : (opening?.gallery?.preview?.(next.source) ?? ""),
        galleryId: galleryImageKey(next),
        gallery: opening?.gallery,
        source: next.source,
        alt: next.alt,
        kind: next.kind,
        filename: next.filename,
        itemId: next.itemId,
      });
      setViewKey((key) => key + 1);
    },
    [images, selected, opening],
  );
  const navigate = useCallback(
    (direction: -1 | 1) => select(selected + direction),
    [select, selected],
  );
  async function downloadMedia() {
    if (!image) return;
    try {
      if (image.download) {
        await image.download();
        return;
      }
      const source = image.source || image.src;
      const filename =
        image.filename || image.alt.split(/[\\/]/).at(-1) || (video ? "video" : "image");
      if (!source.startsWith("/v1/")) {
        const link = document.createElement("a");
        link.href = source;
        link.download = filename;
        link.rel = "noopener";
        link.click();
        return;
      }
      const response = await authenticatedFetch(source);
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      downloadBlob(await response.blob(), filename);
    } catch (failure) {
      toast.error(`Could not download ${video ? "video" : "image"}`, {
        description: String(failure),
      });
    }
  }

  return (
    <LightboxContext.Provider value={value}>
      {children}
      <DialogPrimitive.Root
        open={image !== null}
        onOpenChange={(next) => {
          if (!next) close();
        }}
      >
        <DialogPrimitive.Portal container={getEmbedRoot() ?? undefined}>
          <DialogPrimitive.Overlay
            data-slot="image-lightbox-backdrop"
            className={cn(
              "fixed inset-0 z-[60] bg-black/35 backdrop-blur-md duration-150 ease-[cubic-bezier(0.16,1,0.3,1)]",
              "data-open:animate-in data-open:fade-in-0 data-closed:animate-out data-closed:fade-out-0",
              "motion-reduce:animate-none motion-reduce:transition-none",
            )}
          />
          {/* Clip the zoomed image to the viewport. */}
          <DialogPrimitive.Content
            ref={dialogRef}
            data-slot="image-lightbox-content"
            className={cn(
              "fixed inset-0 z-[60] outline-none",
              "duration-150 ease-[cubic-bezier(0.16,1,0.3,1)]",
              "data-open:animate-in data-open:fade-in-0 data-open:zoom-in-95",
              "data-closed:animate-out data-closed:fade-out-0 data-closed:zoom-out-95",
              "motion-reduce:animate-none motion-reduce:transition-none",
            )}
            // The image carries its own description; the title is for a11y only.
            aria-describedby={undefined}
            onClick={(event) => {
              const target = event.target;
              if (
                !suppressClick.current &&
                target instanceof Element &&
                !target.closest("button, img, video, a, [role=alert], [role=status]")
              )
                close();
            }}
            onInteractOutside={(e) => e.preventDefault()}
            onKeyDown={(event) => {
              if (event.target instanceof HTMLVideoElement) return;
              if (
                !controlsVisible &&
                ["Tab", "ArrowLeft", "ArrowRight", "Enter", " "].includes(event.key)
              ) {
                setControlsVisible(true);
                if (event.key === "Tab") event.preventDefault();
              }
              if (images.length > 1 && (event.key === "ArrowLeft" || event.key === "ArrowRight")) {
                event.preventDefault();
                event.stopPropagation();
                navigate(event.key === "ArrowRight" ? 1 : -1);
              }
            }}
          >
            <DialogPrimitive.Title className="sr-only">
              {image?.alt || "Image preview"}
            </DialogPrimitive.Title>
            {video && image && <GalleryVideo key={viewKey} video={image} acquire={acquireVideo} />}
            {image && !video && (
              <ZoomViewer
                key={viewKey}
                image={image}
                onClose={close}
                onNavigate={navigate}
                gallery={images.length > 1}
                suppressClick={suppressClick}
                controlsVisible={controlsVisible}
                onToggleControls={toggleControls}
              />
            )}
            <p role="status" className="sr-only">
              {historyState === "loading"
                ? `Loading chat ${mediaLabel === "media" ? "media" : "images"}…`
                : historyState === "error"
                  ? `Could not load chat ${mediaLabel === "media" ? "media" : "images"}. Retry ${mediaLabel} history.`
                  : images.length
                    ? `${video ? "Video" : "Image"} ${selected + 1} of ${images.length}`
                    : ""}
            </p>
            <div hidden={!controlsVisible} data-lightbox-controls>
              {images.length > 1 && (
                <>
                  <PreviewControl
                    size="icon"
                    aria-label={`Previous ${mediaLabel}`}
                    data-pan-edge="left"
                    disabled={selected === 0}
                    className="absolute top-1/2 -translate-y-1/2"
                    style={{ left: "calc(0.75rem + var(--omnigent-safe-left, 0px))" }}
                    onClick={() => navigate(-1)}
                  >
                    <ChevronLeftIcon />
                  </PreviewControl>
                  <PreviewControl
                    size="icon"
                    aria-label={`Next ${mediaLabel}`}
                    data-pan-edge="right"
                    disabled={selected === images.length - 1}
                    className="absolute top-1/2 -translate-y-1/2"
                    style={{ right: "calc(0.75rem + var(--omnigent-safe-right, 0px))" }}
                    onClick={() => navigate(1)}
                  >
                    <ChevronRightIcon />
                  </PreviewControl>
                </>
              )}
              <div
                data-pan-edge="bottom"
                className="absolute flex flex-col items-center gap-1"
                style={{
                  left: "calc(0.75rem + var(--omnigent-safe-left, 0px))",
                  right: "calc(0.75rem + var(--omnigent-safe-right, 0px))",
                  bottom: "calc(0.75rem + var(--omnigent-safe-bottom, 0px))",
                }}
              >
                {historyState === "loading" && images.length === 0 && (
                  <div
                    aria-hidden="true"
                    className="flex h-16 max-w-full items-center gap-1 overflow-hidden"
                  >
                    {[0, 1, 2].map((slot) => (
                      <span key={slot} className="h-12 w-16 shrink-0 rounded-md bg-muted" />
                    ))}
                  </div>
                )}
                {images.length > 0 && (
                  <>
                    <p
                      aria-hidden="true"
                      className={cn(
                        "rounded-md px-1.5 text-[10px] leading-4",
                        PREVIEW_CONTROL_SURFACE,
                      )}
                    >
                      {selected + 1} / {images.length}
                      {historyState === "loading" ? "+" : ""}
                    </p>
                    <GalleryFilmstrip
                      acquire={acquireVideo}
                      images={images}
                      selected={selected}
                      opening={opening}
                      viewKey={viewKey}
                      viewportRef={rollRef}
                      onSelect={select}
                    />
                  </>
                )}
                {historyState === "error" && (
                  <PreviewControl size="sm" onClick={() => setRetry((count) => count + 1)}>
                    Retry {mediaLabel} history
                  </PreviewControl>
                )}
              </div>
              <PreviewControl
                aria-label={video ? "Download video" : "Download image"}
                data-pan-edge="top"
                className="absolute"
                style={{
                  top: "calc(0.75rem + var(--omnigent-safe-top, 0px))",
                  left: "calc(0.75rem + var(--omnigent-safe-left, 0px))",
                }}
                onClick={() => void downloadMedia()}
              >
                <DownloadIcon />
              </PreviewControl>
              <DialogPrimitive.Close asChild>
                <PreviewControl
                  aria-label="Close"
                  data-pan-edge="top"
                  className="absolute"
                  style={{
                    top: "calc(0.75rem + var(--omnigent-safe-top, 0px))",
                    right: "calc(0.75rem + var(--omnigent-safe-right, 0px))",
                  }}
                >
                  <XIcon />
                </PreviewControl>
              </DialogPrimitive.Close>
            </div>
          </DialogPrimitive.Content>
        </DialogPrimitive.Portal>
      </DialogPrimitive.Root>
    </LightboxContext.Provider>
  );
}
