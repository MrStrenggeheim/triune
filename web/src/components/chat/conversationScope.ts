// Modified for Triune.
import { createContext, useContext } from "react";
import { useChatStore } from "@/store/chatStore";

/**
 * The conversation a bubble subtree belongs to. `null` (the default) means the
 * active/root conversation the root store projects — i.e. the main chat.
 *
 * A side-chat pane renders the SAME bubble components beside the main chat, but
 * those components reach back into the root store for interactive actions
 * (approve, retry, attachment URLs), which would target the main conversation.
 * `SideChatPane` overrides this with the child id so those actions target the
 * child instead.
 */
export const ConversationScopeContext = createContext<string | null>(null);

/** Embedding hosts can limit permissions; every established pane renders the same chat. */
export const EmbeddedChatContext = createContext<{
  subchat: boolean;
  readOnlyReason: string | null;
} | null>(null);

/**
 * The conversation id a bubble action should target: the scoped child when
 * inside a `ConversationScopeContext.Provider`, else the root store's active
 * conversation. Select the scoped id inside the subscription so switching
 * the main chat leaves mounted side-chat bubbles alone.
 */
export function useScopedConversationId(): string | null {
  const scoped = useContext(ConversationScopeContext);
  return useChatStore((s) => scoped ?? s.conversationId);
}
