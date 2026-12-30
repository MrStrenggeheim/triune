// Modified for Triune.
"use client";

import { Button } from "@/components/ui/button";
import { observeChatScroll, useChatScrollPreference } from "@/lib/chatScrollPreference";
import { TOUCH_SLOP } from "@/lib/touchContextGesture";
import { cn } from "@/lib/utils";
import type { UIMessage } from "ai";
import { ArrowDownIcon, DownloadIcon } from "lucide-react";
import type { ComponentProps, MouseEvent, ReactNode } from "react";
import { createContext, useCallback, useLayoutEffect, useMemo, useRef, useState } from "react";
import { StickToBottom, useStickToBottom, useStickToBottomContext } from "use-stick-to-bottom";

export type ConversationProps = ComponentProps<typeof StickToBottom>;

/** StickToBottom's bottom-lock controls, for descendants that reposition the scroll. */
export interface ConversationScrollLock {
  stopScroll: () => void;
  state: { isAtBottom: boolean; escapedFromLock: boolean };
}

export const ConversationScrollLockContext = createContext<ConversationScrollLock | null>(null);

// Module handle so non-React scroll helpers (deep links, activity rail,
// Cmd+Alt nav) can release the bottom-lock without Conversation context.
let activeScrollLock: ConversationScrollLock | null = null;
const scrollLocks = new Map<Element, ConversationScrollLock>();

/**
 * Release StickToBottom's bottom-lock so a programmatic scroll is not
 * overridden by the next content-resize ``scrollToBottom``. Same recipe as
 * JumpToTopButton / the "Worked for" fold snap. No-op outside a conversation.
 */
export function releaseConversationScrollLock(root?: ParentNode | null): void {
  const lock =
    root instanceof Node
      ? [...scrollLocks].find(([element]) => root === element || root.contains(element))?.[1]
      : activeScrollLock;
  if (!lock) return;
  lock.stopScroll();
  lock.state.isAtBottom = false;
  lock.state.escapedFromLock = true;
}

/**
 * Exposes the bottom-lock controls to deep descendants without the
 * library's throwing hook: a component that repositions the scroll (the
 * "Worked for" fold's snap-to-top) must release the lock first or the
 * resize-driven scrollToBottom yanks its scroll back to the bottom, and
 * it must no-op when rendered outside a conversation (tests, previews).
 * `stopScroll`/`state` exist at runtime but not in the library's public
 * types — same cast as ChatPage's ConversationScrollRefBridge.
 */
const ScrollLockBridge = ({ children }: { children: ReactNode }) => {
  const ctx = useStickToBottomContext() as ReturnType<typeof useStickToBottomContext> &
    ConversationScrollLock & { scrollRef: { current: HTMLElement | null } };
  const value = useMemo(
    () => ({ stopScroll: ctx.stopScroll, state: ctx.state }),
    [ctx.stopScroll, ctx.state],
  );
  // Layout so the module handle is live before sibling/parent useEffects
  // (message deep links) try to scroll away from the bottom.
  useLayoutEffect(() => {
    activeScrollLock = value;
    const element = ctx.scrollRef?.current;
    if (element) scrollLocks.set(element, value);
    return () => {
      if (activeScrollLock === value) activeScrollLock = null;
      if (element && scrollLocks.get(element) === value) scrollLocks.delete(element);
    };
  }, [value, ctx.scrollRef]);
  return (
    <ConversationScrollLockContext.Provider value={value}>
      {children}
    </ConversationScrollLockContext.Provider>
  );
};

export const Conversation = ({ className, children, ...props }: ConversationProps) => (
  <StickToBottom
    className={cn("relative flex-1 overflow-y-hidden", className)}
    initial="instant"
    resize="instant"
    role="log"
    {...props}
  >
    {typeof children === "function" ? children : <ScrollLockBridge>{children}</ScrollLockBridge>}
  </StickToBottom>
);

// StickToBottom supplies the existing context and state accessors. Attach only
// its element storage so the transcript controller owns input and bottom writes.
function useTranscriptElementRef(ref: { current: HTMLElement | null }) {
  return useMemo(() => {
    const attach: ((element: HTMLElement | null) => void) & {
      current: HTMLElement | null;
    } = Object.assign(
      (element: HTMLElement | null) => {
        ref.current = element;
        attach.current = element;
      },
      { current: null },
    );
    return attach;
  }, [ref]);
}

export function TranscriptConversation({
  active = true,
  viewKey,
  ...props
}: ConversationProps & { active?: boolean; viewKey?: string }) {
  const preference = useChatScrollPreference();
  const base = useStickToBottom({ initial: false });
  const { contentRef, scrollRef, state } = base;
  const transcriptContentRef = useTranscriptElementRef(contentRef);
  const transcriptScrollRef = useTranscriptElementRef(scrollRef);
  const controller = useRef<ReturnType<typeof observeChatScroll> | null>(null);
  const [atBottom, setAtBottom] = useState(true);
  useLayoutEffect(() => {
    if (!active || !scrollRef.current || !contentRef.current) return;
    const scrollController = observeChatScroll(
      scrollRef.current,
      contentRef.current,
      preference === "follow",
      (atEdge, following) => {
        state.isAtBottom = atEdge && following;
        state.escapedFromLock = !following;
        setAtBottom(atEdge);
      },
    );
    controller.current = scrollController;
    return () => {
      scrollController.dispose();
      controller.current = null;
    };
  }, [active, viewKey, scrollRef, contentRef, state, preference]);
  const stopScroll = useCallback(() => controller.current?.stop(), []);
  const scrollToBottom = useCallback(() => controller.current?.scrollToBottom() ?? false, []);
  return (
    <Conversation
      {...props}
      instance={{
        ...base,
        contentRef: transcriptContentRef,
        scrollRef: transcriptScrollRef,
        stopScroll,
        scrollToBottom,
        isAtBottom: atBottom,
      }}
    />
  );
}

