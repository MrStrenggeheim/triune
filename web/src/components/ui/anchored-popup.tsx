// Triune additions: PolyForm Noncommercial 1.0.0; see LICENSING.md.
// Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
import {
  createContext,
  useCallback,
  useContext,
  useLayoutEffect,
  useState,
  type CSSProperties,
  type ReactNode,
  type Ref,
} from "react";
import { getEmbedRoot } from "@/lib/host";

const emptyInsets = { top: 0, bottom: 0, left: 0, right: 0 };

export function usePopupSafeArea(enabled?: boolean) {
  const { open } = useContext(PopupContext);
  const shouldMeasure = enabled ?? open;
  const [insets, setInsets] = useState(emptyInsets);
  useLayoutEffect(() => {
    if (!shouldMeasure) return;
    const probe = document.createElement("div");
    probe.setAttribute("aria-hidden", "true");
    probe.style.cssText =
      "position:fixed;visibility:hidden;pointer-events:none;" +
      "padding:calc(var(--omnigent-safe-top,0px) + var(--omnigent-native-top-bar,0px) * var(--omnigent-top-bar-visible,0)) var(--omnigent-safe-right,0px) var(--omnigent-inset-bottom,var(--omnigent-safe-bottom,0px)) var(--omnigent-safe-left,0px)";
    (getEmbedRoot() ?? document.body).append(probe);
    const measure = () => {
      const style = window.getComputedStyle(probe);
      const next = {
        top: parseFloat(style.paddingTop) || 0,
        bottom: parseFloat(style.paddingBottom) || 0,
        left: parseFloat(style.paddingLeft) || 0,
        right: parseFloat(style.paddingRight) || 0,
      };
      setInsets((prev) =>
        prev.top === next.top &&
        prev.bottom === next.bottom &&
        prev.left === next.left &&
        prev.right === next.right
          ? prev
          : next,
      );
    };
    measure();
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(measure);
    observer?.observe(probe, { box: "border-box" });
    window.addEventListener("resize", measure);
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", measure);
      probe.remove();
    };
  }, [shouldMeasure]);
  return shouldMeasure ? insets : emptyInsets;
}

export function popupCollisionInsets(
  padding: number | Partial<typeof emptyInsets>,
  safeArea: typeof emptyInsets,
) {
  const insets =
    typeof padding === "number"
      ? { top: padding, bottom: padding, left: padding, right: padding }
      : padding;
  return {
    top: Math.max(insets.top ?? 0, safeArea.top),
    bottom: Math.max(insets.bottom ?? 0, safeArea.bottom),
    left: Math.max(insets.left ?? 8, safeArea.left),
    right: Math.max(insets.right ?? 8, safeArea.right),
  };
}

const PopupContext = createContext<{
  open: boolean;
  trigger: HTMLElement | null;
  setTrigger: (node: HTMLElement | null) => void;
}>({ open: false, trigger: null, setTrigger: () => {} });

export function AnchoredPopupProvider({ children, open }: { children: ReactNode; open: boolean }) {
  const [trigger, setTrigger] = useState<HTMLElement | null>(null);
  return (
    <PopupContext.Provider value={{ trigger, setTrigger, open }}>{children}</PopupContext.Provider>
  );
}

export function usePopupTriggerRef<T extends HTMLElement>(ref: Ref<T> | undefined) {
  const { setTrigger } = useContext(PopupContext);
  return useCallback(
    (node: T | null) => {
      setTrigger(node);
      if (typeof ref === "function") ref(node);
      else if (ref) ref.current = node;
    },
    [ref, setTrigger],
  );
}

function getPopupAnchorRow(trigger: HTMLElement) {
  const nearest = trigger.closest<HTMLElement>(
    ".workbench-app-bar, .chat-header, .workspace-control-header, .composer-shelf-content, .composer-shelf-surface",
  );
  return nearest?.closest<HTMLElement>(".composer-shelf-content") ?? nearest;
}

function popupTriggerSurface(trigger: HTMLElement) {
  return (
    trigger.querySelector<HTMLElement>(
      "[data-header-action-surface], [data-composer-shelf-face]",
    ) ?? trigger
  );
}

/** Trigger-relative offsets that mirror visible control insets outside its row. */
export function getPopupRowOffsets(trigger: HTMLElement) {
  const row = getPopupAnchorRow(trigger);
  if (!row) return null;
  const surface = popupTriggerSurface(trigger);
  const outer = row.getBoundingClientRect();
  const target = trigger.getBoundingClientRect();
  const paint = surface.getBoundingClientRect();
  if (!outer.height || !target.height || !paint.height) return null;
  // Shelves overlap the next card by their radius; that overlap is not a row inset.
  const bottom =
    outer.bottom +
    Math.min(
      0,
      parseFloat(trigger.ownerDocument.defaultView!.getComputedStyle(row).marginBottom) || 0,
    );
  return {
    top: target.top - outer.top + Math.max(0, paint.top - outer.top),
    bottom: bottom - target.bottom + Math.max(0, bottom - paint.bottom),
  };
}

