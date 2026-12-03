// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { deliverCompletion } from "./deliverCompletion";
import { showCompletionNotification } from "./browserNotifications";
import { playCompletionTone } from "./completionTone";
import { routeSettledCompletion } from "./completionRouting";
import { authenticatedFetch } from "./identity";
import { isElectronShell, isDesktopUnlocked } from "./nativeBridge";
import { setCompletionMode } from "./completionPreference";

vi.mock("./pushSubscription", () => ({ getCompletionDeviceId: () => "device" }));
vi.mock("./nativeBridge", () => ({
  isElectronShell: vi.fn(() => true),
  isNativeShell: () => true,
  isDesktopUnlocked: vi.fn(async () => true),
}));
vi.mock("./identity", () => ({ authenticatedFetch: vi.fn() }));
vi.mock("./browserNotifications", () => ({ showCompletionNotification: vi.fn(async () => true) }));
vi.mock("./lastAssistantText", () => ({ fetchLastAssistantText: vi.fn(async () => undefined) }));
vi.mock("./completionTone", () => ({
  playCompletionTone: vi.fn(async (canStart: () => Promise<boolean>) => canStart()),
}));
const fetchMock = vi.mocked(authenticatedFetch);
const claim = () => Response.json({ lease_token: "lease", lease_expires_in_ms: 5000 });
beforeEach(() => {
  vi.useFakeTimers();
  vi.mocked(isElectronShell).mockReturnValue(true);
  fetchMock.mockReset();
  setCompletionMode("tone");
});
afterEach(() => vi.useRealTimers());

it("claims before issuing and acknowledges one successful start after duplicate frames", async () => {
  fetchMock
    .mockResolvedValueOnce(claim())
    .mockResolvedValueOnce(new Response(null, { status: 204 }));
  const send = vi.fn(async () => "tone_started" as const);
  await Promise.all([routeSettledCompletion("one", send), routeSettledCompletion("one", send)]);
  expect(send).toHaveBeenCalledOnce();
  expect(
    fetchMock.mock.calls.map(([path, init]) => [path, JSON.parse(String(init?.body))]),
  ).toEqual([
    [
      "/v1/completion-notifications/completions/one/claim",
      { client: "native", device_id: "device" },
    ],
    [
      "/v1/completion-notifications/completions/one/ack",
      { device_id: "device", lease_token: "lease", outcome: "tone_started" },
    ],
  ]);
});
it("a browser yields the desktop window and skips delivery after losing the claim", async () => {
  vi.mocked(isElectronShell).mockReturnValue(false);
  fetchMock.mockResolvedValueOnce(new Response(null, { status: 409 }));
  const send = vi.fn();
  const pending = routeSettledCompletion("two", send);
  await vi.advanceTimersByTimeAsync(1999);
  expect(fetchMock).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  await pending;
  expect(fetchMock).toHaveBeenCalledOnce();
  expect(send).not.toHaveBeenCalled();
});
// TRIUNE-FULL-AUDIT-d5aebd0ab57001
it.skip("locked and disabled devices leave the completion available", async () => {
  vi.mocked(isDesktopUnlocked).mockResolvedValueOnce(false);
  await routeSettledCompletion("three", vi.fn());
  setCompletionMode("off");
  await routeSettledCompletion("three", vi.fn());
  expect(fetchMock).not.toHaveBeenCalled();
});

// TRIUNE-FULL-AUDIT-172419523f91d0
it.skip("issues both local channels under one claim and sends exactly one acknowledgment", async () => {
  setCompletionMode("both");
  fetchMock
    .mockResolvedValueOnce(claim())
    .mockResolvedValueOnce(new Response(null, { status: 204 }));
  await routeSettledCompletion("both", (leaseValid) =>
    deliverCompletion({
      sessionId: "session",
      notification: { title: "Done" },
      isFocused: () => false,
      isCurrent: leaseValid,
    }),
  );
  expect(playCompletionTone).toHaveBeenCalledOnce();
  expect(showCompletionNotification).toHaveBeenCalledOnce();
  expect(fetchMock.mock.calls.filter(([path]) => String(path).endsWith("/ack"))).toHaveLength(1);
  expect(fetchMock.mock.lastCall?.[1]?.body).toContain('"outcome":"notified"');
});
