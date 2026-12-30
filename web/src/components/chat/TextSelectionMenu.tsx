// Modified for Triune.
import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ComponentPropsWithoutRef,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import { Button } from "@/components/ui/button";
import { getEmbedRoot } from "@/lib/host";

export const textSelectionMenuClassName =
  "selectionmenu slim-scrollbar fixed z-50 overflow-auto rounded-md bg-background! text-foreground shadow-menu ring-1 ring-border";
export const selectionMenuGap = "calc(var(--list-gap) * 2)";

export interface TextSelectionAction {
  label: string;
  icon: ReactNode;
  onSelect: () => void;
  closeOnSelect?: boolean;
}

// The toolbar and the picker's zero-size anchor share the same viewport coordinates.
export function useSelectionPosition(
  ref: React.RefObject<HTMLElement | null>,
  x: number,
  y: number,
  surface?: HTMLElement,
) {
  useLayoutEffect(() => {
    const menu = ref.current;
    if (!menu) return;
    const anchor = surface?.querySelector<HTMLElement>("[data-composer-card]");
    const stack = anchor?.previousElementSibling?.matches(".composer-shelf-stack")
      ? anchor.previousElementSibling
      : anchor?.closest(".composer-shelf-stack");
    const position = () => {
      const viewport = window.visualViewport;
      const left = (viewport?.offsetLeft ?? 0) + 8;
      const top = (viewport?.offsetTop ?? 0) + 8;
      const width = Math.max(0, (viewport?.width ?? window.innerWidth) - 16);
      const height = Math.max(0, (viewport?.height ?? window.innerHeight) - 16);
      const card = anchor?.getBoundingClientRect();
      let edge = card?.top ?? y;
      // Pending side chats wrap the card in a padded stack.
      if (stack) {
        for (const child of stack.children) {
          const shelf = child.getBoundingClientRect();
          if (shelf.height > 0) edge = Math.min(edge, shelf.top);
        }
      }
      const bottom = Math.min(edge, top + height);
      menu.style.maxWidth = `${width}px`;
      menu.style.maxHeight = card
        ? `min(var(--selection-max-height, 100vh), max(0px, ${bottom - top}px - ${selectionMenuGap}))`
        : `${height}px`;
      const rect = menu.getBoundingClientRect();
      const anchorX = card ? card.left + (card.width - rect.width) / 2 : x;
      menu.style.left = `${Math.max(left, Math.min(anchorX, left + width - rect.width))}px`;
      menu.style.top = card
        ? `max(${top}px, ${bottom - rect.height}px - ${selectionMenuGap})`
        : `${Math.max(top, bottom - rect.height)}px`;
    };
    const observer = new ResizeObserver(position);
    observer.observe(menu);
    if (anchor) observer.observe(anchor);
    if (stack) observer.observe(stack);
    if (surface) observer.observe(surface);
    position();
    window.addEventListener("resize", position);
    window.visualViewport?.addEventListener("resize", position);
    window.visualViewport?.addEventListener("scroll", position);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", position);
      window.visualViewport?.removeEventListener("resize", position);
      window.visualViewport?.removeEventListener("scroll", position);
    };
  }, [ref, x, y, surface]);
}

export function TextSelectionMenu({
  x,
  y,
  chatSurface,
  onMenu,
  actions,
  onClose,
  ...props
}: Omit<ComponentPropsWithoutRef<"div">, "children"> & {
  x: number;
  y: number;
  chatSurface?: HTMLElement;
  onMenu?: (menu: HTMLDivElement | null) => void;
  actions: TextSelectionAction[];
  onClose: () => void;
}) {
  const menuRef = useRef<HTMLDivElement>(null);
  const [activeIndex, setActiveIndex] = useState(0);

  useSelectionPosition(menuRef, x, y, chatSurface);
  useLayoutEffect(() => {
    onMenu?.(menuRef.current);
    return () => onMenu?.(null);
  }, [onMenu]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      onClose();
    };
    const onPointerDown = (event: PointerEvent) => {
      if (!chatSurface && event.target instanceof Node && !menuRef.current?.contains(event.target))
        onClose();
    };
    document.addEventListener("keydown", onKeyDown, true);
    document.addEventListener("pointerdown", onPointerDown);
    return () => {
      document.removeEventListener("keydown", onKeyDown, true);
      document.removeEventListener("pointerdown", onPointerDown);
    };
  }, [chatSurface, onClose]);

  // Panel containment changes the fixed-position origin; use the viewport.
  return createPortal(
    <div
      ref={menuRef}
      {...props}
      data-text-selection-menu
      role="menu"
      aria-label="Selected text"
      className={`${textSelectionMenuClassName} flex flex-wrap items-center gap-1 p-1`}
      style={{ left: x, top: y }}
      onPointerDown={(event) => event.preventDefault()}
      onMouseDown={(event) => event.preventDefault()}
      onKeyDown={(event) => {
        const items = Array.from(
          event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'),
        );
        const current = items.indexOf(document.activeElement as HTMLButtonElement);
        let next: number;
        switch (event.key) {
          case "ArrowRight":
          case "ArrowDown":
            next = (current + 1) % items.length;
            break;
          case "ArrowLeft":
          case "ArrowUp":
            next = (current - 1 + items.length) % items.length;
            break;
          case "Home":
            next = 0;
            break;
          case "End":
            next = items.length - 1;
            break;
          default:
            return;
        }
        event.preventDefault();
        event.stopPropagation();
        items[next]?.focus({ preventScroll: true });
      }}
    >
      {actions.map((action, index) => (
        <Button
          key={action.label}
          type="button"
          role="menuitem"
          variant="ghost"
          size="sm"
          tabIndex={Math.min(activeIndex, actions.length - 1) === index ? 0 : -1}
          onFocus={() => setActiveIndex(index)}
          onClick={() => {
            action.onSelect();
            if (action.closeOnSelect !== false) onClose();
          }}
        >
          {action.icon}
          {action.label}
        </Button>
      ))}
    </div>,
    getEmbedRoot() ?? document.body,
  );
}