export type ConversationContentProps = ComponentProps<typeof StickToBottom.Content>;

export const ConversationContent = ({ className, ...props }: ConversationContentProps) => (
  <StickToBottom.Content className={cn("flex flex-col gap-8 px-6 py-4", className)} {...props} />
);

export type ConversationEmptyStateProps = ComponentProps<"div"> & {
  title?: string;
  description?: string;
  icon?: React.ReactNode;
};

export const ConversationEmptyState = ({
  className,
  title = "No messages yet",
  description = "Start a conversation to see messages here",
  icon,
  children,
  ...props
}: ConversationEmptyStateProps) => (
  <div
    className={cn(
      "flex size-full flex-col items-center justify-center gap-3 p-8 text-center",
      className,
    )}
    {...props}
  >
    {children ?? (
      <>
        {icon && <div className="text-muted-foreground">{icon}</div>}
        <div className="space-y-1.5">
          <h3 className="text-2xl font-medium tracking-[-0.02em]">{title}</h3>
          {description && <p className="text-muted-foreground text-ui">{description}</p>}
        </div>
      </>
    )}
  </div>
);

export type ConversationScrollButtonProps = Omit<ComponentProps<typeof Button>, "onClick"> & {
  hasNewer?: boolean;
  /** A touch release can activate the button without a compatibility click. */
  onClick?: (event?: MouseEvent<HTMLButtonElement>) => void;
};

export const ConversationScrollButton = ({
  className,
  hasNewer = false,
  onClick,
  onPointerDown,
  onTouchStart,
  onTouchEnd,
  ...props
}: ConversationScrollButtonProps) => {
  const { isAtBottom, scrollToBottom } = useStickToBottomContext();
  const tap = useRef<{ clientX: number; clientY: number } | undefined>(undefined);

  const handleScrollToBottom = useCallback(() => {
    scrollToBottom("instant");
  }, [scrollToBottom]);
  const activate = onClick ?? handleScrollToBottom;

  return (
    (hasNewer || !isAtBottom) && (
      <Button
        className={cn(
          "absolute bottom-4 left-[50%] z-40 translate-x-[-50%] rounded-full transition",
          // Keep the fill OPAQUE on hover. The outline variant's hover (bg-muted)
          // is a translucent black wash (--muted is #0000000f), so over the chat
          // content behind it the button reads as transparent on hover. Hover
          // feedback comes from a brightness filter instead, which stays opaque.
          "bg-background hover:bg-background hover:brightness-95",
          "dark:bg-background dark:hover:bg-background dark:hover:brightness-125",
          className,
        )}
        aria-label="Jump to latest"
        data-jump-to-latest
        onClick={activate}
        onPointerDown={(event) => {
          onPointerDown?.(event);
          // Dismissing a selection on press can move the button before release.
          if (event.currentTarget.style.bottom && event.pointerType === "mouse")
            event.currentTarget.setPointerCapture(event.pointerId);
        }}
        onTouchStart={(event) => {
          onTouchStart?.(event);
          tap.current = event.touches.length === 1 ? event.touches[0] : undefined;
        }}
        onTouchEnd={(event) => {
          onTouchEnd?.(event);
          // Chromium consumes the click when a tap stops a native fling.
          // Activate the same button once on release, excluding drags.
          const start = tap.current;
          tap.current = undefined;
          const end = event.changedTouches[0];
          if (
            !start ||
            !end ||
            event.touches.length ||
            event.defaultPrevented ||
            !event.cancelable ||
            Math.hypot(end.clientX - start.clientX, end.clientY - start.clientY) >= TOUCH_SLOP
          )
            return;
          event.preventDefault();
          activate();
        }}
        size="icon-sm"
        type="button"
        variant="outline"
        {...props}
      >
        <ArrowDownIcon className="size-4" />
      </Button>
    )
  );
};

const getMessageText = (message: UIMessage): string =>
  message.parts
    .filter((part) => part.type === "text")
    .map((part) => part.text)
    .join("");

export type ConversationDownloadProps = Omit<ComponentProps<typeof Button>, "onClick"> & {
  messages: UIMessage[];
  filename?: string;
  formatMessage?: (message: UIMessage, index: number) => string;
};

const defaultFormatMessage = (message: UIMessage): string => {
  const roleLabel = message.role.charAt(0).toUpperCase() + message.role.slice(1);
  return `**${roleLabel}:** ${getMessageText(message)}`;
};

export const messagesToMarkdown = (
  messages: UIMessage[],
  formatMessage: (message: UIMessage, index: number) => string = defaultFormatMessage,
): string => messages.map((msg, i) => formatMessage(msg, i)).join("\n\n");

export const ConversationDownload = ({
  messages,
  filename = "conversation.md",
  formatMessage = defaultFormatMessage,
  className,
  children,
  ...props
}: ConversationDownloadProps) => {
  const handleDownload = useCallback(() => {
    const markdown = messagesToMarkdown(messages, formatMessage);
    const blob = new Blob([markdown], { type: "text/markdown" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = filename;
    document.body.append(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(url);
  }, [messages, filename, formatMessage]);

  return (
    <Button
      className={cn(
        "absolute top-4 right-4 rounded-full dark:bg-background dark:hover:bg-muted",
        className,
      )}
      onClick={handleDownload}
      size="icon"
      type="button"
      variant="outline"
      {...props}
    >
      {children ?? <DownloadIcon className="size-4" />}
    </Button>
  );
};
