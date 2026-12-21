// Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
import { z } from "zod";
import { withBasePath } from "./basePath";
import { authenticatedFetch } from "./identity";
import { vaultWebsite } from "./vaultWebsite";

const endpoint = "/v1/vault/browser";
const ready = z.strictObject({ ok: z.literal(true), ready: z.literal(true) });
const pixels = z.strictObject({
  ok: z.literal(true),
  origin: z.string(),
  width: z.literal(1280),
  height: z.literal(800),
  image: z.string().max(2_097_152).startsWith("data:image/jpeg;base64,"),
});
export interface VaultBrowserFrame {
  origin: string;
  image: string;
  width: number;
  height: number;
}

interface LoginRequest {
  origin: string;
  url: string;
  username: string;
  password: string;
  submit: true;
  binding: string;
  revision: number;
}

const refusal = z.strictObject({
  ok: z.literal(false),
  reason: z.enum([
    "manual",
    "unavailable",
    "unsafe_action",
    "incomplete",
    "stale",
    "wrong_origin",
    "not_login",
    "ambiguous",
    "uncertain",
  ]),
});

export class VaultBrowserError extends Error {
  readonly reason: z.infer<typeof refusal>["reason"];
  constructor(reason: z.infer<typeof refusal>["reason"] = "unavailable") {
    super("The private browser session is unavailable.");
    this.reason = reason;
  }
}

function failure() {
  return new VaultBrowserError();
}

export function vaultLoginSupported() {
  return (
    window.isSecureContext &&
    window.location.protocol === "https:" &&
    window.top === window &&
    typeof WebSocket === "function"
  );
}

export async function vaultLoginAvailable() {
  if (!vaultLoginSupported()) return false;
  try {
    const response = await authenticatedFetch(endpoint, { cache: "no-store", redirect: "error" });
    return response.ok && (await response.json()).available === true;
  } catch {
    return false;
  }
}

/** One connection owns one worker. No reconnect, replay, URL token or shared state. */
export class VaultBrowserSession {
  readonly #socket: WebSocket;
  readonly #origin: string;
  readonly #signal: AbortSignal;
  #ended = false;
  #initial?: VaultBrowserFrame;
  #pending?: { resolve: (value: unknown) => void; reject: () => void };

  constructor(origin: string, signal: AbortSignal) {
    this.#origin = origin;
    this.#signal = signal;
    const url = new URL(withBasePath(endpoint), window.location.origin);
    if (url.origin !== window.location.origin) throw failure();
    url.protocol = "wss:";
    this.#socket = new WebSocket(url);
    this.#socket.onclose = this.close;
    this.#socket.onerror = this.close;
    this.#socket.onmessage = (event) => {
      if (!this.#pending || typeof event.data !== "string" || event.data.length > 2_097_152)
        return this.close();
      try {
        this.#pending.resolve(JSON.parse(event.data));
      } catch {
        this.close();
      }
    };
    signal.addEventListener("abort", this.close, { once: true });
  }

  get closed() {
    return this.#ended;
  }

  close = () => {
    if (this.#ended) return;
    this.#ended = true;
    this.#initial = undefined;
    this.#signal.removeEventListener("abort", this.close);
    this.#pending?.reject();
    this.#socket.onopen = null;
    this.#socket.close();
  };

  #exchange(command: { op: string; [field: string]: unknown }, timeout = 12000): Promise<unknown> {
    if (this.#pending || this.closed) return Promise.reject(failure());
    return new Promise((resolve, reject) => {
      const timer = window.setTimeout(this.close, timeout);
      this.#pending = {
        resolve: (value) => {
          window.clearTimeout(timer);
          this.#pending = undefined;
          const error = refusal.safeParse(value);
          if (error.success) {
            this.close();
            reject(new VaultBrowserError(error.data.reason));
          } else resolve(value);
        },
        reject: () => {
          window.clearTimeout(timer);
          this.#pending = undefined;
          reject(command.op === "submit" ? new VaultBrowserError("uncertain") : failure());
        },
      };
      const send = () => {
        this.#socket.onopen = null;
        try {
          this.#socket.send(new TextEncoder().encode(JSON.stringify(command)));
        } catch {
          this.close();
        }
      };
      if (this.#socket.readyState === WebSocket.CONNECTING) this.#socket.onopen = send;
      else send();
    });
  }

  async #view(
    command: { op: string; [field: string]: unknown },
    timeout?: number,
  ): Promise<VaultBrowserFrame> {
    const parsed = pixels.safeParse(await this.#exchange(command, timeout));
    if (!parsed.success || parsed.data.origin !== this.#origin || this.closed) {
      this.close();
      throw command.op === "submit" ? new VaultBrowserError("uncertain") : failure();
    }
    return parsed.data;
  }

  async start(request: LoginRequest) {
    const { url, origin, binding, revision } = request;
    const response = await this.#exchange({ op: "start", url, origin, binding, revision }, 35000);
    if (!ready.safeParse(response).success || this.closed || document.hidden) throw failure();
    this.#initial = await this.#view(
      { op: "submit", username: request.username, password: request.password },
      30000,
    );
  }

  async frame() {
    const first = this.#initial;
    this.#initial = undefined;
    return first ?? this.#view({ op: "frame" });
  }
  click(x: number, y: number) {
    return this.#view({ op: "click", x: Math.floor(x), y: Math.floor(y) });
  }
  key(key: string) {
    return this.#view({ op: "key", key });
  }
  text(text: string) {
    return this.#view({ op: "text", text });
  }
  scroll(deltaY: number) {
    return this.#view({ op: "scroll", deltaY: Math.round(deltaY) });
  }
}

export async function startVaultLogin(
  request: LoginRequest,
  signal: AbortSignal,
): Promise<VaultBrowserSession> {
  const url = vaultWebsite(request.url);
  if (
    !vaultLoginSupported() ||
    document.hidden ||
    !request.submit ||
    !url ||
    url.href !== request.url ||
    url.origin !== request.origin ||
    signal.aborted
  )
    throw failure();
  const session = new VaultBrowserSession(url.origin, signal);
  try {
    await session.start(request);
    return session;
  } catch (error) {
    session.close();
    throw error instanceof VaultBrowserError ? error : failure();
  }
}
