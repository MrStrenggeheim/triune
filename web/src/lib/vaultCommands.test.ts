import { beforeEach, expect, it, vi } from "vitest";
import { Vault, type VaultEntry } from "./vault";
import {
  changeVaultCommand,
  commandProblem,
  commandDestination,
  listVaultCommands,
  type VaultCommand,
  type VaultOperation,
} from "./vaultCommands";

const fetchCommand = vi.hoisted(() => vi.fn());
vi.mock("./identity", () => ({ authenticatedFetch: fetchCommand }));
const item: VaultEntry = {
  id: "item",
  kind: "apiKey",
  name: "Private item",
  secret: "synthetic-private-value",
  url: "",
  username: "",
  updatedAt: 10,
  notes: "private note",
  usage: [],
};
const op: VaultOperation = {
  kind: "https_get",
  target: "https://service.test/health",
  auth: "bearer",
  fields: ["state"],
};
const scope = { mode: "ask", target_id: null } as const;
const command: VaultCommand = {
  id: "cmd",
  item_id: item.id,
  title: "Status",
  operation: op,
  ...scope,
  version: "one",
  usage: [],
};
const binding = { binding: "fixture", revision: 4 };
const vault = Object.assign(Object.create(Vault.prototype), {
  verify: vi.fn(),
  loginBinding: () => binding,
}) as Vault;
Object.defineProperty(vault, "locked", { value: false });

beforeEach(() => {
  fetchCommand.mockReset().mockImplementation(async () => Response.json({ ok: true }));
  vi.mocked(vault.verify).mockReset();
});

it.each([
  "http://example.test",
  "https://user@example.test/",
  "https://service.test/x?arg=a",
  "https://internal.local",
  "https://example.test/a/../x",
  "https://example.test:8443/",
])("rejects ambiguous targets before confirmation %s", (target) => {
  expect(commandProblem(item, "Status", { ...op, target })).toBeTruthy();
});

it("restricts the fields and maps GitHub branches to a single destination", () => {
  expect(commandProblem(item, "Status", op)).toBeNull();
  for (const fields of [["password"], ["state", "state"], ["a.b"]]) {
    expect(commandProblem(item, "Status", { ...op, fields })).toBeTruthy();
  }
  const branches = { ...op, kind: "github_branches", target: "demo/project", fields: [] } as const;
  expect(commandDestination({ ...branches, fields: [] })).toBe(
    "https://api.github.com/repos/demo/project/branches?per_page=30",
  );
});

it("releases the selected item only on verified creation, without names or notes", async () => {
  const signal = new AbortController().signal;
  await changeVaultCommand(
    vault,
    "test unlock",
    { kind: "create", item, operation: op, title: "Status", scope },
    signal,
  );
  expect(vault.verify).toHaveBeenCalledWith("test unlock");
  expect(fetchCommand).toHaveBeenCalledOnce();
  const [url, init] = fetchCommand.mock.calls[0];
  expect(url).toBe("/v1/vault/commands");
  expect(init.method).toBe("POST");
  expect(JSON.parse(init.body)).toEqual({
    ...binding,
    ...scope,
    item_id: item.id,
    title: "Status",
    operation: op,
    secret: item.secret,
  });
});

it("doesn’t submit a credential when verification fails or the dialog closes", async () => {
  const control = new AbortController();
  const change = { kind: "create" as const, item, operation: op, title: "Status", scope };
  vi.mocked(vault.verify).mockRejectedValueOnce(new Error("rejected"));
  await expect(changeVaultCommand(vault, "wrong", change, control.signal)).rejects.toThrow();
  control.abort();
  await expect(changeVaultCommand(vault, "test unlock", change, control.signal)).rejects.toThrow();
  expect(fetchCommand).not.toHaveBeenCalled();
});

it("never resends the credential during updates, approval or revocation", async () => {
  const signal = new AbortController().signal;
  await changeVaultCommand(
    vault,
    "test unlock",
    { kind: "edit", command, scope: { mode: "session", target_id: "chat" } },
    signal,
  );
  await changeVaultCommand(
    vault,
    "test unlock",
    {
      kind: "decide",
      request: {
        id: "request",
        command_id: "cmd",
        session_id: "chat",
        expires_at: 100,
        status: "pending",
      },
      approved: true,
    },
    signal,
  );
  await changeVaultCommand(vault, "test unlock", { kind: "revoke", command }, signal);
  expect(
    fetchCommand.mock.calls.map(([url, init]) => [url, init.method, JSON.parse(init.body)]),
  ).toEqual([
    [
      "/v1/vault/commands/cmd",
      "PUT",
      { ...binding, mode: "session", target_id: "chat", version: "one" },
    ],
    ["/v1/vault/commands/requests/request", "POST", { ...binding, approved: true }],
    ["/v1/vault/commands/cmd", "DELETE", { ...binding, version: "one" }],
  ]);
});

it("retains only public metadata from catalog responses", async () => {
  fetchCommand.mockResolvedValueOnce(
    Response.json({ available: true, commands: [{ ...command, secret: item.secret }] }),
  );
  const catalog = await listVaultCommands(new AbortController().signal);
  expect(catalog.commands).toEqual([command]);
});
