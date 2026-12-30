// Modified for Triune.
import {
  createContext,
  type CSSProperties,
  type ReactNode,
  useContext,
  useLayoutEffect,
  useRef,
} from "react";

import { cn } from "@/lib/utils";

/** A route can retain positions for its own history entries, including lazy pages. */
export const PageScrollHistory = createContext<{
  entry: string;
  positions: Map<string, number>;
  initialTop?: number;
} | null>(null);

/**
 * The single scroll primitive for routed pages. It owns the one thing every
 * page used to reinvent by hand: keeping content clear of the chrome at the top
 * (the AppShell header + OS safe area) and bottom (the iOS native chat/terminal
 * bar + OS safe area).
 *
 * All of that comes from the shared inset variables defined in index.css
 * (`--triune-header-height`, `--triune-inset-top/bottom`). Off the iOS shell
 * those resolve to `0` / plain `env(safe-area-*)`, so the SAME component renders
 * correctly in the browser, Electron, and the iOS shell with no runtime branch.
 *
 * This is the "respect the inset" side of the system. Full-bleed elements that
 * intentionally ignore the inset (the webview, app-shell background, sidebar
 * drawer) simply don't use this — they stay edge-to-edge as before.
 */
interface PageScrollProps {
  children: ReactNode;
  /** Reserve room for the AppShell's absolute header at the top. Default true. */
  clearHeader?: boolean;
  /** Reserve the top OS safe-area inset. Default true. */
  insetTop?: boolean;
  /** Reserve the bottom inset (safe area + native chat/terminal bar). Default true. */
  insetBottom?: boolean;
  /** Extra top padding beyond the header/inset, as a CSS length. */
  extraTop?: string;
  /** Extra bottom padding beyond the inset, as a CSS length. */
  extraBottom?: string;
  /** Max-width class for the centered content column. Default "max-w-3xl". */
  maxWidthClassName?: string;
  /** Extra classes for the centered content column (e.g. horizontal padding). */
  contentClassName?: string;
  /** Extra classes for the scroll container itself. */
  className?: string;
  /** Forwarded to the scroll container (e.g. data-testid). */
  "data-testid"?: string;
}

export function PageScroll({
  children,
  clearHeader = true,
  insetTop = true,
  insetBottom = true,
  extraTop = "1.5rem",
  extraBottom = "2rem",
  maxWidthClassName = "max-w-3xl",
  contentClassName,
  className,
  "data-testid": testId,
}: PageScrollProps) {
  const viewport = useRef<HTMLDivElement>(null);
  const history = useContext(PageScrollHistory);
  useLayoutEffect(() => {
    const element = viewport.current;
    if (!history || !element) return;
    const { entry, positions } = history;
    const top = positions.get(entry) ?? history.initialTop;
    // Keep the browser from shifting the restored offset while overlay scrollbars mount.
    const anchor = element.style.overflowAnchor;
    let frame = 0;
    if (top !== undefined) {
      element.style.overflowAnchor = "none";
      element.scrollTop = top;
      frame = requestAnimationFrame(() => {
        frame = requestAnimationFrame(() => {
          element.style.overflowAnchor = anchor;
        });
      });
    }
    return () => {
      cancelAnimationFrame(frame);
      element.style.overflowAnchor = anchor;
      positions.set(entry, element.scrollTop);
    };
  }, [history]);

  // Padding is composed from the shared inset vars rather than the old fixed
  // `pt-14 py-8`, so the bottom always clears the native bar + home indicator
  // and the top always clears the header + notch — the bug those magic numbers
  // missed. The padding lives on the scroll container so the last item can
  // scroll up clear of the bar.
  const style: CSSProperties = {
    paddingTop: `calc(${extraTop}${clearHeader ? " + var(--triune-header-height)" : ""}${
      insetTop ? " + var(--triune-inset-top)" : ""
    })`,
    paddingBottom: `calc(${extraBottom}${insetBottom ? " + var(--triune-inset-bottom)" : ""})`,
  };

  return (
    <div
      ref={viewport}
      data-testid={testId}
      className={cn("min-h-0 w-full flex-1 overflow-y-auto", className)}
      style={style}
    >
      <div className={cn("mx-auto w-full", maxWidthClassName, contentClassName)}>{children}</div>
    </div>
  );
}
