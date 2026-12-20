import { useState } from "react";
import { ArrowLeftIcon, PlusIcon, TerminalIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import { BUILTIN_AGENTS, NEW_SESSION_HIDDEN_AGENTS } from "@/lib/agentGrouping";
import { quoteShellArgument } from "@/lib/shell";
import { SetupCommandRow } from "@/shell/HarnessLogin";

// Editable examples from https://agentclientprotocol.com/get-started/agents.
const suggestions = [
  { name: "Gemini CLI", command: "gemini --acp", aliases: ["gemini"] },
  {
    name: "GitHub Copilot CLI",
    command: "copilot --acp --stdio",
    aliases: ["copilot", "github-copilot"],
  },
  { name: "Junie", command: "junie --acp true", aliases: ["jetbrains-junie"] },
  { name: "Mistral Vibe", command: "vibe-acp", aliases: ["vibe", "vibe-acp"] },
  { name: "OpenClaw", command: "openclaw acp", aliases: [] },
];

interface Preset {
  name: string;
  command: string;
}
interface OptionsProps {
  query: string;
  existingHarnessIds: readonly string[];
  hostName: string;
  onRefresh: () => void;
}

// Match onboarding.acp_auth.slugify for the preview. The CLI checks the local registry.
function slugify(name: string) {
  return (
    name
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-|-$/g, "") || "agent"
  );
}

export function AcpHarnessOptions({ query, ...props }: OptionsProps) {
  const [preset, setPreset] = useState<Preset | null>(null);
  const existing = new Set(
    props.existingHarnessIds.map((id) => id.replace(/^acp:/, "").replace(/-native$/, "")),
  );
  const matches = suggestions.filter(({ name, command, aliases }) => {
    if ([slugify(name), ...aliases].some((id) => existing.has(id))) return false;
    return [name, command, ...aliases, "ACP"].some((value) =>
      value.toLowerCase().includes(query.trim().toLowerCase()),
    );
  });

  if (preset) {
    return (
      <section
        className="flex min-w-0 flex-col gap-3 border-t border-border py-3"
        aria-label="Custom ACP"
      >
        <Button size="sm" variant="ghost" className="self-start" onClick={() => setPreset(null)}>
          <ArrowLeftIcon aria-hidden /> ACP agents
        </Button>
        <AddAcpHarness {...props} preset={preset} />
      </section>
    );
  }
  return (
    <div className="divide-y divide-border border-t border-border">
      {matches.map((item) => (
        <div key={item.name} className="flex flex-wrap items-center justify-between gap-2 py-3">
          <div className="flex min-w-0 flex-[1_1_10rem] items-center gap-3">
            <span className="flex size-10 shrink-0 items-center justify-center rounded-lg border border-border">
              <TerminalIcon className="size-5 text-muted-foreground" aria-hidden />
            </span>
            <div className="min-w-0 wrap-anywhere">
              <div className="font-medium">{item.name}</div>
              <code className="text-xs text-muted-foreground">{item.command}</code>
            </div>
          </div>
          <Button
            size="sm"
            variant="secondary"
            aria-label={`Set up ${item.name}`}
            onClick={() => setPreset(item)}
          >
            Set up
          </Button>
        </div>
      ))}
      <div className="py-3">
        <Button size="sm" variant="ghost" onClick={() => setPreset({ name: "", command: "" })}>
          <PlusIcon aria-hidden /> Add custom ACP
        </Button>
      </div>
    </div>
  );
}

