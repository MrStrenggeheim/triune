// Modified for Triune.
import { MinusIcon, PlusIcon, ScanIcon, XIcon } from "lucide-react";
import { useInlinePreviewBoundary } from "@/artifacts/inlinePreviewBoundary";
import { HeaderActionButton } from "@/components/HeaderActionButton";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import type { ComponentProps, CSSProperties, ReactNode, RefObject } from "react";
import { cloneElement, isValidElement, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useResolvedThemeMode } from "@/components/theme/useResolvedThemeMode";
import { useMermaidAppearance } from "./mermaidTheme";
import "./MermaidBlock.css";

// Streamdown portals fullscreen to document.body, outside the embed's scoped CSS.
export const MERMAID_NO_FULLSCREEN = { fullscreen: false } as const;
export const MERMAID_INLINE_CONTROLS = { ...MERMAID_NO_FULLSCREEN, panZoom: false } as const;

// Reproduced from Streamdown 2.5's own "View fullscreen" / "Exit fullscreen"
// glyphs so our button matches the download/copy icons in the same mermaid bar.
export const FullscreenIcon = (props: ComponentProps<"svg">) => (
  <svg fill="none" height={16} viewBox="0 0 16 16" width={16} {...props}>
    <path
      clipRule="evenodd"
      d="M1 5.25V6H2.5V5.25V2.5H5.25H6V1H5.25H2C1.44772 1 1 1.44772 1 2V5.25ZM5.25 14.9994H6V13.4994H5.25H2.5V10.7494V9.99939H1V10.7494V13.9994C1 14.5517 1.44772 14.9994 2 14.9994H5.25ZM15 10V10.75V14C15 14.5523 14.5523 15 14 15H10.75H10V13.5H10.75H13.5V10.75V10H15ZM10.75 1H10V2.5H10.75H13.5V5.25V6H15V5.25V2C15 1.44772 14.5523 1 14 1H10.75Z"
      fill="currentColor"
      fillRule="evenodd"
    />
  </svg>
);

export function isMermaidPre(children: ReactNode): boolean {
  return (
    isValidElement<{ className?: string }>(children) &&
    (children.props.className?.split(/\s+/).includes("language-mermaid") ?? false)
  );
}

// Reuse the sanitized inline SVG without rerunning Mermaid or copying toolbar icons.
function MermaidFullscreen({ blockRef }: { blockRef: RefObject<HTMLDivElement | null> }) {
  const [diagram, setDiagram] = useState<{ markup: string; ratio: number } | null>(null);
  const [zoom, setZoom] = useState(1);
  const viewportRef = useRef<HTMLDivElement>(null);

  const openFullscreen = () => {
    // The rendered diagram is Mermaid's own <svg id="mermaid-…"> — scope to it so
    // we don't clone a toolbar/zoom-control icon (all 16×16 <svg>s in the block).
    const svg = blockRef.current?.querySelector<SVGSVGElement>('svg[id^="mermaid-"]');
    if (!svg) return;
    const { width, height } = svg.viewBox.baseVal;
    setZoom(1);
    setDiagram({ markup: svg.outerHTML, ratio: width > 0 && height > 0 ? width / height : 1 });
  };

  return (
    <Dialog open={diagram !== null} onOpenChange={(open) => !open && setDiagram(null)}>
      <DialogTrigger asChild>
        <HeaderActionButton aria-label="View fullscreen" onClick={openFullscreen}>
          <FullscreenIcon />
        </HeaderActionButton>
      </DialogTrigger>
      {diagram && (
        <DialogContent
          aria-describedby={undefined}
          className="mermaid-fullscreen top-0 left-0 flex h-dvh max-w-none translate-x-0 translate-y-0 flex-col gap-0 rounded-none bg-background p-0 shadow-none sm:max-w-none"
          overlay={false}
          showCloseButton={false}
          style={{ top: 0, maxHeight: "none" }}
          onKeyDownCapture={(event) => {
            if (event.key !== "Escape") return;
            event.preventDefault();
            setDiagram(null);
          }}
        >
          <DialogTitle className="sr-only">Mermaid diagram</DialogTitle>
          <div className="flex shrink-0 justify-end gap-1 px-2">
            <HeaderActionButton
              aria-label="Zoom out"
              disabled={zoom === 1}
              onClick={() => setZoom((level) => Math.max(1, level - 0.25))}
            >
              <MinusIcon />
            </HeaderActionButton>
            <HeaderActionButton
              aria-label="Fit to view"
              onClick={() => {
                setZoom(1);
                viewportRef.current?.scrollTo(0, 0);
              }}
            >
              <ScanIcon />
            </HeaderActionButton>
            <HeaderActionButton
              aria-label="Zoom in"
              disabled={zoom === 3}
              onClick={() => setZoom((level) => Math.min(3, level + 0.25))}
            >
              <PlusIcon />
            </HeaderActionButton>
            <DialogClose asChild>
              <HeaderActionButton aria-label="Exit fullscreen">
                <XIcon />
              </HeaderActionButton>
            </DialogClose>
          </div>
          <div
            ref={viewportRef}
            tabIndex={0}
            role="region"
            aria-label="Zoomed diagram"
            className="mermaid-fullscreen-viewport min-h-0 flex-1 overflow-auto"
          >
            <div
              className="mermaid-fullscreen-canvas"
              style={{ "--mermaid-ratio": diagram.ratio, "--mermaid-zoom": zoom } as CSSProperties}
              // Mermaid supplies the same sanitized SVG used by the inline render.
              dangerouslySetInnerHTML={{ __html: diagram.markup }}
            />
          </div>
        </DialogContent>
      )}
    </Dialog>
  );
}

