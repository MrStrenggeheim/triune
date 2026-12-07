export const TAB_MOUSE_SENSOR_OPTIONS = { activationConstraint: { distance: 6 } };

/** A visual copy for an overlay or native drag image. The source retains interaction and focus. */
export function cloneDragFace(source: HTMLElement): HTMLElement {
  const copy = source.cloneNode(true) as HTMLElement;
  copy.inert = true;
  copy.setAttribute("aria-hidden", "true");
  copy.removeAttribute("id");
  for (const element of copy.querySelectorAll("[id]")) element.removeAttribute("id");
  return copy;
}
