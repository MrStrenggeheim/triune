// Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
import { useEffect, useState } from "react";
import { COMPOSER_COLUMN_WIDTH } from "@/components/composer/ChatComposer";
import { VaultActionReview } from "@/components/VaultActionReview";
import { useViewerId } from "@/hooks/useViewerId";
import { cn } from "@/lib/utils";
import { listVaultRequests, type VaultApproval } from "@/lib/vaultCommands";

interface Props {
  sessionId: string;
  working: boolean;
}

// Native tools may publish their first transcript item only after the owner answers.
export function VaultRequests({ sessionId, working }: Props) {
  const viewer = useViewerId();
  return viewer ? (
    <PendingReviews
      key={JSON.stringify([viewer, sessionId])}
      sessionId={sessionId}
      working={working}
    />
  ) : null;
}

function PendingReviews({ sessionId, working }: Props) {
  const [requests, setRequests] = useState<VaultApproval[]>([]);
  const [failed, setFailed] = useState(false);
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    if (submitting) return;
    const controller = new AbortController();
    let timer: number;
    let loading = false;
    async function refresh() {
      if (loading || document.hidden) return;
      window.clearTimeout(timer);
      loading = true;
      try {
        const pending = await listVaultRequests(sessionId, controller.signal);
        if (controller.signal.aborted) return;
        setFailed(false);
        setRequests(pending ?? []);
        if (pending === null) return;
        timer = window.setTimeout(refresh, working || pending.length ? 1500 : 5000);
      } catch {
        if (controller.signal.aborted) return;
        setFailed(true);
        timer = window.setTimeout(refresh, 5000);
      } finally {
        loading = false;
      }
    }
    void refresh();
    document.addEventListener("visibilitychange", refresh);
    return () => {
      controller.abort();
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [sessionId, working, submitting]);

  if (!requests.length) return null;
  return (
    <div className="shrink-0 px-6 pb-2">
      <div className={cn("mx-auto max-h-[40dvh] space-y-2 overflow-y-auto", COMPOSER_COLUMN_WIDTH)}>
        {failed && <p role="status">Couldn’t refresh Vault requests. Retrying…</p>}
        {requests.map((request) => (
          <VaultActionReview
            key={request.id}
            request={request}
            disabled={failed || submitting}
            onSubmitting={setSubmitting}
            onDecision={() => setRequests((rows) => rows.filter((row) => row.id !== request.id))}
          />
        ))}
      </div>
    </div>
  );
}
