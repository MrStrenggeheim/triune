// Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
import { z } from "zod";
import { authenticatedFetch } from "./identity";
import { vaultWebsite } from "./vaultWebsite";

const errors = {
  unavailable: "Vault storage is unavailable. Check your connection and account.",
  conflict: "This vault changed elsewhere. Unlock it again to see the latest version.",
  locked: "This vault is locked. Unlock it again.",
  invalid: "Check your password or encrypted backup and try again.",
  rejected: "Check the item fields and vault size limits.",
  busy: "Another vault change is in progress. Try again shortly.",
};

export class VaultError extends Error {
  readonly code: keyof typeof errors;
  constructor(code: keyof typeof errors, message = errors[code]) {
    super(message);
    this.name = "VaultError";
    this.code = code;
  }
}

const secret = z.string().min(1).max(16_384);
const usageAction = z.enum(["reveal", "copy", "edit", "signIn"]);
const timestamp = z.int().nonnegative();
const draft = z.strictObject({
  kind: z.enum(["login", "apiKey"]),
  name: z.string().trim().min(1).max(256),
  username: z.string().max(512),
  url: z.string().max(2048),
  notes: z.string().max(8192),
  secret,
});
const entry = draft.extend({
  id: z.uuid(),
  updatedAt: timestamp,
  usage: z
    .array(
      z.strictObject({ action: usageAction, at: timestamp, site: z.string().max(2048).optional() }),
    )
    .max(20),
});
const contents = z
  .array(entry)
  .max(1000)
  .refine((rows) => new Set(rows.map((row) => row.id)).size === rows.length);
export type VaultEntry = z.infer<typeof entry>;
export type VaultDraft = z.infer<typeof draft>;

const MAX_FILE = 6 * 1024 * 1024;
const MAX_ENCRYPTED = 4 * 1024 * 1024;
const snapshot = z
  .strictObject({
    scope: z.string().regex(/^[0-9a-f]{64}$/),
    binding: z.string().regex(/^[0-9a-f]{64}$/),
    revision: z.int().nonnegative(),
    envelope: z
      .strictObject({
        version: z.literal(1),
        salt: z.string().length(24),
        iv: z.string().length(16),
        ciphertext: z.string().min(24).max(MAX_FILE),
      })
      .nullable(),
  })
  .refine((value) => (value.revision === 0) === (value.envelope === null));
type Snapshot = z.infer<typeof snapshot>;

function encode(bytes: Uint8Array): string {
  let raw = "";
  for (let i = 0; i < bytes.length; i += 8192) {
    raw += String.fromCharCode(...bytes.subarray(i, i + 8192));
  }
  return btoa(raw);
}

function decode(text: string, length?: number) {
  const raw = atob(text);
  if (
    (length !== undefined && raw.length !== length) ||
    raw.length > MAX_ENCRYPTED ||
    btoa(raw) !== text
  ) {
    throw new VaultError("invalid");
  }
  const bytes = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
  return bytes;
}

function requireCrypto() {
  if (!globalThis.crypto?.subtle) {
    throw new VaultError("unavailable", "Open Triune over HTTPS to use the vault.");
  }
}

const encoder = new TextEncoder();
// Envelope version 1 fixes these parameters. Backups cannot supply a weaker KDF.
async function derive(passphrase: string, salt: string) {
  requireCrypto();
  const size = Array.from(passphrase).length;
  if (size < 15 || size > 1024) {
    throw new VaultError("invalid", "Use a vault password of 15 to 1,024 characters.");
  }
  const bytes = encoder.encode(passphrase);
  try {
    const material = await crypto.subtle.importKey("raw", bytes, "PBKDF2", false, ["deriveKey"]);
    return await crypto.subtle.deriveKey(
      { name: "PBKDF2", hash: "SHA-256", salt: decode(salt, 16), iterations: 600_000 },
      material,
      { name: "AES-GCM", length: 256 },
      false,
      ["encrypt", "decrypt"],
    );
  } finally {
    bytes.fill(0);
  }
}

function parameters(scope: string, revision: number, iv: string) {
  return {
    name: "AES-GCM",
    iv: decode(iv, 12),
    tagLength: 128,
    additionalData: encoder.encode(`triune-vault:1:${scope}:${revision}`),
  };
}

