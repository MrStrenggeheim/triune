// Modified for Triune.
import { useLayoutEffect, useRef, useState } from "react";
import { ChatPage } from "@/pages/ChatPage";
import { useNavigate } from "@/lib/routing";
import { useConversationRedirect } from "@/hooks/useConversationRedirect";
import { ConversationHydrationSkeleton } from "./ConversationHydrationSkeleton";
import { useConversationNavigation } from "./ConversationNavigation";
import { useConversationChatFocused, useConversationChatStore } from "./ScopedChatStore";
import { migrateConversationDraft } from "./conversationDraft";

function ScopedRedirect({ conversationId }: { conversationId: string }) {
  useConversationRedirect(conversationId);
  return null;
}

function RoutedConversationSurface(
  props: Pick<Parameters<typeof ChatPage>[0], "conversationId" | "visible">,
) {
  const navigate = useNavigate();
  return <ChatPage {...props} navigate={navigate} />;
}

/** Restore shared drafts before the existing full composer mounts. */
export function ScopedConversationSurface({
  conversationId,
  visible,
  preserveSeed = false,
}: {
  conversationId: string;
  visible: boolean;
  preserveSeed?: boolean;
}) {
  const store = useConversationChatStore();
  const loading = store((state) => state.loadingConversation);
  const hasRedirect = store((state) => state.redirectToConversationId !== null);
  const focused = useConversationChatFocused();
  const navigate = useConversationNavigation();
  const presented = useRef(false);
  const [prepared, setPrepared] = useState<string>();
  const shouldPrepare = (visible && !loading) || presented.current;
  useLayoutEffect(() => {
    if (!shouldPrepare) return;
    migrateConversationDraft(conversationId, preserveSeed);
    setPrepared(conversationId);
  }, [conversationId, preserveSeed, shouldPrepare]);
  const showContent = prepared === conversationId && (presented.current || (visible && !loading));
  useLayoutEffect(() => {
    if (showContent) presented.current = true;
  }, [showContent]);
  if (!showContent) return visible && loading ? <ConversationHydrationSkeleton /> : null;
  return (
    <>
      {visible && focused && hasRedirect && <ScopedRedirect conversationId={conversationId} />}
      {navigate ? (
        <ChatPage conversationId={conversationId} visible={visible} navigate={navigate} />
      ) : (
        <RoutedConversationSurface conversationId={conversationId} visible={visible} />
      )}
    </>
  );
}