// Retain Streamdown's renderer/actions inside one preview frame.
export function MermaidBlock({ block, inline = true }: { block: ReactNode; inline?: boolean }) {
  const blockRef = useRef<HTMLDivElement>(null);
  const [inlineDiagram, setInlineDiagram] = useState<{
    svg: SVGSVGElement;
    actions: HTMLElement | null;
  } | null>(null);
  const boundary = useInlinePreviewBoundary(blockRef, inline);
  const mode = useResolvedThemeMode();
  const appearance = useMermaidAppearance(mode);
  const inlineSvg = inlineDiagram?.svg;
  useLayoutEffect(() => {
    const node = blockRef.current;
    if (!node || !inlineSvg) return;
    // Touch needs 44px targets with clearance above and below.
    const measure = () =>
      node.toggleAttribute("data-mermaid-short", inlineSvg.getBoundingClientRect().height < 52);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(inlineSvg);
    return () => {
      observer.disconnect();
      node.removeAttribute("data-mermaid-short");
    };
  }, [inlineSvg]);
  useLayoutEffect(() => {
    const node = blockRef.current;
    if (!node) return;
    const prepare = () => {
      const body = node.querySelector<HTMLElement>(
        '[data-streamdown="mermaid-block"] > div:last-child',
      );
      if (body) {
        body.setAttribute("role", "region");
        body.setAttribute("aria-label", "Diagram preview");
        if (!inline) body.tabIndex = 0;
      }
      if (!inline) return;
      const diagram = body?.querySelector<HTMLElement>('[data-streamdown="mermaid"]');
      const svg = diagram?.querySelector<SVGSVGElement>('svg[id^="mermaid-"]');
      body?.toggleAttribute("data-mermaid-static", !!svg);
      if (!diagram || !svg) {
        setInlineDiagram(null);
        return;
      }
      const { width, height } = svg.viewBox.baseVal;
      if (width > 0 && height > 0) {
        diagram.style.setProperty("--mermaid-ratio", String(width / height));
      }
      const actions = node.querySelector<HTMLElement>('[data-streamdown="mermaid-block-actions"]');
      setInlineDiagram((previous) =>
        previous?.svg === svg && previous.actions === actions ? previous : { svg, actions },
      );
    };
    prepare();
    const observer = new MutationObserver(prepare);
    observer.observe(node, { childList: true, subtree: true });
    return () => observer.disconnect();
  }, [inline]);
  const style: CSSProperties & { "--mermaid-inline-cap"?: CSSProperties["maxHeight"] } = {
    ...boundary,
    "--mermaid-inline-cap": boundary?.maxHeight,
  };
  return (
    <div
      ref={blockRef}
      className={`chat-mermaid relative flex min-h-0 flex-col ${inline ? "w-full" : "overflow-hidden rounded-lg border border-border bg-background [&_[data-streamdown=mermaid]_svg]:shrink-0"}`}
      style={style}
      data-inline-preview={inline || undefined}
    >
      {isValidElement(block) ? cloneElement(block, { key: appearance.key }) : block}
      {inlineDiagram?.actions
        ? createPortal(<MermaidFullscreen blockRef={blockRef} />, inlineDiagram.actions)
        : (!inline || inlineDiagram) && (
            <div
              className={
                inline ? "mermaid-inline-expand" : "absolute top-2 right-2 z-20 flex items-center"
              }
            >
              <MermaidFullscreen blockRef={blockRef} />
            </div>
          )}
    </div>
  );
}

function MermaidPre({ children, inline = true }: ComponentProps<"pre"> & { inline?: boolean }) {
  // Preserve Streamdown's default handling of ordinary code fences.
  const block = isValidElement(children)
    ? cloneElement(children, { "data-block": "true" } as Record<string, unknown>)
    : children;
  return isMermaidPre(children) ? <MermaidBlock block={block} inline={inline} /> : block;
}

function MermaidViewPre(props: ComponentProps<"pre">) {
  return <MermaidPre {...props} inline={false} />;
}

// Keep the replacement toolbar and disabled native fullscreen together on every surface.
export const MERMAID_STREAMDOWN_PROPS = {
  components: { pre: MermaidPre },
  controls: { mermaid: MERMAID_INLINE_CONTROLS },
};

/** Standalone/editor views keep their own scrolling and full-height geometry. */
export const MERMAID_PREVIEW_STREAMDOWN_PROPS = {
  ...MERMAID_STREAMDOWN_PROPS,
  components: { pre: MermaidViewPre },
  controls: { mermaid: MERMAID_NO_FULLSCREEN },
};
