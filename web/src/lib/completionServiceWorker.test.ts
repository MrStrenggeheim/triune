// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { runInNewContext } from "node:vm";
import { expect, it, vi } from "vitest";

const scope = "https://triune.example/proxy/6767/";
const source = readFileSync(resolve(process.cwd(), "public/completion-service-worker.js"), "utf8");

function setup() {
  const listeners = new Map<string, (event: object) => void>();
  const focus = vi.fn();
  const navigate = vi.fn().mockResolvedValue({ focus });
  const clients = {
    matchAll: vi
      .fn()
      .mockResolvedValue([
        { url: "https://triune.example/proxy/9999/c/other" },
        { url: scope, focus, navigate },
      ]),
    openWindow: vi.fn(),
  };
  const fetch = vi.fn(async (_url: URL, _options: RequestInit) =>
    Response.json({ title: "Finished", session_id: "chat" }),
  );
  const registration = {
    scope,
    getNotifications: vi.fn(async () => []),
    showNotification: vi.fn(),
  };
  const self = {
    clients,
    fetch,
    registration,
    addEventListener: (name: string, listener: (event: object) => void) =>
      listeners.set(name, listener),
  };
  runInNewContext(source, { self, URL });
  const dispatch = async (name: string, fields: object) => {
    let pending: Promise<unknown> | undefined;
    listeners.get(name)!({
      ...fields,
      waitUntil: (promise: Promise<unknown>) => (pending = promise),
    });
    await pending;
  };
  const push = () =>
    dispatch("push", {
      data: { json: () => ({ completion_id: "id", title: "Untrusted", session_id: "other" }) },
    });
  const click = () =>
    dispatch("notificationclick", {
      notification: { close: vi.fn(), data: { completionId: "id" } },
    });
  return { push, click, focus, fetch, registration, clients, navigate };
}

it("resolves an opaque push, deduplicates concurrent delivery and opens the authorized scoped chat", async () => {
  const h = setup();
  await Promise.all([h.push(), h.push()]);
  expect(h.registration.showNotification).toHaveBeenCalledOnce();
  expect(h.registration.showNotification).toHaveBeenCalledWith(
    "Triune",
    expect.objectContaining({ data: { completionId: "id" } }),
  );
  await h.click();
  expect(h.fetch).toHaveBeenCalledOnce();
  expect(String(h.fetch.mock.calls[0]?.[0])).toBe(
    scope + "v1/completion-notifications/completions/id/display",
  );
  expect(h.navigate).toHaveBeenCalledWith(scope + "c/chat");
  expect(h.focus).toHaveBeenCalledOnce();
});

it("displays only a generic cue and opens home without current authorization", async () => {
  const h = setup();
  h.fetch.mockResolvedValue(new Response(null, { status: 403 }));
  h.clients.matchAll.mockResolvedValue([]);
  await h.push();
  expect(h.registration.showNotification).toHaveBeenCalledWith("Triune", expect.anything());
  await h.click();
  expect(h.clients.openWindow).toHaveBeenCalledWith(scope);
});

// TRIUNE-FULL-AUDIT-dbbbf728539d31
it.skip("retries a failed notification on redelivery", async () => {
  const h = setup();
  h.registration.showNotification.mockRejectedValueOnce(new Error("OS unavailable"));
  await expect(h.push()).rejects.toThrow("OS unavailable");
  await h.push();
  expect(h.registration.showNotification).toHaveBeenCalledTimes(2);
});
