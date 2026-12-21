// Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
import { webcrypto } from "node:crypto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  createVault,
  unlockVault,
  vaultStatus,
  restoreVault,
  VaultError,
  type VaultDraft,
} from "./vault";

const fetchVault = vi.hoisted(() => vi.fn());

it("replaces only after authenticating the current vault and backup, keeping the current password", async () => {
  sync = "ready";
  const vault = await createVault(pass);
  expect(JSON.parse(fetchVault.mock.calls.at(-1)![1].body).copies).toEqual([]);
  await vault.save(item);
  const backup = vault.backup();
  await vault.changePassword(pass, next);
  await vault.remove(vault.entries()[0].id);
  const before = vault.backup();
  await expect(vault.replaceFromBackup(backup, pass, pass)).rejects.toMatchObject({
    code: "invalid",
  });
  await expect(vault.replaceFromBackup(backup, next, next)).rejects.toMatchObject({
    code: "invalid",
  });
  expect(vault.backup()).toBe(before);
  await vault.replaceFromBackup(backup, pass, next);
  expect(JSON.parse(fetchVault.mock.calls.at(-1)![1].body).copies).toEqual([
    expect.objectContaining({ origin: item.url, secret: item.secret }),
  ]);
  expect((await unlockVault(next)).entries()[0]).toMatchObject(item);
  await expect(unlockVault(pass)).rejects.toMatchObject({ code: "invalid" });
}, 15000);
vi.mock("./identity", () => ({
  authenticatedFetch: fetchVault,
  getCurrentUserId: () => "owner",
  subscribeIdentity: vi.fn(),
}));
const pass = "synthetic 🧪 map orchard";
const next = "other 🪴 testing vault";
const item: VaultDraft = {
  kind: "login",
  name: "Private title",
  username: "synthetic person",
  url: "https://example.test",
  notes: "synthetic notes",
  secret: "synthetic credential",
};
const empty = (scope = "a") => ({
  scope: scope.repeat(64),
  binding: "b".repeat(64),
  revision: 0,
  envelope: null as unknown,
});
let server = empty();
let sync: string | undefined;
beforeEach(() => {
  vi.stubGlobal("crypto", webcrypto);
  server = empty();
  sync = undefined;
  fetchVault.mockReset().mockImplementation(async (url: string, init: RequestInit) => {
    if (url === "/v1/vault/sync") {
      expect(init.method).toBe("POST");
      sync = "ready";
      return Response.json({ revision: server.revision });
    }
    expect(url).toBe("/v1/vault");
    expect(init.cache).toBe("no-store");
    if (init.method === "PUT") {
      const body = JSON.parse(String(init.body));
      if (
        body.expected_revision !== server.revision ||
        body.scope !== server.scope ||
        body.binding !== server.binding
      ) {
        return new Response("sensitive diagnostic", { status: 409 });
      }
      server = { ...server, revision: server.revision + 1, envelope: body.envelope };
      return Response.json({ revision: server.revision });
    }
    return Response.json(server, { headers: sync ? { "X-Triune-Vault-Sync": sync } : {} });
  });
});
afterEach(() => vi.unstubAllGlobals());

it("keeps private fields local without a sync header and locks access", async () => {
  expect(await vaultStatus()).toEqual({ exists: false, sync: "disabled" });
  const vault = await createVault(pass);
  await vault.save(item);
  const [original] = vault.entries();
  const lastWrite = () => JSON.parse(fetchVault.mock.calls.at(-1)![1].body);
  expect(lastWrite().copies).toBeUndefined();
  await vault.save({ ...item, secret: "replacement synthetic" }, original.id);
  expect(lastWrite().copies).toBeUndefined();
  await vault.recordUse(original.id, "copy");
  expect(lastWrite().copies).toBeUndefined();
  await vault.recordUse(original.id, "reveal");
  await vault.recordUse(original.id, "signIn");
  expect(vault.loginBinding()).toEqual({ binding: server.binding, revision: server.revision });
  const backup = vault.backup();
  const writes = fetchVault.mock.calls
    .filter(([, init]) => init.method === "PUT")
    .map(([, init]) => init.body);
  expect(new Set(writes.map((raw) => JSON.parse(raw).envelope.iv)).size).toBe(writes.length);
  for (const text of [pass, ...Object.values(item), "replacement synthetic", "reveal", "signIn"]) {
    expect([backup, ...writes].join("")).not.toContain(text);
  }
  vault.lock();
  expect(() => vault.entries()).toThrow(VaultError);
  expect(() => vault.backup()).toThrow(VaultError);
  expect(() => vault.loginBinding()).toThrow(VaultError);
  await expect(vault.save(item)).rejects.toMatchObject({ code: "locked" });
  const unlocked = await unlockVault(pass);
  const [restored] = unlocked.entries();
  expect(restored.secret).toBe("replacement synthetic");
  expect(restored.usage.map((use) => use.action)).toEqual(["signIn", "reveal", "copy", "edit"]);
  expect(restored.usage[0].site).toBe(item.url);
  expect(JSON.stringify(restored)).not.toContain(item.secret);
  await unlocked.remove(restored.id);
  expect(lastWrite().copies).toBeUndefined();
  expect((await unlockVault(pass)).entries()).toEqual([]);
});

