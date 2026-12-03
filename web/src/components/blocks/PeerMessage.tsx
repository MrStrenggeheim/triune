// Modified for Triune.
import { useAgentPresentation } from "@/hooks/useAgentPresentation";
import { useContext, useMemo, useState } from "react";
import { MessageCircleIcon, RotateCcwIcon, SendIcon } from "lucide-react";
import { QueryClientContext, useQuery } from "@tanstack/react-query";
import { ActivityRow } from "@/components/ActivityRow";
import { ActivityNavigation } from "@/components/ActivityNavigation";
import { Button } from "@/components/ui/button";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuTrigger,
} from "@/components/ui/context-menu";
import { FilePathAwareMessageResponse } from "@/components/blocks/ChatMarkdown";
import { ConversationScopeContext } from "@/components/chat/conversationScope";
import { useConversationChatStore, useConversationChatVisible } from "@/workbench/ScopedChatStore";
import type { MessageCommunication } from "@/lib/messageCommunication";
import type { AnyBlock, MessageContentBlock } from "@/lib/blocks";
import type { Session } from "@/lib/types";
import { Link } from "@/lib/routing";
import { cn } from "@/lib/utils";
import { useWorkbenchActions } from "@/workbench/WorkbenchContext";
import { getSessionSlim, postEvent } from "@/lib/sessionsApi";
import { toast } from "@/lib/notifications";
import { getOmnigentServerIdentity } from "@/lib/host";
import { useViewerId } from "@/hooks/useViewerId";

interface PeerMessageProps {
  communication: MessageCommunication;
  content: MessageContentBlock[];
  itemId: string;
  /** Conversation-local aliases verified by the receipt projection. */
  aliases?: readonly string[];
  /** Exact item in the linked conversation, provided by authorized server records. */
  relatedItemId?: string;
  createdAtS?: number;
  pending?: boolean;
}

type PeerSource = Pick<
  Session,
  "title" | "subAgentName" | "agentName" | "labels" | "parentSessionId"
>;
const selectPeerSource = ({
  title,
  subAgentName,
  agentName,
  labels,
  parentSessionId,
}: Session): PeerSource => ({
  title,
  subAgentName,
  agentName,
  labels,
  parentSessionId,
});

function messageText(content: MessageContentBlock[]): string {
  return content
    .map((block) => ("text" in block && typeof block.text === "string" ? block.text : ""))
    .filter(Boolean)
    .join("\n");
}

// Each mounted receipt shares the index for this loaded transcript snapshot.
const replyIndexes = new WeakMap<readonly AnyBlock[], Map<string, MessageContentBlock[]>>();
function linkedReply(blocks: readonly AnyBlock[], send: MessageCommunication) {
  let replies = replyIndexes.get(blocks);
  if (!replies) {
    replies = new Map();
    for (const block of blocks) {
      if (block.type !== "user_message" || block.isMeta) continue;
      const reply = block.communication;
      if (
        reply?.kind !== "peer" ||
        !reply.reply_to_message_id ||
        !reply.source_conversation_id ||
        reply.delivery_state === "failed" ||
        block.ctx.itemId !== reply.message_id
      )
        continue;
      replies.set(
        JSON.stringify([
          reply.destination_conversation_id,
          reply.source_conversation_id,
          reply.reply_to_message_id,
        ]),
        block.content,
      );
    }
    replyIndexes.set(blocks, replies);
  }
  return replies.get(
    JSON.stringify([
      send.source_conversation_id,
      send.destination_conversation_id,
      send.message_id,
    ]),
  );
}

function AuthorizedPeerMessage(props: PeerMessageProps) {
  const viewer = useViewerId();
  const visible = useConversationChatVisible();
  const id = props.communication.source_conversation_id;
  const useChatStore = useConversationChatStore();
  const scoped = useContext(ConversationScopeContext);
  const viewing = useChatStore((state) => scoped ?? state.conversationId);
  const outgoing = !!id && viewing === id;
  const query = useQuery({
    queryKey: ["peer-source-label", getOmnigentServerIdentity(), viewer, id],
    queryFn: () => getSessionSlim(id!, { refreshState: false }),
    enabled: visible && !!id,
    staleTime: 30_000,
    refetchInterval: false,
    retry: false,
    throwOnError: false,
    select: selectPeerSource,
  });
  const destination = useQuery({
    queryKey: [
      "peer-source-label",
      getOmnigentServerIdentity(),
      viewer,
      props.communication.destination_conversation_id,
    ],
    queryFn: () =>
      getSessionSlim(props.communication.destination_conversation_id, { refreshState: false }),
    enabled: visible && outgoing,
    staleTime: 30_000,
    refetchInterval: false,
    retry: false,
    throwOnError: false,
    select: selectPeerSource,
  });
  return (
    <PeerMessageContent
      {...props}
      source={!query.isError ? query.data : undefined}
      destination={!destination.isError ? destination.data : undefined}
      sourceAgentName={!query.isError ? props.communication.source_agent_name : undefined}
      sourceDenied={query.isError}
      destinationDenied={destination.isError}
    />
  );
}

