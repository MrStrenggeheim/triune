// Modified for Triune.
import { useScopedConversationId } from "./conversationScope";
import { QuoteDestinationMenu } from "./QuoteDestinationMenu";
import { registerTranscriptSelection } from "./NativeTranscriptSelection";
import { useNativeAvailable, useNativeSuspension } from "@/lib/nativeWorkspace";
import type { QuoteSource } from "@/lib/contextReferences";
import type { ReplyQuoteAnchor } from "@/lib/replyDraft";
import { useCallback, useContext, useEffect, useLayoutEffect, useRef, useState } from "react";
import { ContextReferenceNavigationContext } from "@/lib/contextReferenceNavigation";
import { CornerUpLeftIcon, MessagesSquareIcon } from "lucide-react";
import { selectionMenuGap, TextSelectionMenu, type TextSelectionAction } from "./TextSelectionMenu";

// The menu lives in a portal. Only move the button inside the selected transcript.
function useSelectionClearance(
  containerRef: React.RefObject<HTMLElement | null>,
  menu: HTMLElement | null,
) {
  useLayoutEffect(() => {
    const pane = containerRef.current?.querySelector<HTMLElement>(".chat-scroll-fade");
    if (!pane || !menu) return;
    // Measure the picker outside its opening scale animation.
    const surface = menu.closest("[data-radix-popper-content-wrapper]") ?? menu;
    const position = () => {
      const button = pane.querySelector<HTMLElement>("[data-jump-to-latest]");
      if (!button) {
        menu.style.removeProperty("--selection-max-height");
        return;
      }
      // Always compare with the resting position, including after a resize.
      button.style.bottom = "";
      const rest = button.getBoundingClientRect();
      const bounds = pane.getBoundingClientRect();
      const room = bounds.height - rest.height;
      // On very short panes the arrow can sit flush at the top. Keep the menu ring clear.
      const limit = `calc(${room}px - ${selectionMenuGap} - 1px)`;
      if (menu.style.getPropertyValue("--selection-max-height") !== limit)
        menu.style.setProperty("--selection-max-height", limit);
      const popup = surface.getBoundingClientRect();
      if (
        popup.left < rest.right &&
        popup.right > rest.left &&
        popup.top < rest.bottom &&
        popup.bottom > rest.top
      ) {
        button.style.bottom = `min(${room}px, ${bounds.bottom - popup.top}px + ${selectionMenuGap})`;
      }
    };
    const resize = new ResizeObserver(position);
    resize.observe(surface);
    resize.observe(pane);
    // The button may first appear when scrolling with text already selected.
    const changes = new MutationObserver(position);
    changes.observe(pane, { childList: true });
    changes.observe(surface, { attributeFilter: ["style"] });
    position();
    return () => {
      resize.disconnect();
      changes.disconnect();
      pane.querySelector<HTMLElement>("[data-jump-to-latest]")?.style.removeProperty("bottom");
    };
  }, [containerRef, menu]);
}