async function open(record: Snapshot, passphrase: string) {
  const { envelope, scope, revision } = record;
  if (!envelope) throw new VaultError("invalid");
  try {
    const key = await derive(passphrase, envelope.salt);
    const bytes = new Uint8Array(
      await crypto.subtle.decrypt(
        parameters(scope, revision, envelope.iv),
        key,
        decode(envelope.ciphertext),
      ),
    );
    try {
      const rows = contents.parse(
        JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)),
      );
      return { key, rows };
    } finally {
      bytes.fill(0);
    }
  } catch (error) {
    if (error instanceof VaultError) throw error;
    throw new VaultError("invalid");
  }
}

async function seal(
  previous: Snapshot,
  rows: VaultEntry[],
  key: CryptoKey,
  salt: string,
): Promise<Snapshot> {
  const scope = previous.scope;
  const revision = previous.revision + 1;
  const iv = encode(crypto.getRandomValues(new Uint8Array(12)));
  const bytes = encoder.encode(JSON.stringify(rows));
  try {
    if (bytes.length + 16 > MAX_ENCRYPTED)
      throw new VaultError("rejected", "Vault is full. Remove items before saving.");
    const encrypted = await crypto.subtle.encrypt(parameters(scope, revision, iv), key, bytes);
    return {
      scope,
      binding: previous.binding,
      revision,
      envelope: { version: 1, salt, iv, ciphertext: encode(new Uint8Array(encrypted)) },
    };
  } finally {
    bytes.fill(0);
  }
}

async function request(init?: RequestInit): Promise<unknown> {
  try {
    const response = await authenticatedFetch("/v1/vault", {
      cache: "no-store",
      redirect: "error",
      ...init,
    });
    if (response.status === 409) throw new VaultError("conflict");
    if (!response.ok) throw new VaultError("unavailable");
    return await response.json();
  } catch (error) {
    if (error instanceof VaultError) throw error;
    throw new VaultError("unavailable");
  }
}

async function read(): Promise<Snapshot> {
  requireCrypto();
  const result = snapshot.safeParse(await request());
  if (!result.success) throw new VaultError("unavailable");
  return result.data;
}

async function write(next: Snapshot, invalidate: string[] = []) {
  const response = await request({
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      scope: next.scope,
      binding: next.binding,
      expected_revision: next.revision - 1,
      envelope: next.envelope,
      ...(invalidate.length ? { invalidate_items: invalidate } : {}),
    }),
  });
  if (!z.strictObject({ revision: z.literal(next.revision) }).safeParse(response).success)
    throw new VaultError("conflict");
}

export class Vault {
  #record: Snapshot;
  #key: CryptoKey | null;
  #rows: VaultEntry[];
  #writing = false;

  constructor(record: Snapshot, key: CryptoKey, rows: VaultEntry[]) {
    this.#record = record;
    this.#key = key;
    this.#rows = rows;
  }

  get locked() {
    return this.#key === null;
  }

  lock() {
    this.#key = null;
    this.#rows = [];
  }

  #requireKey() {
    if (!this.#key) throw new VaultError("locked");
    return this.#key;
  }

