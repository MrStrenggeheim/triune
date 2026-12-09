import { useCallback, useEffect, useRef, useState } from "react";

// One gesture owns the visible destination in this workspace window.
let releaseOwner: (() => void) | null = null;

export function useDragSession<T>(onClear?: () => void) {
  const cleanup = useRef(onClear);
  cleanup.current = onClear;
  const [state, setState] = useState<{ active: boolean; destination: T | null }>({
    active: false,
    destination: null,
  });
  const listeners = useRef<AbortController | null>(null);
  const owns = useCallback(() => listeners.current !== null, []);
  const clear = useCallback(() => {
    if (!listeners.current) return;
    listeners.current.abort();
    listeners.current = null;
    releaseOwner = null;
    setState({ active: false, destination: null });
    cleanup.current?.();
  }, []);
  const begin = useCallback(() => {
    if (listeners.current) return;
    releaseOwner?.();
    const controller = new AbortController();
    listeners.current = controller;
    releaseOwner = clear;
    const options = { capture: true, signal: controller.signal };
    window.addEventListener(
      "keydown",
      (event) => {
        if (event.key === "Escape") clear();
      },
      options,
    );
    window.addEventListener("blur", clear, { signal: controller.signal });
    setState({ active: true, destination: null });
  }, [clear]);
  const preview = useCallback(
    (destination: T | null) => {
      if (owns())
        setState((old) =>
          Object.is(old.destination, destination) ? old : { active: true, destination },
        );
    },
    [owns],
  );
  useEffect(() => clear, [clear]);
  return { ...state, begin, preview, clear, owns };
}
