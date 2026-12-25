// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
import { useState } from "react";
import { ExecutionDefaultsFields } from "@/components/ExecutionDefaultsFields";
import { ExecutionPermissionDialog } from "@/components/ExecutionPermissionDialog";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { ContentSkeleton } from "@/components/ui/loading";
import {
  isPermissionConfirmationRequired,
  needsPermissionConfirmation,
  useDefaultsHost,
  useExecutionDefaults,
  useSaveExecutionDefaults,
  type ExecutionPreferences,
} from "@/hooks/useExecutionDefaults";
import type { AgentConfig } from "@/lib/agentsApi";

export function AgentExecutionDefaults({ agent }: { agent: AgentConfig }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button type="button" variant="outline" onClick={() => setOpen(true)}>
        My execution defaults
      </Button>
      {open && <DefaultsDialog agent={agent} close={() => setOpen(false)} />}
    </>
  );
}

function DefaultsDialog({ agent, close }: { agent: AgentConfig; close: () => void }) {
  const query = useExecutionDefaults();
  const save = useSaveExecutionDefaults();
  const host = useDefaultsHost();
  const [draft, setDraft] = useState<ExecutionPreferences>();
  const [review, setReview] = useState(false);
  const stored = query.data?.agents[agent.id] ?? {};
  const inherited = { harness: agent.harness, model: agent.model };

  function submit(confirmed = false) {
    if (!draft || !query.data || save.isPending) return;
    if (!confirmed && needsPermissionConfirmation(stored, draft)) {
      setReview(true);
      return;
    }
    setReview(false);
    save.mutate(
      {
        agent_id: agent.id,
        defaults: draft,
        ...(confirmed ? { confirm_broader_permissions: true } : {}),
      },
      {
        onSuccess: close,
        onError: (error) => {
          if (confirmed || !isPermissionConfirmationRequired(error)) return;
          save.reset();
          setReview(true);
        },
      },
    );
  }

  return (
    <Dialog open onOpenChange={(next) => !next && !save.isPending && close()}>
      <DialogContent className="max-h-[90dvh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>My defaults for {agent.name}</DialogTitle>
          <DialogDescription>
            These choices apply to your new chats and automations that inherit from this agent. An
            automation that gets broader permissions this way stops until you confirm it. The shared
            configuration stays unchanged.
          </DialogDescription>
        </DialogHeader>
        {query.isError ? (
          <p role="alert">
            {query.error.message}{" "}
            <Button type="button" variant="link" onClick={() => void query.refetch()}>
              Retry
            </Button>
          </p>
        ) : query.data ? (
          <ExecutionDefaultsFields
            value={draft ?? stored}
            inherited={inherited}
            host={host}
            onChange={setDraft}
            disabled={save.isPending}
          />
        ) : (
          <ContentSkeleton label="Loading defaults…" rows={3} />
        )}
        {save.error && <p role="alert">{save.error.message}</p>}
        <DialogFooter>
          <Button type="button" variant="outline" disabled={save.isPending} onClick={close}>
            Cancel
          </Button>
          <Button
            type="button"
            disabled={!draft || query.isError || save.isPending}
            loading={save.isPending}
            onClick={() => submit()}
          >
            Save defaults
          </Button>
        </DialogFooter>
        {review && draft && (
          <ExecutionPermissionDialog
            target={agent.name}
            settings={{ ...inherited, ...draft }}
            onCancel={() => setReview(false)}
            onConfirm={() => submit(true)}
          />
        )}
      </DialogContent>
    </Dialog>
  );
}