/** Supply row spacing and bounds; Radix owns placement, shifting and flipping. */
export function useAnchoredPopupBounds(
  padding: number | Partial<Record<"top" | "bottom" | "left" | "right", number>> = 8,
  style?: CSSProperties,
  enabled = true,
  side: "top" | "bottom" | "left" | "right" = "bottom",
  sideOffset = 4,
  forwardedRef?: Ref<HTMLDivElement>,
) {
  const { trigger, open } = useContext(PopupContext);
  const safeArea = usePopupSafeArea(enabled && open);
  const [content, setContent] = useState<HTMLDivElement | null>(null);
  const contentRef = useCallback(
    (node: HTMLDivElement | null) => {
      setContent(node);
      if (typeof forwardedRef === "function") forwardedRef(node);
      else if (forwardedRef) forwardedRef.current = node;
    },
    [forwardedRef],
  );
  const [bounds, setBounds] = useState({
    offset: sideOffset,
    reserve: 0,
    row: false,
  });
  useLayoutEffect(() => {
    if (!trigger || !enabled || !open) return;
    const row = getPopupAnchorRow(trigger);
    const vertical = side === "top" || side === "bottom";
    const surface = popupTriggerSurface(trigger);
    const win = trigger.ownerDocument.defaultView!;
    const measure = () => {
      let offset = sideOffset,
        reserve = 0,
        anchored = false;
      if (row && vertical) {
        const offsets = getPopupRowOffsets(trigger);
        if (offsets) {
          const actualSide = content?.getAttribute("data-side") ?? side;
          offset = actualSide === "top" ? offsets.top : offsets.bottom;
          // Keep Radix's fit budget constant across asymmetric side changes.
          reserve = Math.max(offsets.top, offsets.bottom) - offset;
          anchored = true;
        }
      }
      setBounds((previous) =>
        previous.offset === offset && previous.reserve === reserve && previous.row === anchored
          ? previous
          : { offset, reserve, row: anchored },
      );
    };
    measure();
    if (!row || !vertical) return;
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(measure);
    for (const node of new Set([row, trigger, surface])) observer?.observe(node);
    const mutation = new MutationObserver(measure);
    if (content) mutation.observe(content, { attributes: true, attributeFilter: ["data-side"] });
    for (const node of new Set([
      row,
      trigger.closest("[data-list-density]"),
      trigger.ownerDocument.documentElement,
    ]))
      if (node)
        mutation.observe(node, {
          attributes: true,
          attributeFilter: ["class", "style", "data-list-density"],
        });
    win.addEventListener("resize", measure);
    win.addEventListener("scroll", measure, true);
    return () => {
      observer?.disconnect();
      mutation.disconnect();
      win.removeEventListener("resize", measure);
      win.removeEventListener("scroll", measure, true);
    };
  }, [trigger, content, enabled, open, side, sideOffset]);
  const insets = popupCollisionInsets(padding, safeArea);
  // Composer controls share the narrow layout's outer gutter at every pane width.
  const inComposer = Boolean(
    enabled &&
    open &&
    trigger?.closest(".composer-shelf-stack, [data-composer-card], [data-composer-popup]"),
  );
  const gutter = inComposer ? 24 : 0;
  const left = Math.max(insets.left ?? 8, gutter);
  const right = Math.max(insets.right ?? 8, gutter);
  return {
    ref: contentRef,
    sideOffset: enabled && open ? bounds.offset : sideOffset,
    "data-composer-popup": inComposer || undefined,
    "data-popup-row-anchor": (enabled && open && bounds.row) || undefined,
    collisionPadding: {
      ...insets,
      top: Math.max(insets.top ?? 0, gutter) + (enabled && open ? bounds.reserve : 0),
      bottom: Math.max(insets.bottom ?? 0, gutter) + (enabled && open ? bounds.reserve : 0),
      left,
      right,
    },
    style: {
      ...style,
      minWidth: 0,
      maxWidth: `min(${typeof style?.maxWidth === "number" ? `${style.maxWidth}px` : (style?.maxWidth ?? "100vw")}, var(--radix-popper-available-width, calc(100vw - ${left + right}px)))`,
    } as CSSProperties,
  };
}

export function usePopupOpenState(props: {
  open?: boolean;
  defaultOpen?: boolean;
  onOpenChange?: (open: boolean) => void;
}) {
  const [internalOpen, setInternalOpen] = useState(props.defaultOpen ?? false);
  return {
    open: props.open ?? internalOpen,
    onOpenChange: (next: boolean) => {
      setInternalOpen(next);
      props.onOpenChange?.(next);
    },
  };
}
