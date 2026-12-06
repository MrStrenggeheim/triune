// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
import { cloneDragFace } from "@/lib/dragFace";
import { getEmbedRoot } from "@/lib/host";

const activeFaces = new WeakMap<Document, () => void>();

// A loaded image has its own bitmap, even in browsers that cannot snapshot detached elements.
export const EMPTY_DRAG_IMAGE =
  "data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7";

export function suppressNativeSidebarFace(transfer: DataTransfer, image: HTMLImageElement | null) {
  if (!image?.isConnected || !image.complete || !image.naturalWidth || !transfer.setDragImage)
    return false;
  transfer.setDragImage(image, 0, 0);
  return true;
}

/** The source owns its copy for the entire gesture, including transitions between drop targets. */
export function liftSidebarFace(
  source: HTMLElement,
  start: MouseEvent | Touch,
  list: HTMLElement | null,
  native = false,
) {
  const doc = source.ownerDocument;
  activeFaces.get(doc)?.();
  const rect = source.getBoundingClientRect();
  const scrollport = list?.closest("nav");
  const viewport = doc.createElement("div");
  viewport.className = "sidebar-drag-viewport";
  viewport.inert = true;
  viewport.setAttribute("aria-hidden", "true");
  const grabX = start.clientX - rect.left;
  const grabY = start.clientY - rect.top;
  const host = doc.createElement("div");
  host.dataset.sidebarDragOverlay = "";
  host.inert = true;
  host.setAttribute("aria-hidden", "true");
  host.style.width = `${rect.width}px`;
  host.style.height = `${rect.height}px`;
  const copy = cloneDragFace(source);
  host.append(copy);
  const clearance = rect.height + 4;
  const below = start.clientY + clearance + rect.height <= doc.documentElement.clientHeight;
  const offset = below ? grabY + clearance : grabY - rect.height - clearance;
  const paint = (x: number, y: number) => {
    let top = y - grabY;
    if (list && scrollport) {
      // The list and scrollport stay put as individual rows light up or make room.
      // Ease back to the grab point across the gutter instead of switching on each row edge.
      const content = list.getBoundingClientRect();
      const bounds = scrollport.getBoundingClientRect();
      const distance = Math.max(
        0,
        content.left - x,
        x - content.right,
        Math.max(content.top, bounds.top) - y,
        y - Math.min(content.bottom, bounds.bottom),
      );
      top += offset * Math.max(0, 1 - distance / (2 * clearance));
    }
    top = Math.max(0, Math.min(doc.documentElement.clientHeight - rect.height, top));
    host.style.transform = `translate3d(${x - grabX}px, ${top}px, 0)`;
  };
  paint(start.clientX, start.clientY);
  viewport.append(host);
  (getEmbedRoot() ?? doc.body).append(viewport);
  const controller = new AbortController();
  const options = { capture: true, passive: true, signal: controller.signal };
  const clear = () => {
    controller.abort();
    viewport.remove();
    if (activeFaces.get(doc) === clear) activeFaces.delete(doc);
  };
  activeFaces.set(doc, clear);
  if (native) {
    const follow = (event: DragEvent) => paint(event.clientX, event.clientY);
    doc.addEventListener("dragenter", follow, options);
    doc.addEventListener("dragover", follow, options);
    doc.addEventListener("dragend", clear, options);
    doc.addEventListener("drop", clear, options);
  } else {
    doc.addEventListener("mousemove", (event) => paint(event.clientX, event.clientY), options);
    doc.addEventListener(
      "touchmove",
      (event) => {
        const touch = event.touches[0];
        if (touch) paint(touch.clientX, touch.clientY);
      },
      options,
    );
  }
  return { clear };
}
