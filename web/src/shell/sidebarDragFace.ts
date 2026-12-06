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

/** The native compatibility path uses the same fixed grab anchor as the sensor overlay. */
export function liftNativeSidebarFace(source: HTMLElement, start: DragEvent) {
  const doc = source.ownerDocument;
  activeFaces.get(doc)?.();
  const rect = source.getBoundingClientRect();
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
  const paint = (x: number, y: number) => {
    host.style.transform = `translate3d(${x - grabX}px, ${y - grabY}px, 0)`;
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
  const follow = (event: DragEvent) => paint(event.clientX, event.clientY);
  doc.addEventListener("dragenter", follow, options);
  doc.addEventListener("dragover", follow, options);
  doc.addEventListener("dragend", clear, options);
  doc.addEventListener("drop", clear, options);
  return { clear };
}
