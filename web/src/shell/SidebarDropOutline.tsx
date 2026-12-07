import { useLayoutEffect, useRef } from "react";
import { createPortal } from "react-dom";
import { DropTargetSurface } from "@/components/DropTargetSurface";
import { getEmbedRoot } from "@/lib/host";

/** Paint above the lifted face, using the stationary target slot for geometry. */
export function SidebarDropOutline({
  target,
  hint,
  appearance,
}: {
  target: string;
  hint?: string;
  appearance: "sidebar-session" | "sidebar-section";
}) {
  const anchor = useRef<HTMLSpanElement>(null);
  const raisedHint = useRef<HTMLSpanElement>(null);
  const outline = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const surface = anchor.current?.parentElement;
    const slot = surface?.closest<HTMLElement>("[data-sidebar-session-id], [data-sidebar-drop]");
    const frame = outline.current;
    if (!surface || !slot || !frame) return;
    const nav = slot.closest("nav");
    const doc = slot.ownerDocument;
    const sync = () => {
      const rect = slot.getBoundingClientRect();
      const clip = nav?.getBoundingClientRect();
      const insets = clip && [
        clip.top - rect.top,
        rect.right - clip.right,
        rect.bottom - clip.bottom,
        clip.left - rect.left,
      ];
      const label = hint && slot.querySelector<HTMLElement>("[data-sidebar-drop-hint]");
      if (label && raisedHint.current) {
        const bounds = label.getBoundingClientRect();
        Object.assign(raisedHint.current.style, {
          left: `${bounds.left - rect.left}px`,
          top: `${bounds.top - rect.top}px`,
          width: `${bounds.width}px`,
          height: `${bounds.height}px`,
        });
      }
      Object.assign(frame.style, {
        left: `${rect.left}px`,
        top: `${rect.top}px`,
        width: `${rect.width}px`,
        height: `${rect.height}px`,
        clipPath: insets
          ? `inset(${insets.map((value) => Math.max(0, value) + "px").join(" ")})`
          : "",
      });
    };
    sync();
    const resize = new ResizeObserver(sync);
    resize.observe(slot);
    if (nav) resize.observe(nav);
    const list = slot.closest("[data-testid=sidebar-conversation-list]");
    if (list) resize.observe(list);
    doc.addEventListener("scroll", sync, true);
    doc.defaultView?.addEventListener("resize", sync);
    return () => {
      resize.disconnect();
      doc.removeEventListener("scroll", sync, true);
      doc.defaultView?.removeEventListener("resize", sync);
    };
  }, [hint]);
  return (
    <>
      <span ref={anchor} aria-hidden="true" className="pointer-events-none absolute inset-0" />
      {createPortal(
        <div
          ref={outline}
          aria-hidden="true"
          data-sidebar-destination-outline=""
          data-sidebar-outline-for={target}
          className="pointer-events-none fixed z-[10000]"
        >
          <DropTargetSurface appearance={appearance} />
          {hint && (
            <span
              ref={raisedHint}
              data-sidebar-raised-hint=""
              className="sidebar-root-hint absolute bg-sidebar"
            >
              {hint}
            </span>
          )}
        </div>,
        getEmbedRoot() ?? document.body,
      )}
    </>
  );
}
