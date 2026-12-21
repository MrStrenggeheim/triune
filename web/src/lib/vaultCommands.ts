// Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
import { z } from "zod";
import { authenticatedFetch } from "./identity";
import type { Vault, VaultEntry } from "./vault";
import { vaultWebsite } from "./vaultWebsite";

const endpoint = "/v1/vault/commands";
const id = z.string().regex(/^[A-Za-z0-9_-]+$/);
const target = z.object({ id: z.string(), title: z.string() });
const argumentValue = z.union([z.string(), z.number(), z.boolean()]);
const parameter = z.object({
  type: z.enum(["slug", "repository", "integer", "choice", "boolean", "text"]),
  choices: z.array(z.string()).optional(),
});
const cliAction = z.object({
  id: z.string(),
  title: z.string(),
  version: z.string(),
  program: z.string(),
  argv: z.array(z.string()),
  host: z.string(),
  credential: z.string(),
  risk: z.enum(["read", "write", "payment", "unknown"]),
  parameters: z.array(parameter.extend({ name: z.string() })),
  fields: z.array(z.string()),
});
const operationSchema = z.object({
  kind: z.enum(["https_get", "github_repo", "github_branches", "git_ls_remote", "http", "cli"]),
  target: z.string(),
  auth: z.enum(["bearer", "basic"]),
  fields: z.array(z.string()).default([]),
  method: z.enum(["GET", "POST", "PUT", "PATCH", "DELETE"]).optional(),
  body: z.record(z.string(), z.unknown()).nullable().optional(),
  parameters: z.record(z.string(), parameter).optional(),
  arguments: z.record(z.string(), argumentValue).optional(),
  definition: z.string().optional(),
});
const command = z.object({
  id,
  title: z.string(),
  item_id: id,
  operation: operationSchema,
  mode: z.enum(["auto", "ask", "session", "schedule"]),
  allow_exact_write: z.boolean().optional(),
  category: z.enum(["read", "write", "payment", "unknown"]).optional(),
  target_id: z.string().nullable(),
  version: z.string(),
  usage: z.array(
    z.object({
      at: z.number(),
      session_id: z.string(),
      succeeded: z.boolean(),
      reason: z.string().optional(),
      category: z.string().optional(),
    }),
  ),
});
const approval = z.object({
  id,
  command_id: id,
  session_id: z.string(),
  expires_at: z.number(),
  status: z.enum(["pending", "approved", "denied"]),
  reason: z.string().optional(),
  category: z.enum(["read", "write", "payment", "unknown"]).optional(),
  arguments: z.record(z.string(), argumentValue).optional(),
  operation: operationSchema.optional(),
  agent_id: z.string().nullable().optional(),
  host_id: z.string().nullable().optional(),
});
const catalog = z.object({
  available: z.boolean(),
  commands: z.array(command).default([]),
  requests: z.array(approval).default([]),
  sessions: z.array(target).default([]),
  schedules: z.array(target).default([]),
  cli: z.array(cliAction).default([]),
});

export type VaultCli = z.infer<typeof cliAction>;
export type VaultParameter = z.infer<typeof parameter>;
export type VaultCommand = z.infer<typeof command>;
export type VaultOperation = z.infer<typeof operationSchema>;
export type VaultCommands = z.infer<typeof catalog>;
export type VaultApproval = z.infer<typeof approval>;
export type CommandScope = Pick<VaultCommand, "mode" | "target_id" | "allow_exact_write">;
export type CommandChange =
  | {
      kind: "create";
      item: VaultEntry;
      title: string;
      operation: VaultOperation;
      scope: CommandScope;
    }
  | { kind: "edit"; command: VaultCommand; scope: CommandScope }
  | { kind: "revoke"; command: VaultCommand };

export const operationLabels = {
  http: "HTTP request",
  cli: "Connected CLI",
  https_get: "Read an HTTPS endpoint",
  github_repo: "Read a GitHub repository summary",
  github_branches: "List GitHub branches",
  git_ls_remote: "List remote Git branches",
};

export function commandDestination(op: VaultOperation) {
  if (op.kind === "github_repo") return `https://api.github.com/repos/${op.target}`;
  if (op.kind === "github_branches")
    return `https://api.github.com/repos/${op.target}/branches?per_page=30`;
  return op.target;
}

export function commandOutput(op: VaultOperation) {
  if (op.kind === "cli") return ["Status", ...op.fields].join(" · ");
  if (op.kind === "https_get" || op.kind === "http")
    return ["HTTP status", ...op.fields].join(" · ");
  if (op.kind === "github_repo")
    return "Visibility, archive status, default branch, star, fork and open issue counts";
  return "Up to 30 branch names and commit IDs";
}

const repo = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9_][A-Za-z0-9_.-]{0,99}$/;
const sensitive =
  /password|passwd|passphrase|secret|credential|token|key|cookie|authorization|signature|session|bearer|private/i;

export function cliDefinition(data: VaultCommands | undefined, operation: VaultOperation) {
  return data?.cli.find(
    (cli) => cli.id === operation.target && cli.version === operation.definition,
  );
}

