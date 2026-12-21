// Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { startVaultLogin, vaultLoginAvailable } from "./vaultLogin";

const probe = vi.hoisted(() => vi.fn());
vi.mock("./identity", () => ({ authenticatedFetch: probe }));

const login = {
  origin: "https://site.test",
  url: "https://site.test/login",
  username: "synthetic-user",
  password: "synthetic-credential",
  revision: 2,
  binding: "b".repeat(64),
  submit: true,
} as const;
const frame = {
  ok: true,
  origin: login.origin,
  width: 1280,
  height: 800,
  image: "data:image/jpeg;base64,/9j/2Q==",
};

class FixtureSocket {
  static CONNECTING = 0;
  readyState = 1;
  endpoint: URL;
  sent: Record<string, unknown>[] = [];
  onmessage?: (event: { data: string }) => void;
  onclose?: () => void;
  constructor(url: URL) {
    this.endpoint = url;
    sockets.push(this);
  }
  send(bytes: Uint8Array) {
    this.sent.push(JSON.parse(new TextDecoder().decode(bytes)));
  }
  receive(value: unknown) {
    this.onmessage?.({ data: JSON.stringify(value) });
  }
  close() {
    this.readyState = 3;
  }
}
const sockets: FixtureSocket[] = [];

beforeEach(() => {
  sockets.length = 0;
  vi.stubGlobal("WebSocket", FixtureSocket);
  vi.stubGlobal("isSecureContext", true);
  vi.stubGlobal("location", new URL("https://preview.example.test:8445/settings/vault"));
  probe.mockReset().mockResolvedValue(Response.json({ available: true }));
});
afterEach(() => vi.unstubAllGlobals());

it("sends no credential until worker preflight, accepts only the confirmed origin and aborts in-flight actions", async () => {
  expect(await vaultLoginAvailable()).toBe(true);
  const controller = new AbortController();
  const result = startVaultLogin(login, controller.signal);
  const [socket] = sockets;
  expect(socket.endpoint.href).toBe("wss://preview.example.test:8445/v1/vault/browser");
  expect(socket.sent).toEqual([
    { op: "start", url: login.url, origin: login.origin, revision: 2, binding: login.binding },
  ]);
  socket.receive({ ok: true, ready: true });
  await Promise.resolve();
  expect(socket.sent[1]).toEqual({
    op: "submit",
    username: login.username,
    password: login.password,
  });
  socket.receive(frame);
  const browser = await result;
  expect(await browser.frame()).toEqual(frame);
  const action = browser.click(4, 5);
  expect(socket.sent.at(-1)).toEqual({ op: "click", x: 4, y: 5 });
  controller.abort();
  await expect(action).rejects.toMatchObject({ reason: "unavailable" });
  expect(browser.closed).toBe(true);
  await expect(browser.frame()).rejects.toMatchObject({ reason: "unavailable" });
});

it("does not submit after refused preflight or a hidden page", async () => {
  const start = startVaultLogin(login, new AbortController().signal);
  const [socket] = sockets;
  socket.receive({ ok: false, reason: "unsafe_action" });
  await expect(start).rejects.toMatchObject({ reason: "unsafe_action" });
  expect(socket.sent).toHaveLength(1);
  const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(false);
  try {
    const pending = startVaultLogin(login, new AbortController().signal);
    const second = sockets[1];
    hidden.mockReturnValue(true);
    second.receive({ ok: true, ready: true });
    await expect(pending).rejects.toMatchObject({ reason: "unavailable" });
    expect(second.sent).toHaveLength(1);
  } finally {
    hidden.mockRestore();
  }
});

it("never resubmits after an ambiguous response", async () => {
  const start = startVaultLogin(login, new AbortController().signal);
  const [socket] = sockets;
  socket.receive({ ok: true, ready: true });
  await Promise.resolve();
  socket.receive({ ...frame, origin: "https://different.test" });
  await expect(start).rejects.toMatchObject({ reason: "uncertain" });
  expect(socket.sent).toHaveLength(2);
  expect(socket.readyState).toBe(3);
});