export function SelectionPopup({
  containerRef,
  onReply,
  onAskInSideChat,
}: {
  containerRef: React.RefObject<HTMLElement | null>;
  onReply: (text: string, anchor?: ReplyQuoteAnchor) => void;
  // Compatibility for views without durable subchat navigation.
  onAskInSideChat?: (text: string) => void;
}) {
  const sourceId = useScopedConversationId();
  const navigation = useContext(ContextReferenceNavigationContext);
  const sourceRef = useRef<QuoteSource | null>(null);
  const replyAnchor = useRef<ReplyQuoteAnchor | undefined>(undefined);
  const [destinationSource, setDestinationSource] = useState<
    (QuoteSource & { x: number; y: number; intent: "pick" | "subchat" | "nativeSubchat" }) | null
  >(null);
  const [popupPos, setPopupPos] = useState<{ x: number; y: number } | null>(null);
  const selectedTextRef = useRef<string>("");
  const [menu, setMenu] = useState<HTMLDivElement | null>(null);
  useSelectionClearance(containerRef, menu);
  const nativeAvailable = useNativeAvailable();
  useNativeSuspension(nativeAvailable && destinationSource?.intent === "pick");
  useLayoutEffect(() => {
    const pane = containerRef.current;
    if (!nativeAvailable || !pane || !sourceId || destinationSource || popupPos) return;
    const open = (intent: "nativeSubchat" | "pick") => (source: QuoteSource) => {
      const bounds = pane.getBoundingClientRect();
      setDestinationSource({ ...source, x: bounds.left, y: bounds.bottom, intent });
    };
    return registerTranscriptSelection(pane, {
      conversationId: sourceId,
      reply: onReply,
      ask: navigation?.createSubchat
        ? open("nativeSubchat")
        : onAskInSideChat && ((source) => onAskInSideChat(source.text)),
      sendTo: navigation ? open("pick") : undefined,
    });
  }, [
    containerRef,
    nativeAvailable,
    sourceId,
    popupPos,
    destinationSource,
    navigation,
    onReply,
    onAskInSideChat,
  ]);

  const updatePopup = useCallback(() => {
    if (document.activeElement?.closest("[data-text-selection-menu]")) return;
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed || sel.rangeCount === 0) {
      setPopupPos(null);
      selectedTextRef.current = "";
      return;
    }

    const text = sel.toString().trim();
    if (!text) {
      setPopupPos(null);
      selectedTextRef.current = "";
      return;
    }

    // Scope to the conversation container — ignore selections in the composer.
    const container = containerRef.current;
    if (!container) {
      setPopupPos(null);
      selectedTextRef.current = "";
      return;
    }
    const range = sel.getRangeAt(0);
    if (!container.contains(range.startContainer) || !container.contains(range.endContainer)) {
      setPopupPos(null);
      selectedTextRef.current = "";
      return;
    }

    const rect = range.getClientRects()[0] ?? range.getBoundingClientRect();
    // Anchor beside the first selected line, including multi-line selections.
    setPopupPos({
      x: rect.left,
      y: rect.top - 6,
    });
    selectedTextRef.current = text;
    const start =
      range.startContainer instanceof Element
        ? range.startContainer
        : range.startContainer.parentElement;
    const end =
      range.endContainer instanceof Element ? range.endContainer : range.endContainer.parentElement;
    const boundary = end?.closest<HTMLElement>("[data-message-id]")?.dataset.messageId;
    const first = start?.closest<HTMLElement>("[data-message-id]")?.dataset.messageId;
    // Assistant rows can contain several stored text items. Keep only a single exact selection.
    const section = start?.closest<HTMLElement>("[data-search-item-id]");
    const itemId = section?.dataset.searchItemId;
    replyAnchor.current =
      sourceId && itemId && section === end?.closest("[data-search-item-id]")
        ? { conversationId: sourceId, itemId }
        : undefined;
    const messageIds = Array.from(container.querySelectorAll<HTMLElement>("[data-message-id]"))
      .filter((node) => range.intersectsNode(node))
      .map((node) => node.dataset.messageId!);
    sourceRef.current =
      sourceId && boundary && first
        ? {
            conversationId: sourceId,
            boundaryId: boundary,
            messageIds: [...new Set(messageIds)],
            text,
          }
        : null;
  }, [containerRef, sourceId]);

  useEffect(() => {
    document.addEventListener("mouseup", updatePopup);
    document.addEventListener("selectionchange", updatePopup);
    return () => {
      document.removeEventListener("mouseup", updatePopup);
      document.removeEventListener("selectionchange", updatePopup);
    };
  }, [updatePopup]);

  const chatSurface =
    (destinationSource || popupPos) && window.matchMedia?.("(pointer: coarse)").matches
      ? (containerRef.current?.closest<HTMLElement>("[data-chat-surface], .side-chat-backdrop") ??
        undefined)
      : undefined;
  if (destinationSource)
    return (
      <QuoteDestinationMenu
        source={destinationSource}
        x={destinationSource.x}
        y={destinationSource.y}
        intent={destinationSource.intent}
        chatSurface={chatSurface}
        onMenu={setMenu}
        onClose={() => {
          setMenu(null);
          setDestinationSource(null);
        }}
      />
    );
  if (!popupPos) return null;

  const close = () => {
    setPopupPos(null);
    selectedTextRef.current = "";
  };
  const select = (action: (text: string) => void) => () => {
    const text = selectedTextRef.current;
    if (text) action(text);
    window.getSelection()?.removeAllRanges();
  };
  const actions: TextSelectionAction[] = [
    {
      label: "Reply",
      icon: <CornerUpLeftIcon />,
      onSelect: select((text) =>
        replyAnchor.current ? onReply(text, replyAnchor.current) : onReply(text),
      ),
    },
  ];
  if (sourceRef.current && navigation?.createSubchat)
    actions.push({
      label: "Ask subchat…",
      icon: <MessagesSquareIcon />,
      onSelect: () => {
        if (sourceRef.current)
          setDestinationSource({ ...sourceRef.current, ...popupPos, intent: "subchat" });
      },
    });
  else if (onAskInSideChat)
    actions.push({
      label: "Ask subchat…",
      icon: <MessagesSquareIcon />,
      onSelect: select(onAskInSideChat),
    });
  if (sourceRef.current)
    actions.push({
      label: "Send to…",
      icon: <MessagesSquareIcon />,
      onSelect: () => {
        if (sourceRef.current)
          setDestinationSource({ ...sourceRef.current, ...popupPos, intent: "pick" });
      },
    });
  return (
    <TextSelectionMenu
      {...popupPos}
      chatSurface={chatSurface}
      onMenu={setMenu}
      actions={actions}
      onClose={close}
    />
  );
}
