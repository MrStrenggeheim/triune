// Triune additions: PolyForm Noncommercial 1.0.0; see LICENSING.md.
import { createContext, useEffect, useRef, useState, useSyncExternalStore } from "react";
import type { ReactNode, RefObject } from "react";
import { cn } from "@/lib/utils";

const DESKTOP_QUERY = "(min-width: 768px) and (hover: hover) and (pointer: fine)";
const CREDENTIAL_PATH =
  /(?:^|\/)(?:auth|oauth2?|authorize|login|log-in|signin|sign-in|token|reset-password|password-reset|magic-link)(?:\/|$)/i;
const CREDENTIAL_FIELD =
  /(?:^|[-_])(?:token|secret|password|credential|signature|authorization|auth|api[-_]?key|session(?:id)?|code|sig|key)(?:$|[-_])/i;

export const DesktopLinkDestinationContext = createContext(false);

function subscribe(callback: () => void) {
  const media = window.matchMedia(DESKTOP_QUERY);
  media.addEventListener("change", callback);
  return () => media.removeEventListener("change", callback);
}

function desktopSnapshot() {
  return window.matchMedia(DESKTOP_QUERY).matches;
}

interface Destination {
  anchor: HTMLAnchorElement;
  href: string;
  domain: string;
  path: string;
}

function linkAt(view: HTMLDivElement, target: EventTarget | null) {
  const link = target instanceof Element ? target.closest<HTMLAnchorElement>("a[href]") : null;
  if (
    !link ||
    link.closest("[data-workbench-view]") !== view ||
    link.closest("[data-omnigent-file]")
  )
    return null;
  return link;
}

function credentialField(name: string) {
  return CREDENTIAL_FIELD.test(name.replace(/([a-z])([A-Z])/g, "$1-$2"));
}

function visiblePath(url: URL) {
  if (CREDENTIAL_PATH.test(url.pathname)) return "";
  const search = url.searchParams;
  const sensitive = [...search.keys()].filter(credentialField);
  const query = new URLSearchParams(search);
  for (const name of sensitive) query.delete(name);
  const cleanedQuery = query.size ? `?${query}` : "";
  const fragment = new URLSearchParams(url.hash.slice(1));
  const hash = [...fragment.keys()].some(credentialField) ? "" : url.hash;
  return url.pathname + (sensitive.length ? cleanedQuery : url.search) + hash;
}

function destinationFor(anchor: HTMLAnchorElement | null): Destination | null {
  const href = anchor?.getAttribute("href")?.trim();
  if (!anchor || !href || !/^(?:https?:\/\/|\/\/)/i.test(href)) return null;
  try {
    const url = new URL(href, anchor.baseURI);
    if (
      url.origin === anchor.ownerDocument.location.origin ||
      (url.protocol !== "https:" && url.protocol !== "http:")
    )
      return null;
    return { anchor, href, domain: url.host, path: visiblePath(url) };
  } catch {
    return null;
  }
}

function LinkDestination({ viewRef }: { viewRef: RefObject<HTMLDivElement | null> }) {
  const [preview, setPreview] = useState<{ link: Destination; right: boolean } | null>(null);

  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    const win = view.ownerDocument.defaultView;
    if (!win) return;
    let hovered: Destination | null = null;
    let focused: Destination | null = null;
    let displayed: Destination | null = null;
    let right = false;
    let displayedRight = false;

    const publish = () => {
      const link = hovered ?? focused;
      const nextRight = hovered !== null && right;
      if (displayed === link && displayedRight === nextRight) return;
      if (!displayed && link)
        observer.observe(view, { subtree: true, childList: true, attributeFilter: ["href"] });
      if (displayed && !link) observer.disconnect();
      displayed = link;
      displayedRight = nextRight;
      setPreview(link ? { link, right: nextRight } : null);
    };

    const refresh = (link: Destination | null) => {
      if (!link || linkAt(view, link.anchor) !== link.anchor) return null;
      return link.anchor.getAttribute("href")?.trim() === link.href
        ? link
        : destinationFor(link.anchor);
    };
    const observer = new MutationObserver(() => {
      hovered = refresh(hovered);
      focused = refresh(focused);
      publish();
    });

    const avoidPointer = (event: PointerEvent) => {
      const bounds = view.getBoundingClientRect();
      return (
        event.clientY >= bounds.bottom - 28 &&
        event.clientX < bounds.left + Math.min(bounds.width / 2, 512)
      );
    };
    const hoverLink = (target: EventTarget | null, event: PointerEvent) => {
      if (event.pointerType !== "mouse") return;
      const anchor = linkAt(view, target);
      if (anchor !== hovered?.anchor) hovered = destinationFor(anchor);
      right = hovered !== null && avoidPointer(event);
      publish();
    };
    const onPointerOver = (event: PointerEvent) => hoverLink(event.target, event);
    const onPointerOut = (event: PointerEvent) => hoverLink(event.relatedTarget, event);
    const onPointerMove = (event: PointerEvent) => {
      if (!hovered || event.pointerType !== "mouse") return;
      const nextRight = avoidPointer(event);
      if (nextRight === right) return;
      right = nextRight;
      publish();
    };
    const onFocusIn = (event: FocusEvent) => {
      const anchor = linkAt(view, event.target);
      focused = anchor?.matches(":focus-visible") ? destinationFor(anchor) : null;
      publish();
    };
    const onFocusOut = () => {
      focused = null;
      publish();
    };
    const clear = () => {
      hovered = null;
      focused = null;
      publish();
    };
    const onPointerDown = (event: PointerEvent) => {
      if (event.pointerType !== "mouse") clear();
    };

    view.addEventListener("pointerover", onPointerOver);
    view.addEventListener("pointerout", onPointerOut);
    view.addEventListener("pointermove", onPointerMove);
    view.addEventListener("pointerdown", onPointerDown);
    view.addEventListener("focusin", onFocusIn);
    view.addEventListener("focusout", onFocusOut);
    win.addEventListener("blur", clear);
    return () => {
      view.removeEventListener("pointerover", onPointerOver);
      view.removeEventListener("pointerout", onPointerOut);
      view.removeEventListener("pointermove", onPointerMove);
      view.removeEventListener("pointerdown", onPointerDown);
      view.removeEventListener("focusin", onFocusIn);
      view.removeEventListener("focusout", onFocusOut);
      win.removeEventListener("blur", clear);
      observer.disconnect();
    };
  }, [viewRef]);

  if (!preview) return null;
  return (
    <div
      data-testid="link-destination"
      aria-hidden="true"
      className={cn(
        "pointer-events-none absolute bottom-0 z-20 max-w-[min(100%,32rem)] truncate bg-muted px-2 py-0.5 text-[12px] leading-4 text-muted-foreground",
        preview.right ? "right-0 rounded-tl-md" : "left-0 rounded-tr-md",
      )}
    >
      <span className="font-medium text-foreground">{preview.link.domain}</span>
      {preview.link.path}
    </div>
  );
}

export function WorkbenchLinkDestination({
  viewId,
  visible,
  children,
}: {
  viewId: string;
  visible: boolean;
  children: ReactNode;
}) {
  const desktop = useSyncExternalStore(subscribe, desktopSnapshot, () => false);
  const viewRef = useRef<HTMLDivElement>(null);
  return (
    <div ref={viewRef} className="relative h-full min-h-0" data-workbench-view={viewId}>
      <DesktopLinkDestinationContext.Provider value={desktop}>
        {children}
      </DesktopLinkDestinationContext.Provider>
      {desktop && visible && <LinkDestination key={viewId} viewRef={viewRef} />}
    </div>
  );
}
