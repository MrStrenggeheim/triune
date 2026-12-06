// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
import { cloneDragFace } from "@/lib/dragFace";
import { getEmbedRoot } from "@/lib/host";

/** Both browser and sensor drags keep the grabbed point on the rendered row face. */
export function liftSidebarFace(
  source: HTMLElement,
  start: MouseEvent | Touch,
  native?: DataTransfer,
) {
  const doc = source.ownerDocument;
  const rect = source.getBoundingClientRect();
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
  let destination: Element | null = null;
  let lastX = start.clientX;
  let lastY = start.clientY;
  const paint = (x: number, y: number) => {
    lastX = x;
    lastY = y;
    let top = y - grabY;
    const target = destination?.getBoundingClientRect();
    if (target && top < target.bottom && top + rect.height > target.top) {
      // Keep the destination name and both dashed edges exposed under the pointer.
      const below = y + target.height + 4;
      top =
        below + rect.height <= doc.documentElement.clientHeight
          ? below
          : y - target.height - rect.height - 4;
    }
    host.style.transform = `translate3d(${x - grabX}px, ${top}px, 0)`;
  };
  paint(start.clientX, start.clientY);
  (getEmbedRoot() ?? doc.body).append(host);
  const controller = new AbortController();
  const options = { capture: true, passive: true, signal: controller.signal };
  const clear = () => {
    controller.abort();
    host.remove();
  };
  if (native) {
    native.setDragImage(doc.createElement("canvas"), 0, 0);
    doc.addEventListener("dragover", (event) => paint(event.clientX, event.clientY), options);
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
  return {
    clear,
    avoid(target: Element | null) {
      destination = target;
      paint(lastX, lastY);
    },
  };
}
