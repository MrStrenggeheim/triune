import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { registryRequest, type ConnectorAccess, type RegistryService } from "@/lib/mcpRegistry";

const limits = [
  ["session_id", "Chat ID"],
  ["agent_id", "Agent ID"],
  ["host_id", "Host ID"],
] as const;

export function ConnectorAccessEditor({
  service,
  access,
  onChanged,
}: {
  service: RegistryService;
  access: ConnectorAccess;
  onChanged: () => Promise<unknown>;
}) {
  const [draft, setDraft] = useState<ConnectorAccess | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const current = draft ?? access;
  const enabled = current.tools.length > 0;
  const resource = service.resource_label;
  const invalid = [
    ["Chat ID", current.session_id, /^[a-zA-Z0-9_-]+$/],
    ["Agent ID", current.agent_id, /^[a-zA-Z0-9_.:-]+$/],
    ["Host ID", current.host_id, /^[a-zA-Z0-9_.:-]+$/],
    [resource, current.resource_id, /^[a-zA-Z0-9_-]+$/],
  ] as const;
  const invalidField = invalid.find(([, value, pattern]) => value && !pattern.test(value))?.[0];

  async function save(next: ConnectorAccess) {
    setBusy(true);
    setError("");
    try {
      await registryRequest(`/${service.id}/access`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ grant_id: service.grant_id, access: next }),
      });
      await onChanged();
      setDraft(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not save access.");
    } finally {
      setBusy(false);
    }
  }

  if (!service.grant_id) {
    return (
      <p role="alert" className="text-ui">
        Reconnect this account to choose access. Tools are blocked until then.
      </p>
    );
  }
  return (
    <fieldset disabled={busy} className="min-w-0 space-y-3 border-t border-border pt-3 text-ui">
      <p className="font-medium">Tool access</p>
      <p className="text-xs text-muted-foreground">
        {access.tools.length
          ? "Changes apply to existing and new chats using this account."
          : "No tools can run until you choose access and save."}
      </p>
      {service.tools.map((tool) => (
        <label key={tool} className="flex items-center justify-between gap-3">
          <span className="min-w-0 wrap-anywhere">{tool}</span>
          <Switch
            aria-label={tool}
            checked={current.tools.includes(tool)}
            onCheckedChange={(on) =>
              setDraft({
                ...current,
                tools: on
                  ? [...current.tools, tool]
                  : current.tools.filter((name) => name !== tool),
              })
            }
          />
        </label>
      ))}
      {resource && (
        <label className="block space-y-1">
          <span>{resource}</span>
          <Input
            required={enabled}
            value={current.resource_id ?? ""}
            autoComplete="off"
            maxLength={256}
            placeholder="Enter the ID only"
            onChange={(e) => setDraft({ ...current, resource_id: e.target.value.trim() || null })}
          />
        </label>
      )}
      <details className="space-y-2" open={limits.some(([key]) => !!access[key])}>
        <summary className="cursor-pointer">Limit access to a chat, agent or host</summary>
        <p className="text-xs text-muted-foreground">
          Leave a field blank for any match. All filled IDs must match the same chat.
        </p>
        {limits.map(([key, label]) => (
          <label key={key} className="block space-y-1">
            <span>{label}</span>
            <Input
              value={current[key] ?? ""}
              maxLength={key === "session_id" ? 128 : 256}
              autoComplete="off"
              onChange={(e) => setDraft({ ...current, [key]: e.target.value.trim() || null })}
            />
          </label>
        ))}
      </details>
      {invalidField && (
        <p role="alert" className="text-destructive">
          Check {invalidField}. Enter the ID without a URL or spaces.
        </p>
      )}
      {error && (
        <p role="alert" className="text-destructive">
          {error}
        </p>
      )}
      <div className="flex flex-wrap items-center gap-2">
        <Button
          size="sm"
          disabled={
            busy || !draft || !!invalidField || !!(resource && enabled && !current.resource_id)
          }
          loading={busy}
          onClick={() => void save(current)}
        >
          Save access
        </Button>
        {draft && (
          <Button
            size="sm"
            variant="ghost"
            onClick={() => {
              setError("");
              setDraft(null);
            }}
          >
            Cancel
          </Button>
        )}
        {access.tools.length > 0 && (
          <Button size="sm" variant="ghost" onClick={() => void save({ ...access, tools: [] })}>
            Revoke all tools
          </Button>
        )}
      </div>
    </fieldset>
  );
}