export function PeerMessage(props: PeerMessageProps) {
  const queryClient = useContext(QueryClientContext);
  return queryClient && props.communication.source_conversation_id ? (
    <AuthorizedPeerMessage {...props} />
  ) : (
    <PeerMessageContent
      {...props}
      sourceTitle={props.communication.source_title}
      sourceAgentName={props.communication.source_agent_name}
    />
  );
}

function PeerMessageContent({
  communication,
  content,
  itemId,
  aliases,
  relatedItemId,
  source,
  destination,
  sourceTitle,
  sourceAgentName,
  sourceDenied,
  destinationDenied,
}: PeerMessageProps & {
  source?: PeerSource;
  destination?: PeerSource;
  sourceTitle?: string | null;
  sourceAgentName?: string | null;
  sourceDenied?: boolean;
  destinationDenied?: boolean;
}) {
  const workbench = useWorkbenchActions();
  const useChatStore = useConversationChatStore();
  const scopedConversationId = useContext(ConversationScopeContext);
  const conversationId = useChatStore((state) => scopedConversationId ?? state.conversationId);
  const flashing = useChatStore((state) => state.flashItemId === itemId);
  const text = useMemo(() => messageText(content), [content]);
  const sourceId = communication.source_conversation_id;
  const outgoing = !!sourceId && conversationId === sourceId;
  const reply = useChatStore((state) =>
    outgoing &&
    state.conversationId === sourceId &&
    communication.kind === "peer" &&
    communication.delivery_state !== "failed" &&
    !destinationDenied &&
    !sourceDenied
      ? linkedReply(state.blocks, communication)
      : undefined,
  );
  // Parse only a bounded excerpt while collapsed.
  const preview = useMemo(() => {
    const replyText = reply && messageText(reply);
    return (replyText ? `Reply: ${replyText}` : text || "No message text")
      .slice(0, 768)
      .replace(/[\uD800-\uDBFF]$/u, "")
      .split("\n", 4)
      .slice(0, 3)
      .join("\n");
  }, [text, reply]);
  const relatedId = outgoing ? communication.destination_conversation_id : sourceId;
  const [retrying, setRetrying] = useState(false);
  const isDestinationReceipt =
    conversationId === communication.destination_conversation_id &&
    itemId === communication.message_id;
  const destinationReceiptId = outgoing ? relatedItemId : isDestinationReceipt ? itemId : undefined;
  const retryItemId =
    communication.kind === "peer" &&
    communication.delivery_state === "failed" &&
    sourceId &&
    !sourceDenied &&
    !destinationDenied
      ? destinationReceiptId
      : undefined;

  async function retryDelivery() {
    if (!retryItemId || retrying) return;
    setRetrying(true);
    try {
      const { queued } = await postEvent(communication.destination_conversation_id, {
        type: "retry_peer_receipt",
        data: { item_id: retryItemId },
      });
      if (!queued) throw new Error("Could not retry delivery");
      toast.success("Peer message queued");
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Could not retry delivery");
    } finally {
      setRetrying(false);
    }
  }
  const sender = useAgentPresentation(sourceId ?? "", conversationId, {
    session: source,
    recordedName: sourceAgentName,
    recordedTitle: sourceTitle,
    denied: sourceDenied,
  });
  const recipient = useAgentPresentation(
    communication.destination_conversation_id,
    conversationId,
    { session: destination, denied: destinationDenied },
  );
  const name = sender.name;
  const relatedDisplay = outgoing ? recipient : sender;
  const relatedTitle = relatedDisplay.name;
  const messageConversationId =
    conversationId === sourceId ? sourceId : communication.destination_conversation_id;
  const relatedHref = relatedId
    ? `/c/${encodeURIComponent(relatedId)}${relatedItemId ? `?message=${encodeURIComponent(relatedItemId)}` : ""}`
    : undefined;
  const menuConversationId =
    conversationId === sourceId
      ? communication.destination_conversation_id
      : sourceId || communication.destination_conversation_id;

  return (
    <article
      className={cn("group min-w-0 text-sm", flashing && "animate-message-highlight")}
      data-testid="peer-message"
      data-direction={outgoing ? "sent" : "received"}
      data-message-id={itemId}
      data-message-aliases={aliases ? JSON.stringify(aliases) : undefined}
      data-delivery-state={communication.delivery_state}
    >
      <ContextMenu>
        <ContextMenuTrigger asChild>
          <div>
            <ActivityRow
              entry
              entryLabel={`${relatedTitle} ${outgoing ? "sent" : "received"}`}
              presentation="message"
              searchItemIds={[itemId, ...(aliases ?? [])]}
              status={
                communication.delivery_state === "failed" ? (
                  <span role="alert" className="text-destructive">
                    Delivery failed
                  </span>
                ) : undefined
              }
              icon={
                outgoing ? (
                  <SendIcon aria-hidden="true" />
                ) : (
                  <MessageCircleIcon aria-hidden="true" />
                )
              }
              title={
                <>
                  <strong className="max-w-[40%] truncate font-semibold">{name}</strong>{" "}
                  {relatedId && (
                    <>
                      <span className="shrink-0 text-muted-foreground">
                        {outgoing ? "sent to" : "from"}
                      </span>{" "}
                      <Link
                        to={relatedHref!}
                        className="min-w-0 truncate rounded-sm text-primary hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                        onClick={(event) => {
                          if (
                            event.button === 0 &&
                            workbench &&
                            !event.metaKey &&
                            !event.ctrlKey &&
                            !event.shiftKey &&
                            !event.altKey
                          ) {
                            event.preventDefault();
                            workbench.openConversation(relatedId, {
                              beside: true,
                              messageId: relatedItemId,
                            });
                          }
                        }}
                      >
                        {relatedTitle}
                      </Link>
                    </>
                  )}
                  {relatedDisplay.task && (
                    <span className="min-w-0 truncate">· {relatedDisplay.task}</span>
                  )}
                </>
              }
              actions={
                <>
                  {retryItemId && (
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-xs"
                      aria-label="Retry delivery"
                      title="Retry delivery"
                      disabled={retrying}
                      onClick={() => void retryDelivery()}
                    >
                      <RotateCcwIcon aria-hidden="true" className="size-4" />
                    </Button>
                  )}
                  <ActivityNavigation
                    name={relatedTitle}
                    openHref={relatedHref}
                    onOpen={
                      relatedId && workbench
                        ? () =>
                            workbench.openConversation(relatedId, {
                              beside: true,
                              messageId: relatedItemId,
                            })
                        : undefined
                    }
                    orchestrationHref={
                      relatedId ? `/c/${encodeURIComponent(relatedId)}?panel=activity` : undefined
                    }
                    onOrchestration={
                      relatedId && workbench
                        ? () =>
                            workbench.openView({
                              kind: "activity",
                              source: { kind: "chat", conversationId: relatedId },
                              title: "Orchestration",
                            })
                        : undefined
                    }
                  />
                </>
              }
              summary={preview}
            >
              <ConversationScopeContext.Provider value={messageConversationId ?? null}>
                <FilePathAwareMessageResponse
                  sourceItemId={itemId}
                  breaks
                  mode="static"
                  className="text-sm leading-5 [&>*]:my-0 [&_p]:my-0 [&_p]:leading-5"
                >
                  {text}
                </FilePathAwareMessageResponse>
              </ConversationScopeContext.Provider>
            </ActivityRow>
          </div>
        </ContextMenuTrigger>
        <ContextMenuContent alignOffset={0}>
          <ContextMenuItem asChild>
            <Link
              to={`/c/${encodeURIComponent(menuConversationId)}`}
              target="_blank"
              rel="noopener noreferrer"
            >
              Open {menuConversationId === sourceId ? "source" : "receiving"} chat in new tab
            </Link>
          </ContextMenuItem>
        </ContextMenuContent>
      </ContextMenu>
    </article>
  );
}