export function exactWriteAllowed(op: VaultOperation, data?: VaultCommands) {
  if (Object.keys(op.parameters ?? {}).length) return false;
  if (op.kind === "cli") return cliDefinition(data, op)?.risk === "write";
  return false;
}

function containsSecret(value: unknown, secret: string): boolean {
  if (typeof value === "string") return value.includes(secret);
  if (!value || typeof value !== "object") return false;
  return Object.entries(value).some(
    ([name, child]) => name.includes(secret) || containsSecret(child, secret),
  );
}

export function commandProblem(item: VaultEntry, title: string, op: VaultOperation) {
  if (!title.trim()) return "Name this command so your agent can find it.";
  if (
    title.includes(item.secret) ||
    commandDestination(op).includes(item.secret) ||
    op.fields.some((name) => name.includes(item.secret)) ||
    containsSecret([op.arguments, op.body, op.parameters], item.secret)
  ) {
    return "Keep the credential out of the command name, destination and field names.";
  }
  if (op.auth === "basic" && (!item.username.trim() || item.username.includes(":")))
    return "Use a login with a username that contains no colon.";
  if (op.auth === "bearer" && !/^[a-zA-Z0-9._~+/-]+=*$/.test(item.secret))
    return "This command requires a bearer token. Check the saved API key.";
  if (op.kind === "cli") {
    if (!op.definition || !op.target || item.kind !== "apiKey")
      return "Select a connected CLI and API key.";
  } else if (op.kind === "github_repo" || op.kind === "github_branches") {
    if (item.kind !== "apiKey" || !repo.test(op.target) || op.target.includes(".."))
      return "Enter the GitHub owner and repository, for example octo/project.";
  } else {
    const url = vaultWebsite(op.target);
    if (
      !url ||
      op.target !== url.origin + (op.target === url.origin ? "" : url.pathname) ||
      !/^(?:\/[a-zA-Z0-9._~-]+)*\/?$/.test(url.pathname)
    ) {
      return "Enter a public HTTPS address with a simple path and no query or fragment.";
    }
    if (
      op.kind === "git_ls_remote" &&
      (!url.pathname.endsWith(".git") ||
        !repo.test(url.pathname.slice(1, -4)) ||
        url.pathname.includes(".."))
    )
      return "Use an HTTPS Git address ending in /owner/repository.git.";
  }
  if (
    op.fields.length > 8 ||
    new Set(op.fields).size !== op.fields.length ||
    op.fields.some((name) => !/^[a-zA-Z_][a-zA-Z0-9_]{0,47}$/.test(name) || sensitive.test(name))
  ) {
    return "Choose up to eight distinct, non-sensitive top-level JSON field names.";
  }
  return null;
}

export async function listVaultCommands(signal: AbortSignal): Promise<VaultCommands> {
  const response = await authenticatedFetch(endpoint, {
    cache: "no-store",
    redirect: "error",
    signal,
  });
  if (response.status === 403 || response.status === 404)
    return catalog.parse({ available: false });
  if (!response.ok) throw new Error("Couldn’t load command access.");
  return catalog.parse(await response.json());
}

/** Pass the credential once for creation. No secret is retained in a mutation cache. */
export async function changeVaultCommand(
  vault: Vault,
  passphrase: string,
  change: CommandChange,
  signal: AbortSignal,
) {
  await vault.verify(passphrase);
  if (signal.aborted || vault.locked || document.hidden)
    throw new Error("Vault is no longer active.");
  const binding = vault.loginBinding();
  let path = endpoint;
  let method = "POST";
  let body: object;
  if (change.kind === "create") {
    const { item, operation, scope, title } = change;
    body = {
      ...binding,
      ...scope,
      item_id: item.id,
      title,
      operation,
      secret: item.secret,
      ...(operation.auth === "basic" ? { username: item.username } : {}),
    };
  } else {
    path += "/" + encodeURIComponent(change.command.id);
    method = change.kind === "edit" ? "PUT" : "DELETE";
    body = {
      ...binding,
      version: change.command.version,
      ...(change.kind === "edit" ? change.scope : {}),
    };
  }
  await send(path, method, body, signal);
}

export async function decideVaultRequest(
  vault: Vault,
  request: VaultApproval,
  approved: boolean,
  signal: AbortSignal,
) {
  if (
    request.status !== "pending" ||
    Date.now() >= request.expires_at * 1000 ||
    signal.aborted ||
    vault.locked ||
    document.hidden
  )
    throw new Error("Request no longer available.");
  await send(
    endpoint + "/requests/" + encodeURIComponent(request.id),
    "POST",
    {
      ...vault.loginBinding(),
      approved,
      session_id: request.session_id,
    },
    signal,
  );
}

async function send(path: string, method: string, body: object, signal: AbortSignal) {
  const response = await authenticatedFetch(path, {
    method,
    cache: "no-store",
    redirect: "error",
    signal,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!response.ok || (await response.json()).ok !== true)
    throw new Error("Couldn’t update command access.");
}