it("requires the password, detects tampering, rotates keys and restores only to a new vault", async () => {
  await expect(createVault("1234567890123🌍")).rejects.toMatchObject({ code: "invalid" });
  const vault = await createVault(pass);
  await vault.save({ ...item, kind: "apiKey" });
  await expect(vault.recordUse(vault.entries()[0].id, "signIn")).rejects.toMatchObject({
    code: "rejected",
  });
  const backup = vault.backup();
  await expect(vault.verify(next)).rejects.toMatchObject({ code: "invalid" });
  await vault.changePassword(pass, next);
  await expect(unlockVault(pass)).rejects.toMatchObject({ code: "invalid" });
  expect((await unlockVault(next)).entries()[0].secret).toBe(item.secret);
  await expect(restoreVault(backup, pass)).rejects.toMatchObject({ code: "conflict" });
  server = empty("f");
  const corrupted = JSON.parse(backup);
  corrupted.revision++;
  await expect(restoreVault(JSON.stringify(corrupted), pass)).rejects.toMatchObject({
    code: "invalid",
  });
  await expect(restoreVault(" ".repeat(6 * 1024 * 1024 + 1), pass)).rejects.toMatchObject({
    code: "invalid",
  });
  expect(server.envelope).toBeNull();
  const imported = await restoreVault(backup, pass);
  expect(imported.entries()[0]).toMatchObject({ ...item, kind: "apiKey" });
  expect(JSON.parse(imported.backup()).envelope.salt).not.toEqual(JSON.parse(backup).envelope.salt);
}, 15000);

it("rejects stale edits and never repopulates a vault locked during encryption", async () => {
  const first = await createVault(pass);
  const stale = await unlockVault(pass);
  await first.save(item);
  await expect(stale.save({ ...item, name: "other" })).rejects.toMatchObject({ code: "conflict" });
  expect(stale.locked).toBe(true);
  const saving = first.save(item);
  first.lock();
  await expect(saving).rejects.toMatchObject({ code: "locked" });
  const current = await unlockVault(pass);
  expect(current.entries()).toHaveLength(1);
  server.binding = "c".repeat(64);
  await expect(current.verify(pass)).rejects.toMatchObject({ code: "conflict" });
  expect(current.locked).toBe(true);
});

it("only syncs legacy items after explicit consent, preserving unchanged copies", async () => {
  const local = await createVault(pass);
  await local.save({ ...item, url: "https://example.test/work" });
  await local.save({ ...item, url: "" });
  const [login] = local.entries();
  sync = "required";
  expect(await vaultStatus()).toEqual({ exists: true, sync });
  const manual = await unlockVault(pass);
  await manual.recordUse(login.id, "copy");
  const lastWrite = () => JSON.parse(fetchVault.mock.calls.at(-1)![1].body);
  expect(lastWrite().copies).toBeUndefined();
  await expect(unlockVault(next, true)).rejects.toMatchObject({ code: "invalid" });
  expect(fetchVault.mock.calls.some(([url]) => url.endsWith("/sync"))).toBe(false);
  const vault = await unlockVault(pass, true);
  expect(lastWrite()).toEqual({
    scope: server.scope,
    binding: server.binding,
    expected_revision: server.revision,
    copies: [
      {
        id: login.id,
        kind: item.kind,
        name: item.name,
        username: item.username,
        secret: item.secret,
        origin: item.url,
      },
    ],
  });
  await unlockVault(pass, true);
  expect(fetchVault.mock.calls.filter(([url]) => url.endsWith("/sync"))).toHaveLength(1);
  const preserve = { id: login.id, preserve: true };
  await vault.recordUse(login.id, "copy");
  expect(lastWrite().copies).toEqual([preserve]);
  await vault.recordUse(login.id, "reveal");
  expect(lastWrite().copies).toEqual([preserve]);
  await vault.recordUse(login.id, "signIn");
  expect(lastWrite().copies).toEqual([preserve]);
  await vault.save({ ...item, kind: "apiKey", username: "", secret: "other" });
  const key = vault.entries().at(-1)!;
  expect(lastWrite().copies).toEqual([
    preserve,
    expect.objectContaining({ id: key.id, secret: "other" }),
  ]);
  await vault.save({ ...item, name: "Changed" }, login.id);
  expect(lastWrite().copies).toEqual([
    expect.objectContaining({ id: login.id, name: "Changed" }),
    { id: key.id, preserve: true },
  ]);
  await vault.remove(login.id);
  expect(lastWrite().copies).toEqual([{ id: key.id, preserve: true }]);
  await vault.changePassword(pass, next);
  expect(lastWrite().copies).toEqual([{ id: key.id, preserve: true }]);
}, 15000);

it("does not unlock across a transport interruption", async () => {
  await createVault(pass);
  const pending = unlockVault(pass);
  window.dispatchEvent(new Event("offline"));
  await expect(pending).rejects.toMatchObject({ code: "locked" });
});

it.each(["disabled", "unknown"])("omits credentials when sync is %s", async (state) => {
  sync = state;
  const vault = await createVault(pass);
  await vault.save(item);
  expect(JSON.parse(fetchVault.mock.calls.at(-1)![1].body).copies).toBeUndefined();
});

it("ignores a ready flag over non-loopback HTTP", async () => {
  sync = "ready";
  vi.stubGlobal("location", new URL("http://insecure.example.test"));
  const vault = await createVault(pass);
  await vault.save(item);
  expect(JSON.parse(fetchVault.mock.calls.at(-1)![1].body).copies).toBeUndefined();
});

it("stops a save when server support disappears after unlock", async () => {
  sync = "ready";
  const vault = await createVault(pass);
  sync = undefined;
  fetchVault.mockClear();
  await expect(vault.save(item)).rejects.toMatchObject({ code: "conflict" });
  expect(vault.locked).toBe(true);
  expect(fetchVault.mock.calls.some(([, init]) => init.method === "PUT")).toBe(false);
});
