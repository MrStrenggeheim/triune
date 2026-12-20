// Modified for Triune.
import { useWrapPreference } from "@/hooks/useWrapPreference";
("use client");

import { Button } from "@/components/ui/button";
import { HeaderActionButton } from "@/components/HeaderActionButton";
import { ButtonGroup, ButtonGroupText } from "@/components/ui/button-group";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";
import { copyText } from "@/lib/clipboard";
import { getEmbedRoot } from "@/lib/host";
import { useResolvedThemeMode } from "@/components/theme/useResolvedThemeMode";
import { cn } from "@/lib/utils";
import type { UIMessage } from "ai";
import {
  CheckIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  CopyIcon,
  DownloadIcon,
  MaximizeIcon,
  WrapTextIcon,
  XIcon,
} from "lucide-react";
import type { ComponentProps, HTMLAttributes, ReactElement, ReactNode } from "react";
import {
  cloneElement,
  createContext,
  isValidElement,
  memo,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import {
  Streamdown,
  StreamdownContext,
  TableCopyDropdown,
  TableDownloadDropdown,
  type ControlsConfig,
  type StreamdownProps,
} from "streamdown";

import { MarkdownErrorBoundary } from "./MarkdownErrorBoundary";
import {
  isMermaidPre,
  LazyMermaidBlock,
  mermaidOptionsForTheme,
  MERMAID_INLINE_CONTROLS,
  PREVIEW_STREAMDOWN_ICONS,
  sourceMarkdownBlocks,
} from "./mermaidStreamdown";
import "./previewToolbar.css";

import {
  CHAT_LINK_SAFETY,
  FILE_LINK_STREAMDOWN_REHYPE_PLUGINS,
  GITHUB_ATTACHMENT_STREAMDOWN_REHYPE_PLUGINS,
  SECURE_STREAMDOWN_REHYPE_PLUGINS,
  STREAMDOWN_PLUGINS,
} from "./streamdown-security";

export type MessageProps = HTMLAttributes<HTMLDivElement> & {
  from: UIMessage["role"];
};

export const Message = ({ className, from, ...props }: MessageProps) => (
  <div
    className={cn(
      // min-w-0 lets this flex item shrink below its content's intrinsic width instead of widening the column.
      "group flex w-full min-w-0 max-w-[95%] flex-col gap-2",
      from === "user" ? "is-user ml-auto justify-end" : "is-assistant",
      className,
    )}
    {...props}
  />
);

export type MessageContentProps = HTMLAttributes<HTMLDivElement>;

export const MessageContent = ({ children, className, ...props }: MessageContentProps) => (
  <div
    data-slot="message-content"
    className={cn(
      // User and assistant prose share the settings-driven interface text
      // token, so their size and line-height stay in lockstep.
      "is-user:dark flex w-fit min-w-0 max-w-full flex-col gap-2 text-ui",
      "group-[.is-user]:ml-auto group-[.is-user]:overflow-hidden group-[.is-user]:rounded-xl group-[.is-user]:bg-accent group-[.is-user]:px-3 group-[.is-user]:py-2 group-[.is-user]:text-accent-foreground",
      // Tighter than the user bubble's gap-2 so muted single-line tool
      // ("See N steps") / reasoning rows don't look orphaned between prose.
      "group-[.is-assistant]:gap-1.5 group-[.is-assistant]:text-foreground",
      "group-[.is-assistant]:has-[[data-inline-preview]]:w-full",
      className,
    )}
    {...props}
  >
    {children}
  </div>
);

export type MessageActionsProps = ComponentProps<"div">;

export const MessageActions = ({ className, children, ...props }: MessageActionsProps) => (
  <div className={cn("flex items-center gap-3", className)} {...props}>
    {children}
  </div>
);

export type MessageActionProps = ComponentProps<typeof Button> & {
  tooltip?: string;
  label?: string;
};

export const MessageAction = ({
  tooltip,
  children,
  label,
  className,
  variant = "ghost",
  size = "icon-sm",
  ...props
}: MessageActionProps) => {
  const button = (
    <Button
      size={size}
      type="button"
      variant={variant}
      className={cn("text-muted-foreground hover:text-foreground", className)}
      {...props}
    >
      {children}
      <span className="sr-only">{label || tooltip}</span>
    </Button>
  );

  if (tooltip) {
    return (
      <TooltipProvider>
        <Tooltip>
          <TooltipTrigger asChild>{button}</TooltipTrigger>
          <TooltipContent>
            <p>{tooltip}</p>
          </TooltipContent>
        </Tooltip>
      </TooltipProvider>
    );
  }

  return button;
};

interface MessageBranchContextType {
  currentBranch: number;
  totalBranches: number;
  goToPrevious: () => void;
  goToNext: () => void;
  branches: ReactElement[];
  setBranches: (branches: ReactElement[]) => void;
}

const MessageBranchContext = createContext<MessageBranchContextType | null>(null);

const useMessageBranch = () => {
  const context = useContext(MessageBranchContext);

  if (!context) {
    throw new Error("MessageBranch components must be used within MessageBranch");
  }

  return context;
};

export type MessageBranchProps = HTMLAttributes<HTMLDivElement> & {
  defaultBranch?: number;
  onBranchChange?: (branchIndex: number) => void;
};

export const MessageBranch = ({
  defaultBranch = 0,
  onBranchChange,
  className,
  ...props
}: MessageBranchProps) => {
  const [currentBranch, setCurrentBranch] = useState(defaultBranch);
  const [branches, setBranches] = useState<ReactElement[]>([]);

  const handleBranchChange = useCallback(
    (newBranch: number) => {
      setCurrentBranch(newBranch);
      onBranchChange?.(newBranch);
    },
    [onBranchChange],
  );

  const goToPrevious = useCallback(() => {
    const newBranch = currentBranch > 0 ? currentBranch - 1 : branches.length - 1;
    handleBranchChange(newBranch);
  }, [currentBranch, branches.length, handleBranchChange]);

  const goToNext = useCallback(() => {
    const newBranch = currentBranch < branches.length - 1 ? currentBranch + 1 : 0;
    handleBranchChange(newBranch);
  }, [currentBranch, branches.length, handleBranchChange]);

  const contextValue = useMemo<MessageBranchContextType>(
    () => ({
      branches,
      currentBranch,
      goToNext,
      goToPrevious,
      setBranches,
      totalBranches: branches.length,
    }),
    [branches, currentBranch, goToNext, goToPrevious],
  );

  return (
    <MessageBranchContext.Provider value={contextValue}>
      <div className={cn("grid w-full gap-2 [&>div]:pb-0", className)} {...props} />
    </MessageBranchContext.Provider>
  );
};

export type MessageBranchContentProps = HTMLAttributes<HTMLDivElement>;

export const MessageBranchContent = ({ children, ...props }: MessageBranchContentProps) => {
  const { currentBranch, setBranches, branches } = useMessageBranch();
  const childrenArray = useMemo(
    () => (Array.isArray(children) ? children : [children]),
    [children],
  );

  // Use useEffect to update branches when they change
  useEffect(() => {
    if (branches.length !== childrenArray.length) {
      setBranches(childrenArray);
    }
  }, [childrenArray, branches, setBranches]);

  return childrenArray.map((branch, index) => (
    <div
      className={cn(
        "grid gap-2 overflow-hidden [&>div]:pb-0",
        index === currentBranch ? "block" : "hidden",
      )}
      key={branch.key}
      {...props}
    >
      {branch}
    </div>
  ));
};

export type MessageBranchSelectorProps = ComponentProps<typeof ButtonGroup>;

export const MessageBranchSelector = ({ className, ...props }: MessageBranchSelectorProps) => {
  const { totalBranches } = useMessageBranch();

  // Don't render if there's only one branch
  if (totalBranches <= 1) {
    return null;
  }

  return (
    <ButtonGroup
      className={cn(
        "[&>*:not(:first-child)]:rounded-l-md [&>*:not(:last-child)]:rounded-r-md",
        className,
      )}
      orientation="horizontal"
      {...props}
    />
  );
};

export type MessageBranchPreviousProps = ComponentProps<typeof Button>;

export const MessageBranchPrevious = ({ children, ...props }: MessageBranchPreviousProps) => {
  const { goToPrevious, totalBranches } = useMessageBranch();

  return (
    <Button
      aria-label="Previous branch"
      disabled={totalBranches <= 1}
      onClick={goToPrevious}
      size="icon-sm"
      type="button"
      variant="ghost"
      {...props}
    >
      {children ?? <ChevronLeftIcon size={14} />}
    </Button>
  );
};

export type MessageBranchNextProps = ComponentProps<typeof Button>;

export const MessageBranchNext = ({ children, ...props }: MessageBranchNextProps) => {
  const { goToNext, totalBranches } = useMessageBranch();

  return (
    <Button
      aria-label="Next branch"
      disabled={totalBranches <= 1}
      onClick={goToNext}
      size="icon-sm"
      type="button"
      variant="ghost"
      {...props}
    >
      {children ?? <ChevronRightIcon size={14} />}
    </Button>
  );
};

export type MessageBranchPageProps = HTMLAttributes<HTMLSpanElement>;

export const MessageBranchPage = ({ className, ...props }: MessageBranchPageProps) => {
  const { currentBranch, totalBranches } = useMessageBranch();

  return (
    <ButtonGroupText
      className={cn("border-none bg-transparent text-muted-foreground shadow-none", className)}
      {...props}
    >
      {currentBranch + 1} of {totalBranches}
    </ButtonGroupText>
  );
};

export type MessageResponseProps = Omit<StreamdownProps, "rehypePlugins" | "mermaid"> & {
  /**
   * Hand file-path links to the `a` component override instead of letting the
   * harden pass turn them into app-origin navigations or " [blocked]" text.
   * Opt-in: only callers that supply that override may set it.
   */
  markFileLinks?: boolean;
  /** Show images hosted as GitHub attachments, e.g. in a PR description; others stay blocked. */
  allowGitHubAttachmentImages?: boolean;
};

function getChatCodeControls(controls: StreamdownProps["controls"]): StreamdownProps["controls"] {
  if (typeof controls === "object" && controls !== null) {
    const codeControls = controls.code;
    const mermaidControls = controls.mermaid;
    return {
      ...controls,
      code: {
        ...(typeof codeControls === "object" && codeControls !== null ? codeControls : {}),
        copy: false,
        download: true,
      },
      mermaid: {
        ...(typeof mermaidControls === "object" && mermaidControls !== null ? mermaidControls : {}),
        ...MERMAID_INLINE_CONTROLS,
      },
    };
  }

  return { code: { copy: false, download: true }, mermaid: MERMAID_INLINE_CONTROLS };
}

function extractCodeText(children: ReactNode): string {
  if (typeof children === "string" || typeof children === "number") {
    return String(children);
  }

  if (Array.isArray(children)) {
    return children.map(extractCodeText).join("");
  }

  if (isValidElement(children)) {
    const props = children.props as { children?: ReactNode; code?: unknown };
    if (typeof props.code === "string") {
      return props.code;
    }
    return extractCodeText(props.children);
  }

  return "";
}

function tableControlEnabled(
  controls: ControlsConfig,
  control: "copy" | "download" | "fullscreen",
): boolean {
  if (typeof controls === "boolean") return controls;
  if (controls.table === false) return false;
  if (controls.table === true || controls.table === undefined) return true;
  return controls.table[control] !== false;
}

type ChatTableProps = ComponentProps<"table"> & { node?: unknown };

function ChatTable({ children, className, node: _node, ...props }: ChatTableProps) {
  const { controls, isAnimating } = useContext(StreamdownContext);
  const [fullscreen, setFullscreen] = useState(false);
  const [copied, setCopied] = useState(false);
  const resetCopyIcon = useRef<ReturnType<typeof setTimeout>>(undefined);
  const showCopied = () => {
    clearTimeout(resetCopyIcon.current);
    setCopied(true);
    resetCopyIcon.current = setTimeout(() => setCopied(false), 2000);
  };
  useEffect(() => () => clearTimeout(resetCopyIcon.current), []);
  const showCopy = tableControlEnabled(controls, "copy");
  const showDownload = tableControlEnabled(controls, "download");
  const showFullscreen = tableControlEnabled(controls, "fullscreen");
  const showControls = showCopy || showDownload || showFullscreen;
  const closeFullscreen = useCallback(() => setFullscreen(false), []);

  useEffect(() => {
    if (!fullscreen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") closeFullscreen();
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [closeFullscreen, fullscreen]);

  const fullscreenOverlay = fullscreen
    ? createPortal(
        <div
          aria-label="View fullscreen"
          aria-modal="true"
          className="fixed inset-0 z-50 flex flex-col bg-background"
          data-streamdown="table-fullscreen"
          onClick={closeFullscreen}
          role="dialog"
        >
          <div
            className="flex h-full flex-col"
            data-streamdown="table-wrapper"
            onClick={(event) => event.stopPropagation()}
            role="presentation"
          >
            <div className="flex items-center justify-end gap-1 p-4" data-preview-toolbar>
              {showCopy && <TableCopyDropdown className="chat-table-format-trigger" />}
              {showDownload && <TableDownloadDropdown className="chat-table-format-trigger" />}
              <HeaderActionButton aria-label="Exit fullscreen" onClick={closeFullscreen}>
                <XIcon />
              </HeaderActionButton>
            </div>
            <div className="flex-1 overflow-auto p-4 pt-0 [&_thead]:sticky [&_thead]:top-0 [&_thead]:z-10">
              <table
                className="w-full border-collapse border border-border"
                data-streamdown="table"
              >
                {children}
              </table>
            </div>
          </div>
        </div>,
        getEmbedRoot() ?? document.body,
      )
    : null;

  return (
    <div
      className="chat-table relative my-4 flex flex-col"
      data-streamdown="table-wrapper"
      data-chat-preview
    >
      {showControls && (
        <div
          className="chat-preview-actions"
          role="group"
          aria-label="Table actions"
          data-preview-toolbar
        >
          {showCopy && (
            <TableCopyDropdown className="chat-table-format-trigger" onCopy={showCopied}>
              {copied ? <CheckIcon aria-hidden="true" /> : <CopyIcon aria-hidden="true" />}
            </TableCopyDropdown>
          )}
          {showDownload && (
            <TableDownloadDropdown className="chat-table-format-trigger">
              <DownloadIcon aria-hidden="true" />
            </TableDownloadDropdown>
          )}
          {showFullscreen && (
            <HeaderActionButton
              aria-label="View fullscreen"
              disabled={isAnimating}
              onClick={() => setFullscreen(true)}
            >
              <MaximizeIcon />
            </HeaderActionButton>
          )}
        </div>
      )}
      <div className="border-collapse overflow-x-auto overflow-y-auto rounded-md border border-border bg-background">
        <table
          className={cn("w-full divide-y divide-border", className)}
          data-streamdown="table"
          {...props}
        >
          {children}
        </table>
      </div>
      {fullscreenOverlay}
    </div>
  );
}

function ChatCodeBlockCopyButton({ getCode }: { getCode: () => string }) {
  const [isCopied, setIsCopied] = useState(false);
  const timeoutRef = useRef<number>(0);

  const handleClick = useCallback(() => {
    if (isCopied) return;

    try {
      const copyResult = copyText(getCode());
      void copyResult.then(
        () => {
          setIsCopied(true);
          timeoutRef.current = window.setTimeout(() => setIsCopied(false), 2000);
        },
        (error) => {
          console.warn("Failed to copy code block", error);
        },
      );
    } catch (error) {
      console.warn("Failed to copy code block", error);
    }
  }, [getCode, isCopied]);

  useEffect(
    () => () => {
      window.clearTimeout(timeoutRef.current);
    },
    [],
  );

  const Icon = isCopied ? CheckIcon : CopyIcon;

  return (
    <HeaderActionButton aria-label="Copy Code" onClick={handleClick}>
      <Icon />
    </HeaderActionButton>
  );
}

function ChatCodeBlockWrapToggle({ wrap, onToggle }: { wrap: boolean; onToggle: () => void }) {
  return (
    <HeaderActionButton
      aria-label="Toggle word wrap"
      aria-pressed={wrap}
      onClick={onToggle}
      tooltip={wrap ? "Disable word wrap" : "Enable word wrap"}
    >
      <WrapTextIcon />
    </HeaderActionButton>
  );
}

function ChatCodeBlockPre({ children }: ComponentProps<"pre">) {
  const code = extractCodeText(children);
  const getCode = useCallback(() => code, [code]);
  // Soft-wrap long lines by default so users don't have to scroll horizontally
  // to read code blocks. The toggle restores Streamdown's native
  // horizontal-scroll view for when column alignment matters.
  const [wrap, setWrap] = useWrapPreference("chat");
  const toggleWrap = useCallback(() => setWrap((w) => !w), [setWrap]);
  const blockRef = useRef<HTMLDivElement>(null);
  const [actionHost, setActionHost] = useState<HTMLElement | null>(null);
  useLayoutEffect(() => {
    setActionHost(
      blockRef.current?.querySelector(
        ':scope > [data-streamdown="code-block"] [data-streamdown="code-block-actions"]',
      ) ?? null,
    );
  }, [children]);
  const block = isValidElement(children)
    ? cloneElement(children, { "data-block": "true" } as Record<string, unknown>)
    : children;

  // Mermaid renders its own toolbar (download/copy); we replace Streamdown's
  // broken fullscreen with our own button (portaled correctly), positioned as
  // the last item in that toolbar's row. Word-wrap/copy don't apply to a diagram.
  if (isMermaidPre(children)) {
    return <LazyMermaidBlock block={block} />;
  }

  const actions = (
    <div className="order-first flex items-center gap-[inherit]">
      <ChatCodeBlockWrapToggle onToggle={toggleWrap} wrap={wrap} />
      <ChatCodeBlockCopyButton getCode={getCode} />
    </div>
  );
  return (
    <div
      ref={blockRef}
      className={cn("chat-code-block relative", wrap && "chat-code-wrap")}
      data-chat-preview
      data-preview-toolbar
    >
      {block}
      {actionHost ? (
        createPortal(actions, actionHost)
      ) : (
        <div className="chat-preview-actions">{actions}</div>
      )}
    </div>
  );
}

export const MessageResponse = memo(
  ({
    className,
    components,
    controls,
    icons,
    markFileLinks = false,
    allowGitHubAttachmentImages = false,
    ...props
  }: MessageResponseProps) => {
    const themeMode = useResolvedThemeMode();
    const messageComponents = useMemo(
      () => ({ ...components, pre: ChatCodeBlockPre, table: ChatTable }),
      [components],
    );

    const messageControls = useMemo(() => getChatCodeControls(controls), [controls]);
    const messageIcons = useMemo(() => ({ ...PREVIEW_STREAMDOWN_ICONS, ...icons }), [icons]);
    const mermaidOptions = useMemo(() => mermaidOptionsForTheme(themeMode), [themeMode]);

    return (
      <MarkdownErrorBoundary source={props.children}>
        {/* Streamdown is memoized and its comparator ignores the mermaid prop,
            so remount on theme change to recolor already-rendered diagrams. */}
        <Streamdown
          key={themeMode}
          // wrap-anywhere is inherited, giving every prose descendant (including inline code) a break opportunity.
          className={cn(
            "message-markdown size-full wrap-anywhere [&>*:first-child]:mt-0 [&>*:last-child]:mb-0",
            className,
          )}
          plugins={STREAMDOWN_PLUGINS}
          parseMarkdownIntoBlocksFn={sourceMarkdownBlocks}
          // Let links open on a plain click (and cmd/ctrl-click in a new tab)
          // instead of Streamdown's default "Open external link?" modal.
          linkSafety={CHAT_LINK_SAFETY}
          {...props}
          components={messageComponents}
          controls={messageControls}
          icons={messageIcons}
          mermaid={mermaidOptions}
          // Block remote image fetches that can exfiltrate data through URLs.
          rehypePlugins={
            markFileLinks
              ? FILE_LINK_STREAMDOWN_REHYPE_PLUGINS
              : allowGitHubAttachmentImages
                ? GITHUB_ATTACHMENT_STREAMDOWN_REHYPE_PLUGINS
                : SECURE_STREAMDOWN_REHYPE_PLUGINS
          }
        />
      </MarkdownErrorBoundary>
    );
  },
);

MessageResponse.displayName = "MessageResponse";

export type MessageToolbarProps = ComponentProps<"div">;

export const MessageToolbar = ({ className, children, ...props }: MessageToolbarProps) => (
  <div className={cn("mt-4 flex w-full items-center justify-between gap-4", className)} {...props}>
    {children}
  </div>
);
