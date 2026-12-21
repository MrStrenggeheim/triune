import { useContext, useEffect, useRef, useState } from "react";
import { EmbeddedChatContext, useScopedConversationId } from "@/components/chat/conversationScope";
import { Button } from "@/components/ui/button";
import { VaultActionReview } from "@/components/VaultActionReview";
import { getCurrentUserId, subscribeIdentity } from "@/lib/identity";
import { Link } from "@/lib/routing";
import { listVaultCommands, type VaultCommands } from "@/lib/vaultCommands";

/** A transcript supplies a lookup ID only. Never authorize from displayed tool output. */
export function VaultReviewButton({ requestId }: { requestId: string }) {
  const sessionId = useScopedConversationId();
  const embedded = useContext(EmbeddedChatContext);
  const [data, setData] = useState<VaultCommands>();
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  const controller = useRef<AbortController | null>(null);
  useEffect(() => {
    const clear = () => {
      controller.current?.abort();
      setData(undefined);
      setBusy(false);
      setNotice("");
    };
    const user = getCurrentUserId();
    const unsubscribe = subscribeIdentity(() => {
      if (user !== getCurrentUserId()) clear();
    });
    return () => {
      unsubscribe();
      controller.current?.abort();
    };
  }, [requestId, sessionId]);
  const request = data?.requests.find(
    (row) => row.session_id === sessionId && row.id === requestId,
  );
  const command = data?.commands.find((row) => row.id === request?.command_id);

  async function review() {
    if (busy) return;
    const cancel = new AbortController();
    controller.current = cancel;
    setBusy(true);
    try {
      const current = await listVaultCommands(cancel.signal);
      if (cancel.signal.aborted) return;
      const selected = current.requests.find(
        (row) => row.id === requestId && row.session_id === sessionId,
      );
      if (
        !selected ||
        selected.status !== "pending" ||
        selected.expires_at * 1000 <= Date.now() ||
        !current.commands.some((row) => row.id === selected.command_id)
      ) {
        setNotice("No pending action for this chat.");
      } else setData(current);
    } catch {
      if (!cancel.signal.aborted) setNotice("Couldn’t load the request. Check Vault.");
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="flex flex-wrap items-center gap-2 text-ui">
      {notice ? (
        <span role="status">{notice}</span>
      ) : (
        <>
          <span>Command approval requested.</span>
          {sessionId && !embedded?.readOnlyReason && (
            <Button size="sm" variant="secondary" loading={busy} onClick={() => void review()}>
              Review here
            </Button>
          )}
        </>
      )}
      {(!sessionId || notice || embedded?.readOnlyReason) && (
        <Link to="/settings/vault" className="underline underline-offset-2">
          Review in Vault
        </Link>
      )}
      {data && request && command && !embedded?.readOnlyReason && (
        <VaultActionReview
          data={data}
          request={request}
          command={command}
          close={(message) => {
            setData(undefined);
            if (message) setNotice(message);
          }}
        />
      )}
    </div>
  );
}
