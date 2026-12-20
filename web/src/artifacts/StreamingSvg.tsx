// PolyForm Noncommercial 1.0.0; see LICENSING.md.
// Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
import { useLayoutEffect, useRef, useState } from "react";
import { ContentSkeleton } from "@/components/ui/loading";
import { useInlinePreviewBoundary } from "./inlinePreviewBoundary";
import { advanceSvg, type SvgPreview } from "./streamingSvgPreview";

export function StreamingSvg({ source }: { source: string }) {
  const container = useRef<HTMLDivElement>(null);
  const boundary = useInlinePreviewBoundary(container, true, undefined, 1);
  const cursor = useRef<SvgPreview | undefined>(undefined);
  const loading = useRef(false);
  const [loaded, setLoaded] = useState<{ url: string; ratio: number }>();

  useLayoutEffect(() => {
    const previous = cursor.current;
    const next = advanceSvg(source, previous);
    cursor.current = next;
    if (previous?.root !== next.root) setLoaded(undefined);
    if (loading.current || (previous?.root === next.root && previous?.url === next.url)) return;
    load(next);

    // Let one image finish, then skip directly to the newest drawable update.
    function load({ root, url }: SvgPreview) {
      if (!root || !url) return;
      loading.current = true;
      const image = new Image();
      const finish = (success: boolean) => {
        loading.current = false;
        const latest = cursor.current;
        if (!latest) return;
        if (success && latest.root === root) setLoaded({ url, ratio: root.ratio });
        if (latest.root !== root || latest.url !== url) load(latest);
      };
      image.onload = () => finish(true);
      image.onerror = () => finish(false);
      image.src = url;
    }
  }, [source]);

  useLayoutEffect(
    () => () => {
      cursor.current = undefined;
    },
    [],
  );

  return (
    <div
      ref={container}
      data-inline-preview
      data-streaming-svg
      className="relative w-full overflow-clip"
      style={{ ...boundary, aspectRatio: loaded?.ratio }}
    >
      {loaded ? (
        <img
          className="pointer-events-none absolute inset-0 size-full object-contain"
          src={loaded.url}
          alt="SVG figure"
          draggable={false}
        />
      ) : (
        <ContentSkeleton label="Loading figure…" />
      )}
    </div>
  );
}
