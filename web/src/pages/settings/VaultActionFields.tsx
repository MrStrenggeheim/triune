// Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
import { PlusIcon, XIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Switch } from "@/components/ui/switch";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import type { VaultEntry } from "@/lib/vault";
import {
  operationLabels,
  type VaultCommands,
  type VaultOperation,
  type VaultParameter,
} from "@/lib/vaultCommands";

interface RuntimeInput {
  id: string;
  name: string;
  type: VaultParameter["type"];
  choices: string;
}
interface Draft {
  kind: VaultOperation["kind"];
  method: NonNullable<VaultOperation["method"]>;
  destination: string;
  body: string;
  fields: string;
  inputs: RuntimeInput[];
  cliVersion: string;
  values: Record<string, string>;
  variable: string[];
}

export function actionDraft(url: string): Draft {
  return {
    kind: "http",
    method: "GET",
    destination: url,
    body: "",
    fields: "",
    inputs: [],
    cliVersion: "",
    values: {},
    variable: [],
  };
}

const types = {
  slug: "Short ID",
  integer: "Positive integer",
  repository: "Repository",
  choice: "Choice",
  boolean: "True or false",
  text: "Text",
};
const split = (value: string) =>
  value
    .split(",")
    .map((key) => key.trim())
    .filter(Boolean);
const slug = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,99}$/;
const bodyAllowed = (d: Draft) => d.kind === "http" && ["POST", "PUT", "PATCH"].includes(d.method);

function validField(name: string) {
  return (
    /^[a-zA-Z_][a-zA-Z0-9_]{0,47}$/.test(name) &&
    !/password|passwd|passphrase|secret|credential|token|key|cookie|authorization|signature|session|bearer|private/i.test(
      name,
    ) &&
    !["__proto__", "constructor", "prototype"].includes(name)
  );
}

function checkedBody(value: unknown, depth = 0): boolean {
  if (depth > 6) return false;
  if (typeof value === "number")
    return Number.isFinite(value) && Math.abs(value) <= Number.MAX_SAFE_INTEGER;
  if (typeof value === "string") return !/\p{C}/u.test(value);
  if (Array.isArray(value)) return value.every((child) => checkedBody(child, depth + 1));
  if (value && typeof value === "object")
    return Object.entries(value).every(
      ([key, child]) => validField(key) && checkedBody(child, depth + 1),
    );
  return true;
}

export function buildOperation(
  d: Draft,
  item?: VaultEntry,
  data?: VaultCommands,
): { operation: VaultOperation; problem?: string } {
  const operation: VaultOperation = {
    kind: d.kind,
    target: d.destination.trim(),
    auth: item?.kind === "login" ? "basic" : "bearer",
    fields: d.kind === "http" ? split(d.fields) : [],
  };
  const fail = (problem: string) => ({ operation, problem });
  if (d.kind === "cli") {
    const cli = data?.cli.find((row) => row.version === d.cliVersion && row.id === d.destination);
    if (!cli) return fail("The connected CLI changed. Select it again.");
    operation.definition = cli.version;
    operation.fields = cli.fields;
    operation.arguments = {};
    for (const { name, type, choices } of cli.parameters) {
      if (!validField(name)) return fail("The CLI has an unsupported argument.");
      if (d.variable.includes(name)) {
        operation.parameters ??= {};
        operation.parameters[name] = { type, ...(choices?.length ? { choices } : {}) };
        continue;
      }
      const raw = d.values[name] ?? "";
      if (
        !raw.trim() ||
        /^[-@]/.test(raw.trim()) ||
        /\p{C}/u.test(raw) ||
        raw.length > 512 ||
        (type === "integer" && (!/^[1-9]\d*$/.test(raw) || Number(raw) > 2147483647)) ||
        (type === "choice" && !choices?.includes(raw)) ||
        (type === "boolean" && !["true", "false"].includes(raw)) ||
        (type === "repository" &&
          (!/^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9_][A-Za-z0-9_.-]{0,99}$/.test(raw) ||
            raw.includes(".."))) ||
        (type === "slug" && (!slug.test(raw) || raw.includes("..")))
      )
        return fail(`Check the value for ${name}.`);
      operation.arguments[name] =
        type === "integer" ? Number(raw) : type === "boolean" ? raw === "true" : raw;
    }
  }
  if (d.kind === "http") {
    operation.method = d.method;
    if (bodyAllowed(d)) {
      let body: unknown;
      try {
        body = JSON.parse(d.body.trim() || "{}");
      } catch {
        return fail("Enter a JSON object for the request body.");
      }
      if (
        !body ||
        typeof body !== "object" ||
        Array.isArray(body) ||
        !checkedBody(body) ||
        new TextEncoder().encode(JSON.stringify(body)).length > 16384
      )
        return fail(
          "Use a JSON object up to 16 KB without sensitive fields or control characters.",
        );
      operation.body = body as Record<string, unknown>;
      for (const input of d.inputs) {
        const key = input.name.trim();
        if (
          !validField(key) ||
          Object.hasOwn(body, key) ||
          Object.hasOwn(operation.parameters ?? {}, key)
        )
          return fail("Choose unique, non-sensitive input names that aren’t already in the body.");
        const choices = split(input.choices);
        if (
          input.type === "choice" &&
          (!choices.length ||
            choices.length > 20 ||
            new Set(choices).size !== choices.length ||
            choices.some((value) => !slug.test(value) || value.includes("..")))
        )
          return fail("Enter up to 20 distinct short choices.");
        operation.parameters ??= {};
        operation.parameters[key] = {
          type: input.type,
          ...(input.type === "choice" ? { choices } : {}),
        };
      }
    }
  }
  return { operation };
}

