// Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
import { z } from "zod";
import { authenticatedFetch } from "./identity";
import type { Vault, VaultEntry } from "./vault";
import { vaultWebsite } from "./vaultWebsite";

const endpoint = "/v1/vault/commands";
const id = z.string().regex(/^[A-Za-z0-9_-]+$/);
const target = z.object({ id: z.string(), title: z.string() });
const operationSchema = z.object({
  kind: z.enum(["https_get", "github_repo", "github_branches", "git_ls_remote"]),
  target: z.string(),
  auth: z.enum(["bearer", "basic"]),
  fields: z.array(z.string()).default([]),
});
const command = z.object({
  id,
  title: z.string(),
  item_id: id,
  operation: operationSchema,
  mode: z.enum(["ask", "session", "schedule"]),
  target_id: z.string().nullable(),
  version: z.string(),
  usage: z.array(z.object({ at: z.number(), session_id: z.string(), succeeded: z.boolean() })),
});
const approval = z.object({
  id,
  command_id: id,
  session_id: z.string(),
  expires_at: z.number(),
  status: z.enum(["pending", "approved", "denied"]),
});
const catalog = z.object({
  available: z.boolean(),
  commands: z.array(command).default([]),
  requests: z.array(approval).default([]),
  sessions: z.array(target).default([]),
  schedules: z.array(target).default([]),
});

export type VaultCommand = z.infer<typeof command>;
export type VaultOperation = z.infer<typeof operationSchema>;
export type VaultCommands = z.infer<typeof catalog>;
export type VaultApproval = z.infer<typeof approval>;
export type CommandScope = Pick<VaultCommand, "mode" | "target_id">;
export type CommandChange =
  | {
      kind: "create";
      item: VaultEntry;
      title: string;
      operation: VaultOperation;
      scope: CommandScope;
    }
  | { kind: "edit"; command: VaultCommand; scope: CommandScope }
  | { kind: "revoke"; command: VaultCommand }
  | { kind: "decide"; request: VaultApproval; approved: boolean };

export const operationLabels = {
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
  if (op.kind === "https_get") return ["HTTP status", ...op.fields].join(" · ");
  if (op.kind === "github_repo")
    return "Visibility, archive status, default branch, star, fork and open issue counts";
  return "Up to 30 branch names and commit IDs";
}

const repo = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9_][A-Za-z0-9_.-]{0,99}$/;
const sensitive =
  /password|passwd|passphrase|secret|credential|token|key|cookie|authorization|signature|session|bearer|private/i;

export function commandProblem(item: VaultEntry, title: string, op: VaultOperation) {
  if (!title.trim()) return "Name this command so your agent can find it.";
  if (
    title.includes(item.secret) ||
    commandDestination(op).includes(item.secret) ||
    op.fields.some((name) => name.includes(item.secret))
  ) {
    return "Keep the credential out of the command name, destination and field names.";
  }
  if (op.auth === "basic" && (!item.username.trim() || item.username.includes(":")))
    return "Use a login with a username that contains no colon.";
  if (op.auth === "bearer" && !/^[a-zA-Z0-9._~+/-]+=*$/.test(item.secret))
    return "This command requires a bearer token. Check the saved API key.";
  if (op.kind === "github_repo" || op.kind === "github_branches") {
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
  } else if (change.kind === "decide") {
    path += "/requests/" + encodeURIComponent(change.request.id);
    body = { ...binding, approved: change.approved };
  } else {
    path += "/" + encodeURIComponent(change.command.id);
    method = change.kind === "edit" ? "PUT" : "DELETE";
    body = {
      ...binding,
      version: change.command.version,
      ...(change.kind === "edit" ? change.scope : {}),
    };
  }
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
