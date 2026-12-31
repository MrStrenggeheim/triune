// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
import { skipToken, useQuery, useQueryClient } from "@tanstack/react-query";
import { useContext, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import type { ReactNode } from "react";
import { ShieldCheckIcon } from "lucide-react";
import { EmbeddedChatContext } from "@/components/chat/conversationScope";
import { Button } from "@/components/ui/button";
import type { ElicitationBlock } from "@/lib/blocks";
import { getCurrentUserId, isLoginRedirectPending, subscribeIdentity } from "@/lib/identity";
import { useNativeAvailable, useNativeSurface, type NativeHandler } from "@/lib/nativeWorkspace";
import { toast } from "@/lib/notifications";
import { isEditorLevel } from "@/lib/permissionsApi";
import { randomUUID } from "@/lib/randomUUID";
import type { RenderItem } from "@/lib/renderItems";
import { sessionRoutingSnapshot, subscribeSessionHostChanges } from "@/lib/sessionHost";
import { sessionMetadataAuthority } from "@/lib/sessionsApi";
import type { Session } from "@/lib/types";
import type { ChatState } from "@/store/chatStore";
import {
  useConversationChatFocused,
  useConversationChatStore,
  useConversationChatVisible,
} from "@/workbench/ScopedChatStore";
import { nativeApprovalDetails } from "./NativeApprovalDetails";

type Verdict = "accept" | "decline";

// Render items retain the exact response object from the store. A replay, a reused
// request ID or an optimistic response must never inherit an earlier confirmation.
const receipts = new WeakMap<
  NonNullable<ElicitationBlock["response"]>,
  { conversationId: string; authority: string; requestId: string; text: string }
>();

export function nativeApprovalReceipt(
  conversationId: string,
  item: Extract<RenderItem, { kind: "elicitation" }>,
) {
  if (item.status !== "responded" || !item.response) return;
  const receipt = receipts.get(item.response);
  return receipt?.conversationId === conversationId &&
    receipt.requestId === item.elicitationId &&
    receipt.authority === sessionMetadataAuthority()
    ? receipt.text
    : undefined;
}

interface Props {
  delivery: ReturnType<typeof useNativeApprovalDelivery>;
  onOpenNativeReview?: () => void;
  item: Extract<RenderItem, { kind: "elicitation" }>;
  conversationId: string;
  requester: string;
  disabled: boolean;
  submitBinary: (decision: Verdict) => void | Promise<void>;
  children: ReactNode;
}

function requestFor(state: ChatState, id: string, conversationId: string) {
  if (
    state.conversationId !== conversationId ||
    state.loadingConversation ||
    state.workspaceSwitching ||
    state.conversationLoadError
  )
    return null;
  const matches = state.blocks.filter(
    (block): block is ElicitationBlock =>
      block.type === "elicitation" && block.elicitationId === id,
  );
  if (matches.length !== 1) return null;
  const block = matches[0];
  return (block.targetSessionId ?? conversationId) === conversationId ? block : null;
}

// Keep delivery observation on the card while the action row is replaced
// by Kiro's waiting state. The tray itself unmounts on resolution.
export function useNativeApprovalDelivery(conversationId: string | null, id: string) {
  const [uncertain, setUncertain] = useState<ElicitationBlock | null>(null);
  const watching = useRef<(() => void) | null>(null);
  useLayoutEffect(
    () => () => {
      watching.current?.();
      watching.current = null;
    },
    [conversationId, id],
  );

  function submit(
    store: ReturnType<typeof useConversationChatStore>,
    block: ElicitationBlock,
    decision: Verdict,
    authorized: () => boolean,
    submitBinary: Props["submitBinary"],
    title: string | null,
  ) {
    if (!conversationId || watching.current) return false;
    const notice = { description: title || undefined };
    function unconfirmed() {
      if (watching.current !== stop) return;
      stop();
      if (!authorized()) return;
      setUncertain(block);
      toast.info("Delivery unconfirmed. Check Approvals in this chat.", notice);
    }
    // A matching server event can arrive before the POST finishes.
    const unsubscribe = store.subscribe((state) => {
      const result = requestFor(state, id, conversationId);
      if (
        result?.ctx !== block.ctx ||
        result.requestedSchema !== block.requestedSchema ||
        result.runnerDelivery ||
        result.nativeDelivery?.attempt !== block.nativeDelivery?.attempt ||
        !authorized()
      )
        return stop();
      if (result.nativeDelivery?.state === "unconfirmed") return unconfirmed();
      if (result.status === "pending") return;
      stop();
      if (
        result.response?.action === decision &&
        !result.response.reason &&
        (!block.nativeDelivery || result.nativeDeliveryResolved)
      ) {
        const text = decision === "accept" ? "Approval confirmed" : "Decline confirmed";
        receipts.set(result.response, {
          conversationId,
          authority: sessionMetadataAuthority(),
          requestId: id,
          text,
        });
        toast.success(text, notice);
      }
    });
    function stop() {
      unsubscribe();
      watching.current = null;
    }
    watching.current = stop;
    try {
      void Promise.resolve(submitBinary(decision)).then(() => {
        // The authorized handler catches network errors and restores the original offer.
        if (requestFor(store.getState(), id, conversationId) === block) unconfirmed();
      }, unconfirmed);
      return true;
    } catch {
      unconfirmed();
      return false;
    }
  }
  return { uncertain, submit };
}

function canAnswer(session: Session | undefined, viewer: string | null, id: string) {
  return (
    !!viewer &&
    !isLoginRedirectPending() &&
    session?.id === id &&
    !session.archived &&
    !session.workspaceSwitching &&
    (session.permissionLevel != null || viewer === "local") &&
    isEditorLevel(session.permissionLevel)
  );
}

export function NativeApprovalActions(props: Props) {
  const available = useNativeAvailable();
  const focused = useConversationChatFocused();
  const visible = useConversationChatVisible();
  const embedded = useContext(EmbeddedChatContext);
  if (!available || !focused || !visible || embedded?.readOnlyReason) return props.children;
  return <ScopedApproval {...props} />;
}

function ScopedApproval({ item, conversationId, children, ...props }: Props) {
  const viewer = useSyncExternalStore(subscribeIdentity, getCurrentUserId);
  const route = useSyncExternalStore(subscribeSessionHostChanges, () =>
    sessionRoutingSnapshot(conversationId),
  );
  const { data: session, isSuccess } = useQuery<Session>({
    queryKey: ["session", conversationId],
    queryFn: skipToken,
  });
  const useStore = useConversationChatStore();
  const block = useStore((state) =>
    state.boundAgentId && state.boundAgentId !== session?.agentId
      ? null
      : requestFor(state, item.elicitationId, conversationId),
  );
  const authority = sessionMetadataAuthority();
  if (
    !session ||
    !isSuccess ||
    !canAnswer(session, viewer, conversationId) ||
    !block ||
    block.requestedSchema !== item.requestedSchema ||
    block.message !== item.message ||
    block.phase !== item.phase ||
    block.policyName !== item.policyName ||
    block.contentPreview !== item.contentPreview ||
    block.codexCommand !== item.codexCommand ||
    block.nativeDelivery !== item.nativeDelivery
  )
    return children;

  return (
    <ApprovalReview
      key={JSON.stringify([
        authority,
        route,
        conversationId,
        session.agentId,
        session.hostId,
        session.runnerId,
        session.workspaceRevision,
        block.elicitationId,
        block.nativeDelivery?.attempt,
      ])}
      {...props}
      block={block}
      route={route}
      authority={authority}
      viewer={viewer}
      session={session}
    >
      {children}
    </ApprovalReview>
  );
}

type ReviewProps = Omit<Props, "item" | "conversationId"> & {
  authority: string;
  route: string;
  block: ElicitationBlock;
  viewer: string | null;
  session: Session;
};

function ApprovalReview({
  authority,
  route,
  block,
  delivery,
  viewer,
  session,
  requester,
  disabled,
  onOpenNativeReview,
  submitBinary,
  children,
}: ReviewProps) {
  const store = useConversationChatStore();
  const client = useQueryClient();
  const [review, setReview] = useState<{ block: ElicitationBlock; scope: string } | null>(null);
  const currentScope = useRef<string | null>(null);
  const details = nativeApprovalDetails(block);
  const open = review?.block === block && !!details && !disabled;
  const id = block.elicitationId;

  function close() {
    currentScope.current = null;
    setReview(null);
  }

  useLayoutEffect(() => {
    if (review && !open) close();
  }, [open, review]);
  useLayoutEffect(
    () => () => {
      currentScope.current = null;
    },
    [],
  );

  function authorized() {
    const cached = client.getQueryState<Session>(["session", session.id]);
    const agent = store.getState().boundAgentId;
    return (
      viewer === getCurrentUserId() &&
      (!agent || agent === session.agentId) &&
      authority === sessionMetadataAuthority() &&
      route === sessionRoutingSnapshot(session.id) &&
      cached?.status === "success" &&
      cached.data?.agentId === session.agentId &&
      cached.data.hostId === session.hostId &&
      cached.data.runnerId === session.runnerId &&
      cached.data.workspaceRevision === session.workspaceRevision &&
      canAnswer(cached.data, viewer, session.id)
    );
  }

  const handle: NativeHandler = (action) => {
    if (!open || !review || review.scope !== currentScope.current) return false;
    if (action.type === "dismiss") {
      close();
      return true;
    }
    if (
      action.id !== id ||
      (action.type !== "accept" && action.type !== "decline") ||
      action.value !== undefined ||
      action.detail !== undefined ||
      action.index !== undefined ||
      !authorized() ||
      requestFor(store.getState(), id, session.id) !== block
    )
      return false;
    close();
    return delivery.submit(store, block, action.type, authorized, submitBinary, session.title);
  };

  const owned = useNativeSurface(
    "approval",
    open ? review.scope : null,
    open
      ? {
          id,
          title: session.title || session.id,
          requester: window.location.host ? `${requester} · ${window.location.host}` : requester,
          ...details,
        }
      : null,
    handle,
  );

  if (open && owned) return null;
  return (
    <>
      {delivery.uncertain === block && !disabled ? (
        <span role="status">Delivery unconfirmed. Check this request before deciding again.</span>
      ) : (
        details && (
          <Button
            variant="outline"
            disabled={disabled}
            onClick={() => {
              const scope = randomUUID();
              currentScope.current = scope;
              setReview({ block, scope });
              onOpenNativeReview?.();
            }}
          >
            <ShieldCheckIcon />
            Review request
          </Button>
        )
      )}
      {children}
    </>
  );
}