function Choice({
  label,
  hideLabel = false,
  value,
  options,
  change,
}: {
  label: string;
  hideLabel?: boolean;
  value: string;
  options: Record<string, string>;
  change: (value: string) => void;
}) {
  return (
    <div className="min-w-0 space-y-1">
      {!hideLabel && <span>{label}</span>}
      <Select value={value} onValueChange={change}>
        <SelectTrigger aria-label={label} className="w-full">
          <SelectValue placeholder="Choose…" />
        </SelectTrigger>
        <SelectContent>
          {Object.entries(options).map(([id, title]) => (
            <SelectItem key={id} value={id}>
              {title}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </div>
  );
}

export function ActionFields({
  item,
  data,
  draft: d,
  update,
}: {
  item: VaultEntry;
  data?: VaultCommands;
  draft: Draft;
  update: (draft: Draft) => void;
}) {
  const operations: Record<string, string> = { http: operationLabels.http };
  if (item.kind === "apiKey") {
    for (const cli of data?.cli ?? []) operations["cli:" + cli.version] = cli.title;
    operations.github_repo = operationLabels.github_repo;
    operations.github_branches = operationLabels.github_branches;
  }
  operations.git_ls_remote = operationLabels.git_ls_remote;
  const github = d.kind === "github_repo" || d.kind === "github_branches";
  const cli = data?.cli.find((row) => row.version === d.cliVersion && row.id === d.destination);
  const set = (changes: Partial<Draft>) => update({ ...d, ...changes });
  const editInput = (id: string, changes: Partial<RuntimeInput>) =>
    set({ inputs: d.inputs.map((row) => (row.id === id ? { ...row, ...changes } : row)) });
  return (
    <>
      <Choice
        label="Operation"
        value={d.kind === "cli" ? "cli:" + d.cliVersion : d.kind}
        options={operations}
        change={(choice) => {
          const selected = data?.cli.find((row) => "cli:" + row.version === choice);
          update({
            ...actionDraft(choice === "http" ? item.url : ""),
            ...(selected
              ? { kind: "cli" as const, cliVersion: selected.version, destination: selected.id }
              : { kind: choice as Draft["kind"] }),
          });
        }}
      />
      {cli && (
        <p className="text-xs text-muted-foreground wrap-anywhere">
          {cli.program} · {cli.host}
        </p>
      )}
      {cli?.parameters.map(({ name, type, choices }) => {
        const variable = d.variable.includes(name);
        const value = d.values[name] ?? "";
        const label =
          name === "number" && cli.id.startsWith("github-")
            ? cli.id === "github-pull"
              ? "Pull request number"
              : "Issue number"
            : name.replaceAll("_", " ").replace(/^./, (c) => c.toUpperCase());
        const change = (next: string) => set({ values: { ...d.values, [name]: next } });
        return (
          <div key={name} className="space-y-1">
            <div className="flex items-center justify-between gap-2">
              <span className="min-w-0 wrap-anywhere">{label}</span>
              <label className="flex shrink-0 items-center gap-2 text-xs text-muted-foreground">
                Agent chooses
                <Switch
                  aria-label={`Agent chooses ${label.toLowerCase()}`}
                  checked={variable}
                  onCheckedChange={(on) =>
                    set({
                      variable: on
                        ? [...d.variable, name]
                        : d.variable.filter((field) => field !== name),
                    })
                  }
                />
              </label>
            </div>
            {!variable &&
              (type === "choice" || type === "boolean" ? (
                <Choice
                  label={label}
                  hideLabel
                  value={value}
                  options={Object.fromEntries(
                    (type === "boolean" ? ["true", "false"] : (choices ?? [])).map((option) => [
                      option,
                      option,
                    ]),
                  )}
                  change={change}
                />
              ) : (
                <Input
                  aria-label={label}
                  required
                  value={value}
                  maxLength={512}
                  autoComplete="off"
                  spellCheck={false}
                  onChange={(event) => change(event.target.value)}
                  placeholder={type === "repository" ? "owner/repository" : types[type]}
                />
              ))}
          </div>
        );
      })}
      {d.kind === "http" && (
        <Choice
          label="Method"
          value={d.method}
          options={{ GET: "GET", POST: "POST", PUT: "PUT", PATCH: "PATCH", DELETE: "DELETE" }}
          change={(method) => set({ method: method as Draft["method"] })}
        />
      )}
      {d.kind !== "cli" && (
        <label className="block space-y-1">
          <span>{github ? "GitHub repository" : "Destination URL"}</span>
          <Input
            value={d.destination}
            onChange={(event) => set({ destination: event.target.value })}
            required
            maxLength={2048}
            autoComplete="off"
            spellCheck={false}
            placeholder={
              github
                ? "owner/repository"
                : d.kind === "git_ls_remote"
                  ? "https://host.example/owner/repo.git"
                  : "https://api.example.com/status"
            }
          />
        </label>
      )}
      {bodyAllowed(d) && (
        <>
          <label className="block space-y-1">
            <span>Fixed JSON body</span>
            <Textarea
              value={d.body}
              onChange={(event) => set({ body: event.target.value })}
              placeholder="{}"
              maxLength={16384}
              autoComplete="off"
              spellCheck={false}
              className="max-h-40 font-mono"
            />
          </label>
          <div className="space-y-2">
            <p className="text-xs text-muted-foreground">
              Keep secrets out of the body. The agent can supply only the extra fields you add.
            </p>
            {d.inputs.map((input, index) => (
              <div key={input.id} className="space-y-1">
                <div className="flex items-center gap-1">
                  <Input
                    required
                    aria-label={`Input ${index + 1} name`}
                    value={input.name}
                    onChange={(event) => editInput(input.id, { name: event.target.value })}
                    maxLength={48}
                    placeholder="Field name"
                    autoComplete="off"
                  />
                  <Button
                    type="button"
                    size="icon-sm"
                    variant="ghost"
                    aria-label="Remove input"
                    onClick={() => set({ inputs: d.inputs.filter((row) => row.id !== input.id) })}
                  >
                    <XIcon aria-hidden />
                  </Button>
                </div>
                <Choice
                  label="Input type"
                  options={types}
                  value={input.type}
                  change={(value) => editInput(input.id, { type: value as RuntimeInput["type"] })}
                />
                {input.type === "choice" && (
                  <Input
                    required
                    aria-label="Choices"
                    value={input.choices}
                    placeholder="open, closed"
                    onChange={(event) => editInput(input.id, { choices: event.target.value })}
                  />
                )}
              </div>
            ))}
            {d.inputs.length < 8 && (
              <Button
                type="button"
                size="sm"
                variant="secondary"
                onClick={() =>
                  set({
                    inputs: [
                      ...d.inputs,
                      { id: crypto.randomUUID(), name: "", type: "text", choices: "" },
                    ],
                  })
                }
              >
                <PlusIcon aria-hidden /> Add agent input
              </Button>
            )}
          </div>
        </>
      )}
      {d.kind === "http" && (
        <div className="space-y-1">
          <label htmlFor="vault-command-fields">JSON fields (optional)</label>
          <Input
            id="vault-command-fields"
            aria-describedby="vault-command-fields-hint"
            value={d.fields}
            onChange={(event) => set({ fields: event.target.value })}
            maxLength={400}
            autoComplete="off"
            placeholder="status, version"
          />
          <span id="vault-command-fields-hint" className="block text-xs text-muted-foreground">
            Leave blank for HTTP status only. Choose up to eight safe fields to share with the chat.
          </span>
        </div>
      )}
    </>
  );
}
