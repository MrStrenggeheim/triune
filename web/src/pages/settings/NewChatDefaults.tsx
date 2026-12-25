// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
import { useState } from "react";
import { ExecutionDefaultsFields } from "@/components/ExecutionDefaultsFields";
import { ExecutionPermissionDialog } from "@/components/ExecutionPermissionDialog";
import { Button } from "@/components/ui/button";
import { ContentSkeleton } from "@/components/ui/loading";
import { useAvailableAgents } from "@/hooks/useAvailableAgents";
import {
  isLastUsed,
  isPermissionConfirmationRequired,
  needsPermissionConfirmation,
  useDefaultsHost,
  useExecutionDefaults,
  useSaveExecutionDefaults,
  type GeneralExecutionPreferences,
} from "@/hooks/useExecutionDefaults";
import { readDefaultAgentId, writeDefaultAgentId } from "@/lib/defaultAgentPreferences";

/** Settings for new chats. Each choice saves at once, like the other General settings. */
export function NewChatDefaults() {
  const query = useExecutionDefaults();
  const save = useSaveExecutionDefaults();
  const host = useDefaultsHost();
  const [review, setReview] = useState<GeneralExecutionPreferences | null>(null);
  const [browserDefault, setBrowserDefault] = useState(readDefaultAgentId);
  const agents = useAvailableAgents({
    enabled: browserDefault !== null,
    pinnedAgentIds: browserDefault ? [browserDefault] : [],
  });

  function clearBrowserDefault() {
    if (writeDefaultAgentId(null)) setBrowserDefault(null);
  }

  function submit(next: GeneralExecutionPreferences, confirmed = false) {
    if (!query.data) return;
    if (!confirmed && needsPermissionConfirmation(query.data.new_chats, next)) {
      setReview(next);
      return;
    }
    setReview(null);
    save.mutate(
      { defaults: next, ...(confirmed ? { confirm_broader_permissions: true } : {}) },
      {
        onError: (error) => {
          if (confirmed || !isPermissionConfirmationRequired(error)) return;
          save.reset();
          setReview(next);
        },
      },
    );
  }

  if (query.isError)
    return (
      <p role="alert" className="text-ui">
        Couldn’t load new chat defaults.{" "}
        <Button type="button" variant="link" onClick={() => void query.refetch()}>
          Retry
        </Button>
      </p>
    );
  if (!query.data) return <ContentSkeleton label="Loading new chat defaults…" rows={2} />;
  const fixed = (value: unknown) => (typeof value === "string" ? value : null);
  return (
    <div className="space-y-2">
      <p className="text-ui text-muted-foreground">
        Choose what a new chat starts with. “Last used” follows your previous chat and preferred
        account. An agent’s own defaults win over these.
      </p>
      <div className="max-w-md">
        <ExecutionDefaultsFields
          general
          host={host}
          value={save.isPending && save.variables ? save.variables.defaults : query.data.new_chats}
          disabled={save.isPending}
          onChange={(next) => submit(next)}
        />
      </div>
      {Object.values(query.data.new_chats).some((value) => !isLastUsed(value)) && (
        <Button
          type="button"
          variant="ghost"
          size="sm"
          disabled={save.isPending}
          onClick={() => {
            clearBrowserDefault();
            submit({});
          }}
        >
          Use last used for everything
        </Button>
      )}
      {browserDefault && query.data.new_chats.harness === undefined && (
        <p role="status" className="text-sm text-muted-foreground">
          This browser still starts new chats with{" "}
          {agents.data?.find(({ id }) => id === browserDefault)?.display_name ?? "a saved agent"},
          from an earlier setting.{" "}
          <Button type="button" variant="link" size="sm" onClick={clearBrowserDefault}>
            Use last used
          </Button>
        </p>
      )}
      {save.error && (
        <p role="alert" className="text-sm text-destructive">
          {save.error.message}
        </p>
      )}
      {review && (
        <ExecutionPermissionDialog
          target="Every new chat"
          settings={{ harness: fixed(review.harness), approval: fixed(review.approval) }}
          onCancel={() => setReview(null)}
          onConfirm={() => submit(review, true)}
        />
      )}
    </div>
  );
}
