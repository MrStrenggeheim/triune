// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
import { ContentSkeleton } from "@/components/ui/loading";
import type { ResolvedThemeMode } from "@/components/theme/themeMode";
import type { DiagramPlugin } from "@streamdown/mermaid";
import { CheckIcon, CopyIcon, DownloadIcon } from "lucide-react";
import {
  cloneElement,
  isValidElement,
  lazy,
  Suspense,
  type ComponentProps,
  type ReactNode,
} from "react";
import {
  parseMarkdownIntoBlocks,
  type IconMap,
  type MermaidErrorComponentProps,
  type MermaidOptions,
} from "streamdown";

const MermaidBlock = lazy(() =>
  import("./MermaidBlock").then(({ MermaidBlock }) => ({ default: MermaidBlock })),
);
const MermaidError = lazy(() =>
  import("./MermaidError").then(({ MermaidError }) => ({ default: MermaidError })),
);

// Streamdown portals fullscreen to document.body, outside the embed's scoped CSS.
const MERMAID_NO_FULLSCREEN = { fullscreen: false } as const;
export const MERMAID_INLINE_CONTROLS = { ...MERMAID_NO_FULLSCREEN, panZoom: false } as const;
export const PREVIEW_STREAMDOWN_ICONS = {
  CheckIcon,
  CopyIcon,
  DownloadIcon,
} satisfies Partial<IconMap>;

export function isMermaidPre(children: ReactNode): boolean {
  return (
    isValidElement<{ className?: string }>(children) &&
    (children.props.className?.split(/\s+/).includes("language-mermaid") ?? false)
  );
}

export function LazyMermaidBlock(props: ComponentProps<typeof MermaidBlock>) {
  return (
    <Suspense fallback={<ContentSkeleton label="Loading diagram…" rows={3} />}>
      <MermaidBlock {...props} />
    </Suspense>
  );
}

function MermaidPre({ children, source }: ComponentProps<"pre"> & { source?: string }) {
  const block = isValidElement(children)
    ? cloneElement(children, {
        "data-block": "true",
        ...(source !== undefined && { children: source }),
      } as Record<string, unknown>)
    : children;
  if (!isMermaidPre(children)) return block;
  return <LazyMermaidBlock block={block} inline={source === undefined} />;
}

const CODE_FENCE = /`{3}|~{3}/;

// Streamdown's lexer normalizes CRLF before handing each block to Markdown.
export function sourceMarkdownBlocks(markdown: string) {
  const blocks = parseMarkdownIntoBlocks(markdown);
  if (
    !markdown.includes("\r\n") ||
    !CODE_FENCE.test(markdown) ||
    blocks.join("") !== markdown.replaceAll("\r\n", "\n")
  ) {
    return blocks;
  }
  const endings = markdown.match(/\r?\n/g)!;
  let line = 0;
  return blocks.map((block) => {
    const restored = block.replaceAll("\n", () => endings[line++]);
    return CODE_FENCE.test(block) ? restored : block;
  });
}

export const MERMAID_STREAMDOWN_PROPS = {
  parseMarkdownIntoBlocksFn: sourceMarkdownBlocks,
  components: { pre: MermaidPre },
  controls: { mermaid: MERMAID_INLINE_CONTROLS },
  icons: PREVIEW_STREAMDOWN_ICONS,
};

/** Standalone/editor views keep their own scrolling and full-height geometry. */
export function mermaidPreviewStreamdownProps(source: string) {
  // The synthetic fence adds a newline. Give the diagram and its actions the exact editor body.
  function MermaidViewPre(props: ComponentProps<"pre">) {
    return <MermaidPre {...props} source={source} />;
  }
  return {
    components: { pre: MermaidViewPre },
    controls: { mermaid: MERMAID_NO_FULLSCREEN },
    icons: PREVIEW_STREAMDOWN_ICONS,
  };
}

function LazyMermaidError(props: MermaidErrorComponentProps) {
  return (
    <Suspense fallback={null}>
      <MermaidError {...props} />
    </Suspense>
  );
}

export function mermaidOptionsForTheme(mode: ResolvedThemeMode): MermaidOptions {
  // The renderer resolves the current palette only when Streamdown has a diagram.
  return {
    config: { themeVariables: { darkMode: mode === "dark" } },
    errorComponent: LazyMermaidError,
  };
}

export const mermaidPlugin: DiagramPlugin = {
  name: "mermaid",
  type: "diagram",
  language: "mermaid",
  getMermaid(initial = {}) {
    let options = initial;
    return {
      initialize(config) {
        options = { ...options, ...config };
      },
      async render(id, source) {
        const { triuneMermaid } = await import("./mermaidTheme");
        return triuneMermaid.getMermaid(options).render(id, source);
      },
    };
  },
};
