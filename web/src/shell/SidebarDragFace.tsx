import { useLayoutEffect, useRef, type CSSProperties, type ReactNode } from "react";

export function SidebarDragFace({
  presentation,
  style,
  children,
}: {
  presentation: "row" | "tab" | "pane";
  style: CSSProperties;
  children: ReactNode;
}) {
  const face = useRef<HTMLDivElement>(null);
  const previous = useRef(presentation);

  useLayoutEffect(() => {
    if (previous.current === presentation) return;
    previous.current = presentation;
    const motion = window.matchMedia("(prefers-reduced-motion: reduce)");
    if (motion.matches || !face.current) return;

    const animation = face.current.animate([{ opacity: 0.76 }, { opacity: 1 }], {
      duration: 100,
      easing: "ease-out",
    });
    const cancel = () => animation.cancel();
    motion.addEventListener("change", cancel);
    return () => {
      motion.removeEventListener("change", cancel);
      cancel();
    };
  }, [presentation]);

  return (
    <div
      ref={face}
      data-sidebar-drag-overlay=""
      data-drag-presentation={presentation}
      aria-hidden="true"
      className="pointer-events-none absolute transition-none"
      style={style}
    >
      {children}
    </div>
  );
}
