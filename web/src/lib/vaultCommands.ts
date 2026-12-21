// Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
import { z } from "zod";
import { authenticatedFetch } from "./identity";
import { vaultWebsite } from "./vaultWebsite";

const id = z.string().regex(/^[A-Za-z0-9_-]+$/);
const operation = z.object({
  kind: z.enum(["https_get", "github_repo", "github_branches", "git_ls_remote", "http"]),
  target: z.string(),
  auth: z.enum(["bearer", "basic"]).default("bearer"),
  fields: z.array(z.string()).default([]),
  method: z.enum(["GET", "POST", "PUT", "PATCH", "DELETE"]).nullish(),
  body: z.record(z.string(), z.unknown()).nullish(),
});
const item = z.object({
  id,
  name: z.string(),
  kind: z.enum(["login", "apiKey"]),
  username: z.string(),
});
const approval = z.object({
  id,
  session_id: id,
  expires_at: z.number(),
  operation,
  url: z.string(),
  item_hint: z.string().nullish(),
  items: z.array(item),
});
export type VaultApproval = z.infer<typeof approval>;
type VaultOperation = VaultApproval["operation"];

export function commandOutput(op: VaultOperation) {
  if (op.kind === "https_get" || op.kind === "http")
    return ["HTTP status", ...op.fields].join(" · ");
  if (op.kind === "github_repo")
    return "Visibility, archive status, default branch, star, fork and open issue counts";
  return "Up to 30 branch names and commit IDs";
}

function validDestination({ url, operation: op }: VaultApproval) {
  if (op.kind === "github_repo" || op.kind === "github_branches") {
    const suffix = op.kind === "github_branches" ? "/branches?per_page=30" : "";
    return op.auth === "bearer" && url === `https://api.github.com/repos/${op.target}${suffix}`;
  }
  return url === op.target && !!vaultWebsite(url) && (op.kind !== "http" || !!op.method);
}

function endpoint(sessionId: string) {
  return `/v1/sessions/${id.parse(sessionId)}/vault-requests`;
}

export async function listVaultRequests(sessionId: string, signal: AbortSignal) {
  const response = await authenticatedFetch(endpoint(sessionId), {
    cache: "no-store",
    redirect: "error",
    signal,
  });
  if ([401, 403, 404].includes(response.status)) return null;
  if (!response.ok) throw new Error("Couldn’t load Vault requests.");
  const { requests } = z.object({ requests: z.array(approval) }).parse(await response.json());
  return requests
    .filter(
      (request) =>
        request.session_id === sessionId &&
        request.expires_at * 1000 > Date.now() &&
        validDestination(request),
    )
    .map((request) => ({
      ...request,
      items: request.items.filter(
        (entry) => entry.kind === (request.operation.auth === "basic" ? "login" : "apiKey"),
      ),
    }));
}

export async function decideVaultRequest(
  request: VaultApproval,
  itemId: string | null,
  signal: AbortSignal,
) {
  if (
    Date.now() >= request.expires_at * 1000 ||
    signal.aborted ||
    document.hidden ||
    (itemId !== null &&
      (!validDestination(request) || !request.items.some((entry) => entry.id === itemId)))
  )
    throw new Error("Request no longer available.");
  const response = await authenticatedFetch(
    endpoint(request.session_id) + "/" + id.parse(request.id),
    {
      method: "POST",
      cache: "no-store",
      redirect: "error",
      signal,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(
        itemId === null ? { approved: false } : { approved: true, item_id: itemId },
      ),
    },
  );
  if (!response.ok || (await response.json()).ok !== true)
    throw new Error("Couldn’t submit the decision.");
}
