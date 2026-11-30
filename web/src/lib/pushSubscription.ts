// Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
import { withBasePath } from "@/lib/basePath";
import { getCompletionMode, type CompletionMode } from "@/lib/completionPreference";
import { authenticatedFetch } from "@/lib/identity";
import { isElectronShell, isNativeShell } from "@/lib/nativeBridge";

const SERVICE_WORKER_PATH = "/completion-service-worker.js";
const COMPLETION_API_PATH = "/v1/completion-notifications";
const DEVICE_ID_STORAGE_KEY = "omnigent:completion-device-id";

export function getCompletionDeviceId(): string {
  const key = withBasePath(`/${DEVICE_ID_STORAGE_KEY}`);
  const existing = localStorage.getItem(key);
  if (existing) return existing;
  const created = Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
  localStorage.setItem(key, created);
  return created;
}

function devicePath(): string {
  return `${COMPLETION_API_PATH}/devices/${encodeURIComponent(getCompletionDeviceId())}`;
}

function platform() {
  const agent = navigator.userAgent.toLowerCase();
  if (
    /iphone|ipad|ipod/.test(agent) ||
    (agent.includes("macintosh") && navigator.maxTouchPoints > 1)
  ) {
    return "ios";
  }
  if (agent.includes("android")) return "android";
  if (agent.includes("windows")) return "windows";
  if (agent.includes("mac os")) return "macos";
  if (agent.includes("linux")) return "linux";
  return "web";
}

let saved: Promise<void> = Promise.resolve();

function saveDevice(
  method: "PUT" | "PATCH",
  mode: CompletionMode,
  subscription?: PushSubscription,
) {
  const json = subscription?.toJSON();
  const save = async () => {
    const response = await authenticatedFetch(devicePath(), {
      method,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        mode,
        platform: platform(),
        native_capable: isElectronShell(),
        push:
          subscription && json?.keys ? { endpoint: subscription.endpoint, keys: json.keys } : null,
      }),
    });
    if (!response.ok) throw new Error("Could not update completion notifications.");
  };
  const next = saved.then(save, save);
  saved = next;
  return next;
}

export function saveCompletionMode(mode: CompletionMode): Promise<void> {
  return saveDevice("PATCH", mode);
}

function decodeUrlBase64(value: string): Uint8Array<ArrayBuffer> {
  const padded = value.padEnd(Math.ceil(value.length / 4) * 4, "=");
  const decoded = atob(padded.replace(/-/g, "+").replace(/_/g, "/"));
  return Uint8Array.from(decoded, (character) => character.charCodeAt(0));
}

export function isPushSubscriptionSupported(): boolean {
  const device = platform();
  const standalone =
    window.matchMedia?.("(display-mode: standalone)").matches ||
    (navigator as Navigator & { standalone?: boolean }).standalone === true;
  return (
    !isNativeShell() &&
    (device === "ios" || device === "android") &&
    standalone &&
    window.isSecureContext &&
    "serviceWorker" in navigator &&
    "PushManager" in window &&
    typeof Notification !== "undefined"
  );
}

export async function getCompletionWorker(): Promise<ServiceWorkerRegistration | undefined> {
  if (!("serviceWorker" in navigator)) return undefined;
  const worker = await navigator.serviceWorker.getRegistration(withBasePath("/"));
  const workerUrl = new URL(withBasePath(SERVICE_WORKER_PATH), location.origin).href;
  return worker?.active?.scriptURL === workerUrl ? worker : undefined;
}

export interface PushEnrollment {
  worker: ServiceWorkerRegistration;
  applicationServerKey: Uint8Array<ArrayBuffer>;
  enrolled: boolean;
}

export async function preparePushEnrollment(signal?: AbortSignal): Promise<PushEnrollment | null> {
  const key = await authenticatedFetch(`${COMPLETION_API_PATH}/key`, { signal });
  if (key.status === 404) return null;
  if (!key.ok) throw new Error("Could not load the push notification key.");
  const { enabled, public_key } = (await key.json()) as { enabled: boolean; public_key?: string };
  if (!enabled || !public_key) return null;
  const worker = await navigator.serviceWorker.register(withBasePath(SERVICE_WORKER_PATH), {
    scope: withBasePath("/"),
  });
  // Safari requires an active registration when subscribing from the button.
  if (!worker.active) {
    const pending = worker.installing ?? worker.waiting;
    if (!pending) throw new Error("Phone push setup couldn’t start.");
    await new Promise<void>((resolve, reject) => {
      const finish = (error?: Error) => {
        window.clearTimeout(timeout);
        pending.removeEventListener("statechange", changed);
        signal?.removeEventListener("abort", aborted);
        if (error) reject(error);
        else resolve();
      };
      const changed = () => {
        if (pending.state === "activated") finish();
        if (pending.state === "redundant") finish(new Error("Phone push setup couldn’t start."));
      };
      const aborted = () => finish(new Error("Phone push setup was interrupted."));
      const timeout = window.setTimeout(
        () => finish(new Error("Phone push setup timed out.")),
        8000,
      );
      pending.addEventListener("statechange", changed);
      signal?.addEventListener("abort", aborted);
      if (signal?.aborted) aborted();
      else changed();
    });
  }
  const [status, subscription] = await Promise.all([
    authenticatedFetch(devicePath(), { signal }),
    worker.pushManager.getSubscription(),
  ]);
  if (!status.ok) throw new Error("Could not check push enrollment.");
  const { enrolled } = (await status.json()) as { enrolled: boolean };
  return {
    worker,
    applicationServerKey: decodeUrlBase64(public_key),
    enrolled: enrolled && subscription !== null && Notification.permission === "granted",
  };
}

export async function enrollPushSubscription({ worker, applicationServerKey }: PushEnrollment) {
  // Invoke subscribe from the button gesture so iOS can prompt for permission.
  const subscription = await worker.pushManager.subscribe({
    userVisibleOnly: true,
    applicationServerKey,
  });
  await saveDevice("PUT", getCompletionMode(), subscription);
}

export async function removePushSubscription({ worker }: PushEnrollment) {
  await saveDevice("PUT", getCompletionMode());
  const subscription = await worker.pushManager.getSubscription();
  if (subscription) await subscription.unsubscribe();
}