function AddAcpHarness({
  preset,
  hostName,
  existingHarnessIds,
  onRefresh,
}: Omit<OptionsProps, "query" | "onRefresh"> & { preset: Preset; onRefresh?: () => void }) {
  const [name, setName] = useState(preset.name);
  const [command, setCommand] = useState(preset.command);
  const [model, setModel] = useState("");
  const [variables, setVariables] = useState("");
  const [shareTools, setShareTools] = useState(true);
  const [initialIds] = useState(existingHarnessIds);
  const openClaw = /^(?:.*\/)?openclaw\s+acp(?:\s|$)/.test(command.trim());
  const mcp = shareTools && !openClaw;
  const slug = slugify(name);
  const id = `acp:${slug}`;
  const env = [...new Set(variables.split(/[\s,]+/).filter(Boolean))];
  const duplicate =
    name.trim() &&
    (initialIds.includes(id) ||
      existingHarnessIds.includes(slug) ||
      BUILTIN_AGENTS.has(slug) ||
      NEW_SESSION_HIDDEN_AGENTS.has(slug) ||
      slug === "ui");
  const invalidEnv = env.some((key) => !/^[A-Za-z_][A-Za-z0-9_]*$/.test(key));
  const unsafe = [name, command, model, variables].some((value) =>
    /[\p{C}\p{Zl}\p{Zp}]/u.test(value),
  );
  const secret = /(?:^|\s)--(?:token|api-key|password|access-token)(?:=|\s)/i.test(command);
  const ready = name.trim() && command.trim() && !duplicate && !invalidEnv && !unsafe && !secret;
  const registration = [
    "triune config add-acp",
    ...(model.trim() ? [`--model ${quoteShellArgument(model.trim())}`] : []),
    ...env.map((key) => `--env ${key}`),
    ...(mcp ? [] : ["--no-mcp"]),
    "--",
    quoteShellArgument(name.trim()),
    quoteShellArgument(command.trim()),
  ].join(" ");
  const entry = {
    name: name.trim(),
    command: command.trim(),
    ...(model.trim() && { model: model.trim() }),
    ...(env.length > 0 && { env_passthrough: env }),
    ...(!mcp && { omnigent_mcp: false }),
  };
  return (
    <>
      <p className="text-ui text-muted-foreground wrap-anywhere">
        Install and sign in to a trusted ACP agent on {hostName}. Use its stdio command without
        shell operators or secrets.
      </p>
      <label className="space-y-1">
        Agent name
        <Input
          autoFocus={!!onRefresh}
          readOnly={!onRefresh}
          value={name}
          onChange={(event) => setName(event.target.value)}
          placeholder="My agent"
          aria-invalid={!!duplicate}
        />
      </label>
      {duplicate && (
        <p role="alert" className="text-destructive">
          This ID is in use or reserved. Choose another name.
        </p>
      )}
      <label className="min-w-0 space-y-1">
        Launch command
        <Textarea
          rows={1}
          className="max-h-36 min-h-8 min-w-0 resize-none py-1 wrap-anywhere"
          value={command}
          onChange={(event) => setCommand(event.target.value)}
          placeholder="my-agent --acp"
          autoComplete="off"
          spellCheck={false}
          aria-invalid={secret}
        />
      </label>
      {secret && (
        <p role="alert" className="text-destructive">
          Remove credentials. Use the agent’s login or a token file.
        </p>
      )}
      <details className="min-w-0">
        <summary className="cursor-pointer">Advanced</summary>
        <div className="mt-3 grid gap-3 sm:grid-cols-2">
          <label className="min-w-0 space-y-1">
            Model (optional)
            <Input
              value={model}
              onChange={(event) => setModel(event.target.value)}
              placeholder="Agent default"
            />
          </label>
          <label className="min-w-0 space-y-1">
            Host variables (optional)
            <Input
              value={variables}
              onChange={(event) => setVariables(event.target.value)}
              placeholder="KEY_NAME, OTHER_NAME"
              aria-invalid={invalidEnv}
              autoComplete="off"
              spellCheck={false}
            />
          </label>
        </div>
        <label className="mt-3 flex items-center justify-between gap-3 py-2 pr-3">
          Share Triune tools via MCP
          <Switch checked={mcp} onCheckedChange={setShareTools} disabled={openClaw} />
        </label>
      </details>
      {invalidEnv && (
        <p role="alert" className="text-destructive">
          In Advanced, enter variable names only, separated by commas. Keep values on the host.
        </p>
      )}
      {unsafe && (
        <p role="alert" className="text-destructive">
          Remove control characters and line breaks.
        </p>
      )}
      {openClaw && (
        <p className="text-xs text-muted-foreground">
          OpenClaw uses its own tools. Use --token-file if the gateway needs a token.
        </p>
      )}
      {ready && (
        <div className="flex min-w-0 flex-col gap-3 wrap-anywhere [&_code]:break-normal [&_code]:whitespace-pre-wrap [&_code]:wrap-anywhere">
          <p className="wrap-anywhere">
            Run this as the Triune user on {hostName} (POSIX shell). It saves <code>{id}</code>{" "}
            without starting the agent.
            {onRefresh &&
              " If the server has a separate config, its operator must register the same name."}
          </p>
          <SetupCommandRow
            key={registration}
            command={registration}
            label="Copy registration command"
          />
          <details className="min-w-0">
            <summary className="cursor-pointer">Older CLI or manual configuration</summary>
            <p className="my-2 text-muted-foreground">
              Add this block to <code>~/.omnigent/config.yaml</code>. If <code>acp.agents</code>{" "}
              already exists, append only the last line to its list.
            </p>
            <SetupCommandRow
              key={registration}
              command={`acp:\n  agents:\n    - ${JSON.stringify(entry)}`}
              label="Copy YAML entry"
            />
          </details>
          <div className="flex flex-wrap items-center gap-2">
            <p className="min-w-0 flex-[1_1_12rem] text-muted-foreground">
              {onRefresh && "Restart the Triune server. "}
              Reconnect the host, then refresh and select the agent in New Chat → Other.
            </p>
            {onRefresh && (
              <Button size="sm" variant="secondary" onClick={onRefresh}>
                Refresh
              </Button>
            )}
          </div>
          {existingHarnessIds.includes(id) && (
            <p role="status">The server lists {name}. Check the selected host in Harnesses.</p>
          )}
        </div>
      )}
    </>
  );
}

export function AcpHarnessSettings({
  harness,
  hostName,
  name,
  configured,
}: {
  harness: string;
  hostName: string;
  name?: string;
  configured?: boolean;
}) {
  const preset = suggestions.find((item) => `acp:${slugify(item.name)}` === harness);
  return (
    <section className="flex flex-col gap-2 text-ui wrap-anywhere">
      <h2 className="font-medium">Custom ACP · {harness}</h2>
      {configured === false && name && `acp:${slugify(name)}` === harness ? (
        <>
          <p>
            The server lists {name}. Register the same name on {hostName} if it’s missing.
          </p>
          <AddAcpHarness
            key={harness}
            preset={{ name, command: preset?.command ?? "" }}
            hostName={hostName}
            existingHarnessIds={[]}
          />
        </>
      ) : (
        <>
          <p>
            On {hostName}, edit the matching <code>acp.agents</code> entry in{" "}
            <code>~/.omnigent/config.yaml</code>. The host runs its command directly over stdio when
            you start a chat. Update and sign in through the agent’s own CLI.
          </p>
          <p className="text-muted-foreground">
            Keep the same agent name in the server configuration for discovery. Reconnect the host
            and refresh Harnesses after changes. Check the agent’s login separately. Configured only
            means the host lists this entry.
          </p>
        </>
      )}
    </section>
  );
}
