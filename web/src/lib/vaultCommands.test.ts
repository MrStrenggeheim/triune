// Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
import { beforeEach, expect, it, vi } from "vitest";
import {
  commandOutput,
  decideVaultRequest,
  listVaultRequests,
  type VaultApproval,
} from "./vaultCommands";

const fetchRequest = vi.hoisted(() => vi.fn());
vi.mock("./identity", () => ({ authenticatedFetch: fetchRequest }));

const url = "https://service.test/health";
const key = { id: "key", kind: "apiKey", name: "Service", username: "" } as const;
const request: VaultApproval = {
  id: "request",
  session_id: "chat",
  expires_at: Date.now() / 1000 + 300,
  url,
  operation: { kind: "https_get", auth: "bearer", target: url, fields: ["state"] },
  items: [key],
};
const signal = new AbortController().signal;

beforeEach(() => {
  fetchRequest.mockReset().mockImplementation(async () => Response.json({ ok: true }));
});

it("limits pending items to this chat, destination and auth type and strips extra metadata", async () => {
  fetchRequest.mockResolvedValueOnce(
    Response.json({
      requests: [
        { ...request, session_id: "other" },
        { ...request, expires_at: 1 },
        { ...request, url: "https://different.test/" },
        {
          ...request,
          items: [
            { ...key, kind: "login" },
            { ...key, secret: "hidden" },
          ],
        },
      ],
    }),
  );
  expect(await listVaultRequests("chat", signal)).toEqual([request]);
  expect(fetchRequest).toHaveBeenCalledWith("/v1/sessions/chat/vault-requests", {
    cache: "no-store",
    redirect: "error",
    signal,
  });
  expect(commandOutput(request.operation)).toContain("state");
});

it("sends only the selected ID on approval and no item on denial", async () => {
  await decideVaultRequest(request, key.id, signal);
  await decideVaultRequest({ ...request, items: [] }, null, signal);
  expect(
    fetchRequest.mock.calls.map(([path, init]) => [path, init.method, JSON.parse(init.body)]),
  ).toEqual([
    ["/v1/sessions/chat/vault-requests/request", "POST", { approved: true, item_id: key.id }],
    ["/v1/sessions/chat/vault-requests/request", "POST", { approved: false }],
  ]);
});

it("refuses expired, cancelled or nonmatching approvals before transport", async () => {
  await expect(decideVaultRequest({ ...request, expires_at: 1 }, key.id, signal)).rejects.toThrow();
  await expect(decideVaultRequest(request, "other", signal)).rejects.toThrow();
  await expect(decideVaultRequest(request, key.id, AbortSignal.abort())).rejects.toThrow();
  expect(fetchRequest).not.toHaveBeenCalled();
});

it("handles GitHub branch queries only at the API endpoint", async () => {
  const operation = { kind: "github_branches", auth: "bearer", target: "demo/project", fields: [] };
  const branchUrl = "https://api.github.com/repos/demo/project/branches?per_page=30";
  fetchRequest.mockResolvedValueOnce(
    Response.json({
      requests: [
        { ...request, operation, url: branchUrl },
        { ...request, operation, url: branchUrl.replace("api.", "") },
      ],
    }),
  );
  expect(await listVaultRequests("chat", signal)).toEqual([
    { ...request, operation, url: branchUrl },
  ]);
});
