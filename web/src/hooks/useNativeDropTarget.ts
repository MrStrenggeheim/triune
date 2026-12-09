import { useEffect, useRef } from "react";

import { useDragSession } from "./useDragSession";

interface NativeDropOptions<T> {
  destination: (event: DragEvent) => T | null;
  types: readonly string[];
  capture?: boolean;
  onDragOver?: (event: DragEvent, destination: T | null) => void;
  onDrop: (event: DragEvent) => void;
  onClear?: () => void;
}

/** Track accepted native drags across nested elements without rebinding on each hover. */
export function useNativeDropTarget<T>(target: HTMLElement | null, options: NativeDropOptions<T>) {
  const depth = useRef(0);
  const latest = useRef(options);
  latest.current = options;
  const { active, destination, begin, preview, clear, owns } = useDragSession<T>(() => {
    depth.current = 0;
    latest.current.onClear?.();
  });
  const capture = options.capture ?? false;

  useEffect(() => {
    if (!target) return;
    depth.current = 0;
    let observed = false;
    const accepts = (event: DragEvent) =>
      Array.from(event.dataTransfer?.types ?? []).some((type) =>
        latest.current.types.includes(type),
      );
    const show = (event: DragEvent) => {
      observed = true;
      begin();
      const resolved = latest.current.destination(event);
      preview(resolved);
      return resolved;
    };
    const enter = (event: DragEvent) => {
      if (!accepts(event)) return;
      depth.current += 1;
      show(event);
    };
    const leave = (event: DragEvent) => {
      if (!accepts(event)) return;
      depth.current = Math.max(0, depth.current - 1);
      if (depth.current === 0) clear();
    };
    const over = (event: DragEvent) => {
      if (!accepts(event)) return;
      event.preventDefault();
      const resolved = show(event);
      latest.current.onDragOver?.(event, resolved);
    };
    const drop = (event: DragEvent) => {
      if (!accepts(event)) return;
      event.preventDefault();
      if (observed && !owns()) return;
      observed = true;
      try {
        latest.current.onDrop(event);
      } finally {
        clear();
      }
    };
    const end = (event: DragEvent) => {
      if (!event.dataTransfer?.types.length || accepts(event)) clear();
    };
    const outsideDrop = (event: DragEvent) => {
      if (!event.composedPath().includes(target)) end(event);
    };
    target.addEventListener("dragenter", enter, capture);
    target.addEventListener("dragleave", leave, capture);
    target.addEventListener("dragover", over, capture);
    target.addEventListener("drop", drop, capture);
    window.addEventListener("dragend", end);
    window.addEventListener("drop", outsideDrop, true);
    return () => {
      target.removeEventListener("dragenter", enter, capture);
      target.removeEventListener("dragleave", leave, capture);
      target.removeEventListener("dragover", over, capture);
      target.removeEventListener("drop", drop, capture);
      window.removeEventListener("dragend", end);
      window.removeEventListener("drop", outsideDrop, true);
      clear();
    };
  }, [target, capture, begin, preview, clear, owns]);

  return { active, destination };
}
