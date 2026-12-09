import { useLayoutEffect, useRef, useState } from "react";

import { cn } from "@/lib/utils";

export function SidebarSessionTitle({ label, className }: { label: string; className?: string }) {
  const viewport = useRef<HTMLSpanElement>(null);
  const text = useRef<HTMLSpanElement>(null);
  const [hovered, setHovered] = useState(false);

  useLayoutEffect(() => {
    if (!hovered || !viewport.current || !text.current) return;
    const clip = viewport.current;
    const track = text.current;
    const motion = window.matchMedia("(prefers-reduced-motion: reduce)");
    let animation: Animation | undefined;
    let previousDistance: number | undefined;

    function measure() {
      const distance = track.getBoundingClientRect().width - clip.getBoundingClientRect().width;
      const travel = motion.matches ? 0 : Math.max(0, distance);
      if (motion.matches && distance > 0) clip.title = label;
      else clip.removeAttribute("title");
      if (travel === previousDistance) return;
      previousDistance = travel;
      animation?.cancel();
      if (travel > 0) {
        animation = track.animate(
          [{ transform: "translateX(0)" }, { transform: `translateX(-${travel}px)` }],
          { delay: 500, duration: (travel / 32) * 1000, easing: "linear", fill: "forwards" },
        );
      }
    }

    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(clip);
    observer.observe(track);
    motion.addEventListener("change", measure);
    return () => {
      observer.disconnect();
      motion.removeEventListener("change", measure);
      animation?.cancel();
      clip.removeAttribute("title");
    };
  }, [hovered, label]);

  return (
    <span
      ref={viewport}
      className={cn("min-w-0 truncate", hovered && "motion-safe:text-clip", className)}
      onPointerEnter={(event) => setHovered(event.pointerType === "mouse")}
      onPointerLeave={() => setHovered(false)}
      onPointerCancel={() => setHovered(false)}
    >
      <span
        ref={text}
        className={hovered ? "motion-safe:inline-block motion-safe:align-top" : undefined}
      >
        {label}
      </span>
    </span>
  );
}
