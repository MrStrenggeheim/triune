// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
import { getNotificationPermission } from "./browserNotifications";
import { getCompletionMode } from "./completionPreference";
import type { CompletionOutcome } from "./deliverCompletion";
import { authenticatedFetch } from "./identity";
import { isDesktopUnlocked, isElectronShell, isNativeShell } from "./nativeBridge";
import { getCompletionDeviceId } from "./pushSubscription";

const BROWSER_HEAD_START_MS = 2000;
const ACK_MARGIN_MS = 250;
const inFlight = new Set<string>();

function post(path: string, body: object) {
  return authenticatedFetch(path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

/** The server owns cross-window arbitration and the fallback deadline. */
export async function routeSettledCompletion(
  completionId: string,
  deliver: (leaseValid: () => boolean) => Promise<CompletionOutcome>,
): Promise<void> {
  if (!completionId || inFlight.has(completionId)) return;
  inFlight.add(completionId);
  try {
    const native = isElectronShell();
    if (!native) {
      await new Promise<void>((resolve) => {
        setTimeout(resolve, BROWSER_HEAD_START_MS);
      });
    }
    const mode = getCompletionMode();
    if (mode === "off" || (native && !(await isDesktopUnlocked()))) return;
    if (mode === "system" && !isNativeShell() && getNotificationPermission() !== "granted") return;
    const device_id = getCompletionDeviceId();
    const path = `/v1/completion-notifications/completions/${encodeURIComponent(completionId)}`;
    const started = performance.now();
    const claim = await post(`${path}/claim`, { device_id, client: native ? "native" : "browser" });
    if (claim.status === 409) return;
    if (!claim.ok) throw new Error(`claim returned ${claim.status}`);
    const lease = await claim.json();
    const deadline = started + lease.lease_expires_in_ms - ACK_MARGIN_MS;
    const valid = () => performance.now() < deadline;
    const outcome = valid() ? await deliver(valid) : "unable";
    const ack = await post(`${path}/ack`, { device_id, lease_token: lease.lease_token, outcome });
    if (!ack.ok) throw new Error(`acknowledgment returned ${ack.status}`);
  } catch (error) {
    console.warn("[completion] Device could not complete delivery", error);
  } finally {
    inFlight.delete(completionId);
  }
}
