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
    let active: AbortController | undefined;
    let timer: number;
    async function refresh() {
      window.clearTimeout(timer);
      active?.abort();
      if (document.hidden && !working) return;
      const controller = new AbortController();
      active = controller;
      // Replace a stalled read even if the transport never settles.
      timer = window.setTimeout(() => {
        setFailed(true);
        void refresh();
      }, 5000);
      try {
        const pending = await listVaultRequests(sessionId, controller.signal);
        if (controller.signal.aborted) return;
        window.clearTimeout(timer);
        setFailed(false);
        setRequests(pending ?? []);
        if (pending === null && !working) return;
        timer = window.setTimeout(refresh, working || pending?.length ? 1500 : 5000);
      } catch {
        if (controller.signal.aborted) return;
        window.clearTimeout(timer);
        setFailed(true);
        timer = window.setTimeout(refresh, 5000);
      }
    }
    void refresh();
    document.addEventListener("visibilitychange", refresh);
    window.addEventListener("focus", refresh);
    window.addEventListener("pageshow", refresh);
    return () => {
      active?.abort();
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", refresh);
      window.removeEventListener("focus", refresh);
      window.removeEventListener("pageshow", refresh);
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
