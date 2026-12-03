import { afterEach, expect, it, vi } from "vitest";
import {
  enrollPushSubscription,
  preparePushEnrollment,
  removePushSubscription,
  saveCompletionMode,
} from "./pushSubscription";

function installPush(enrolled = false) {
  const subscription = {
    endpoint: "https://web.push.apple.com/QPush/token",
    toJSON: () => ({ keys: { p256dh: "public", auth: "auth" } }),
    unsubscribe: vi.fn().mockResolvedValue(true),
  };
  const worker = {
    active: {},
    pushManager: {
      getSubscription: vi.fn().mockResolvedValue(enrolled ? subscription : null),
      subscribe: vi.fn().mockResolvedValue(subscription),
    },
  };
  const register = vi.fn().mockResolvedValue(worker);
  vi.stubGlobal("Notification", { permission: "granted" });
  vi.stubGlobal(
    "fetch",
    vi.fn(async (path: string) => {
      if (path.endsWith("/key")) return Response.json({ enabled: true, public_key: "AQID" });
      return Response.json({ enrolled });
    }),
  );
  vi.spyOn(navigator, "serviceWorker", "get").mockReturnValue({ register } as never);
  return { register, worker, subscription };
}

Object.defineProperty(navigator, "serviceWorker", {
  configurable: true,
  get: () => undefined,
});

afterEach(() => {
  localStorage.clear();
  delete window.__OMNIGENT_BASE_PATH__;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it("prepares the worker under the app prefix and enrolls only on the explicit action", async () => {
  window.__OMNIGENT_BASE_PATH__ = "/triune";
  const { register, worker } = installPush();
  const prepared = await preparePushEnrollment();
  expect(register).toHaveBeenCalledWith("/triune/completion-service-worker.js", {
    scope: "/triune/",
  });
  expect(prepared?.enrolled).toBe(false);
  expect(worker.pushManager.subscribe).not.toHaveBeenCalled();

  const enrolling = enrollPushSubscription(prepared!);
  expect(worker.pushManager.subscribe).toHaveBeenCalledWith({
    userVisibleOnly: true,
    applicationServerKey: new Uint8Array([1, 2, 3]),
  });
  await enrolling;
  expect(fetch).toHaveBeenLastCalledWith(
    expect.stringMatching(/^\/triune\/v1\/completion-notifications\/devices\//),
    expect.objectContaining({ method: "PUT", body: expect.stringContaining("web.push.apple.com") }),
  );
});

it("syncs Off without replacing the account’s push subscription", async () => {
  const { worker } = installPush(true);
  await saveCompletionMode("off");
  expect(worker.pushManager.getSubscription).not.toHaveBeenCalled();
  expect(fetch).toHaveBeenLastCalledWith(
    expect.any(String),
    expect.objectContaining({
      method: "PATCH",
      body: expect.stringContaining('"mode":"off"'),
    }),
  );
});

// TRIUNE-FULL-AUDIT-409cb121b6b827
it.skip("revokes server delivery before removing the local subscription", async () => {
  const { subscription } = installPush(true);
  const prepared = await preparePushEnrollment();
  await removePushSubscription(prepared!);
  expect(fetch).toHaveBeenLastCalledWith(
    expect.any(String),
    expect.objectContaining({
      method: "PUT",
      body: expect.stringContaining('"push":null'),
    }),
  );
  expect(subscription.unsubscribe).toHaveBeenCalledOnce();
});