  entries(): VaultEntry[] {
    this.#requireKey();
    return structuredClone(this.#rows);
  }

  backup(): string {
    this.#requireKey();
    return JSON.stringify(this.#record);
  }

  loginBinding(): { binding: string; revision: number } {
    this.#requireKey();
    return { binding: this.#record.binding, revision: this.#record.revision };
  }

  async verify(passphrase: string): Promise<void> {
    this.#requireKey();
    const record = this.#record;
    try {
      const latest = await read();
      if (
        latest.scope !== record.scope ||
        latest.binding !== record.binding ||
        latest.revision !== record.revision ||
        latest.envelope?.ciphertext !== record.envelope?.ciphertext
      )
        throw new VaultError("conflict");
      await open(record, passphrase);
      this.#requireKey();
      if (record !== this.#record) throw new VaultError("conflict");
    } catch (error) {
      if (!(error instanceof VaultError) || error.code !== "invalid") this.lock();
      throw error;
    }
  }

  async #commit(rows: VaultEntry[], passphrase?: string, invalidate?: string[]) {
    const key = this.#requireKey();
    if (this.#writing) throw new VaultError("busy");
    this.#writing = true;
    try {
      const parsed = contents.safeParse(rows);
      if (!parsed.success) throw new VaultError("rejected");
      const salt =
        passphrase === undefined
          ? this.#record.envelope!.salt
          : encode(crypto.getRandomValues(new Uint8Array(16)));
      const nextKey = passphrase === undefined ? key : await derive(passphrase, salt);
      const next = await seal(this.#record, parsed.data, nextKey, salt);
      this.#requireKey();
      await write(next, invalidate);
      this.#requireKey();
      this.#record = next;
      this.#key = nextKey;
      this.#rows = parsed.data;
    } catch (error) {
      if (
        error instanceof VaultError &&
        (error.code === "conflict" || error.code === "unavailable")
      )
        this.lock();
      throw error;
    } finally {
      this.#writing = false;
    }
  }

  async changePassword(current: string, next: string): Promise<void> {
    const record = this.#record;
    await this.verify(current);
    if (record !== this.#record) throw new VaultError("conflict");
    await this.#commit(this.#rows, next);
  }

  async replaceFromBackup(
    backup: string,
    backupPassword: string,
    currentPassword: string,
  ): Promise<void> {
    const record = this.#record;
    await this.verify(currentPassword);
    const rows = await openBackup(backup, backupPassword);
    if (record !== this.#record) throw new VaultError("conflict");
    await this.#commit(
      rows,
      currentPassword,
      this.#rows.map((row) => row.id),
    );
  }

  async save(value: VaultDraft, id?: string): Promise<void> {
    const rows = this.entries();
    const parsed = draft.safeParse(value);
    if (!parsed.success) throw new VaultError("rejected");
    const index = rows.findIndex((row) => row.id === id);
    if (id !== undefined && index < 0) throw new VaultError("rejected");
    const prior = rows[index];
    const now = Date.now();
    rows[index >= 0 ? index : rows.length] = {
      ...parsed.data,
      id: id ?? crypto.randomUUID(),
      updatedAt: now,
      usage: prior ? [{ action: "edit" as const, at: now }, ...prior.usage].slice(0, 20) : [],
    };
    await this.#commit(rows, undefined, prior ? [prior.id] : []);
  }

  async remove(id: string): Promise<void> {
    const retained = this.entries().filter((row) => row.id !== id);
    if (retained.length === this.#rows.length) throw new VaultError("rejected");
    await this.#commit(retained, undefined, [id]);
  }

  async recordUse(id: string, action: "reveal" | "copy" | "signIn"): Promise<void> {
    const rows = this.entries();
    const row = rows.find((item) => item.id === id);
    if (!row) throw new VaultError("rejected");
    const websiteUse = action === "signIn";
    if (websiteUse && (row.kind !== "login" || !row.username.trim() || !vaultWebsite(row.url))) {
      throw new VaultError("rejected");
    }
    row.usage = [
      { action, at: Date.now(), ...(websiteUse ? { site: row.url } : {}) },
      ...row.usage,
    ].slice(0, 20);
    await this.#commit(rows);
  }
}

export async function hasVault() {
  return (await read()).envelope !== null;
}

export async function unlockVault(passphrase: string) {
  const record = await read();
  const { key, rows } = await open(record, passphrase);
  return new Vault(record, key, rows);
}

async function initialize(passphrase: string, rows: VaultEntry[]) {
  const record = await read();
  if (record.envelope) throw new VaultError("conflict");
  const salt = encode(crypto.getRandomValues(new Uint8Array(16)));
  const key = await derive(passphrase, salt);
  const next = await seal(record, rows, key, salt);
  await write(next);
  return new Vault(next, key, rows);
}

export async function createVault(passphrase: string) {
  return initialize(passphrase, []);
}

async function openBackup(backup: string, passphrase: string) {
  if (backup.length > MAX_FILE || encoder.encode(backup).length > MAX_FILE)
    throw new VaultError("invalid");
  let record: Snapshot;
  try {
    record = snapshot.parse(JSON.parse(backup));
  } catch {
    throw new VaultError("invalid");
  }
  return (await open(record, passphrase)).rows;
}

export async function restoreVault(backup: string, passphrase: string) {
  return initialize(passphrase, await openBackup(backup, passphrase));
}
