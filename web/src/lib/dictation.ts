// Modified for Triune.
// Server-side dictation transport: mic → 16 kHz PCM → WS /v1/dictation/stream.
//
// The server recognizer takes priority whenever advertised. One session
// owns the microphone stream, an AudioWorklet that downsamples the capture
// rate to 16 kHz mono s16le, and the WebSocket that streams those frames to
// the server and receives transcript events back. The wire protocol is
// documented in triune/server/routes/dictation.py; availability is gated
// by the `dictation_available` capability from GET /v1/info.
//
// The WebSocket URL rides the host seam (`resolveWebSocketUrl`) exactly like
// the terminal-attach and session-updates sockets, so embed hosts and the
// Vite dev proxy keep working. Identity rides the ingress/dev proxy on the
// handshake, as with those sockets.

import { isHostRoutingEnabled, resolveWebSocketUrl } from "@/lib/host";
import { modalHostId } from "@/lib/sessionHost";

/**
 * Build the `ws(s)://` URL for the dictation stream.
 *
 * When host routing is enabled, append `?triune_slice_key=<modal host>` —
 * the same query-param seam the session-updates and terminal-attach sockets use
 * (a browser WS handshake can't set request headers). Dictation is NOT
 * host-scoped — any replica transcribes a take equally, so correctness is
 * unaffected either way. It's a LOAD-BALANCING lever: without a key, the default
 * route hashes a whole tenant onto one replica, so a busy tenant's mic takes all
 * pile onto a single replica — bad for a CPU-bound engine with a per-replica
 * concurrent-take cap ({@link DictationBusyError} / `TRIUNE_DICTATION_MAX_STREAMS`).
 * {@link modalHostId} is per-user (the host backing most of THIS user's
 * sessions), so keying by it spreads a tenant's takes across many replicas —
 * finer-grained than per-tenant. Omitted on an unsharded server and until the
 * modal host resolves (→ no key → default route).
 */
function buildDictationUrl(): string {
  const path = "/v1/dictation/stream";
  if (!isHostRoutingEnabled()) return resolveWebSocketUrl(path);
  const sliceKey = modalHostId();
  return resolveWebSocketUrl(
    sliceKey ? `${path}?triune_slice_key=${encodeURIComponent(sliceKey)}` : path,
  );
}

/** A transcript event pushed by the server over the dictation stream. */
export type DictationEvent =
  | { type: "ready" }
  | { type: "partial"; text: string }
  | { type: "final"; text: string }
  | { type: "stopped"; text: string }
  | { type: "error"; message: string };

export interface DictationSessionEvents {
  /** Revisable in-progress utterance (server-throttled to ~6 Hz). */
  onPartial: (text: string) => void;
  /** An utterance completed by a pause; append it and clear the partial. */
  onFinal: (text: string) => void;
  /** Fatal error after start. The session has already cleaned itself up. */
  onError: (error: Error) => void;
  /** Cancels startup before the caller has a session handle. */
  signal?: AbortSignal;
}

/**
 * The server was reachable but at its concurrent-take cap (WS close 1013).
 * Transient by definition — callers should message "busy, try again",
 * not "unavailable".
 */
export class DictationBusyError extends Error {}
export class DictationCaptureError extends Error {}

/**
 * Parse one text frame from the dictation socket into a typed event.
 * Returns null for frames that don't match the protocol (ignored for
 * forward compatibility, mirroring the server's posture on control
 * messages it doesn't know).
 */
export function parseDictationEvent(raw: string): DictationEvent | null {
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof data !== "object" || data === null) return null;
  const frame = data as { type?: unknown; text?: unknown; message?: unknown };
  switch (frame.type) {
    case "ready":
      return { type: "ready" };
    case "partial":
    case "final":
    case "stopped":
      return typeof frame.text === "string" ? { type: frame.type, text: frame.text } : null;
    case "error":
      return typeof frame.message === "string" ? { type: "error", message: frame.message } : null;
    default:
      return null;
  }
}

// Client budgets must exceed the server's own worst cases or takes fail
// spuriously right when they'd have succeeded:
// - ready: engine construction loads model weights on the first take, and
//   the remote-relay path allows the worker 30 s for its own cold load
//   (_REMOTE_READY_TIMEOUT_S in triune/server/dictation.py).
// - stop: the relay waits up to 10 s (_REMOTE_STOP_TIMEOUT_S) for the
//   worker to flush the tail; resolving earlier would drop the user's
//   last words even though they were transcribed moments later.
const READY_TIMEOUT_MS = 40_000;
const STOP_TIMEOUT_MS = 15_000;
// Allow 30 missing 100 ms chunks. Silence still produces PCM frames.
const CAPTURE_TIMEOUT_MS = 3_000;

// How long stop() waits for the worklet to post its final partial chunk
// before tearing the audio graph down. Message-port turnaround is
// milliseconds; this is only a stuck-worklet backstop.
const FLUSH_TIMEOUT_MS = 250;

/** WS close code the server sends when at its concurrent-take cap. */
const WS_CLOSE_TRY_AGAIN_LATER = 1013;

const TARGET_RATE = 16_000;

// AudioWorklet processor, inlined as a Blob module so no separate asset has
// to survive the Vite build. Linear-interpolation downsample from the
// context capture rate to 16 kHz, Float32 → Int16, posted in 100 ms chunks.
// Use the device's sample rate so the input and context agree on WebKit.
//
// Any message on the port means "flush": the partially-filled chunk is
// posted, then a null marker — so stop() can capture trailing speech that
// hasn't crossed the 100 ms boundary before tearing the graph down.
const WORKLET_SOURCE = `
const TARGET_RATE = ${TARGET_RATE};
const CHUNK_SAMPLES = TARGET_RATE / 10; // 100 ms per posted chunk
class Pcm16Downsampler extends AudioWorkletProcessor {
  constructor() {
    super();
    this.step = sampleRate / TARGET_RATE;
    this.pos = 0; // fractional read position, carried across blocks
    this.pending = new Int16Array(CHUNK_SAMPLES);
    this.filled = 0;
    this.port.onmessage = () => {
      if (this.filled > 0) {
        const out = this.pending.slice(0, this.filled);
        this.filled = 0;
        this.port.postMessage(out, [out.buffer]);
      }
      this.port.postMessage(null);
    };
  }
  process(inputs) {
    const channel = inputs[0] && inputs[0][0];
    if (!channel || channel.length === 0) return true;
    let pos = this.pos;
    while (pos < channel.length) {
      const i = Math.floor(pos);
      const s0 = channel[i];
      const s1 = i + 1 < channel.length ? channel[i + 1] : s0;
      const sample = s0 + (s1 - s0) * (pos - i);
      const clamped = Math.max(-1, Math.min(1, sample));
      this.pending[this.filled++] = clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff;
      if (this.filled === CHUNK_SAMPLES) {
        const out = this.pending;
        this.pending = new Int16Array(CHUNK_SAMPLES);
        this.filled = 0;
        this.port.postMessage(out, [out.buffer]);
      }
      pos += this.step;
    }
    this.pos = pos - channel.length;
    return true;
  }
}
registerProcessor("triune-pcm16-downsampler", Pcm16Downsampler);
`;

let cachedWorkletUrl: string | null = null;

function workletUrl(): string {
  if (cachedWorkletUrl === null) {
    cachedWorkletUrl = URL.createObjectURL(
      new Blob([WORKLET_SOURCE], { type: "application/javascript" }),
    );
  }
  return cachedWorkletUrl;
}

/**
 * One live dictation take against the server recognizer.
 *
 * Construct via {@link DictationSession.start}, which resolves once the
 * mic, audio graph, and socket handshake are all up — so a resolved
 * session is guaranteed to be streaming. End it with {@link stop} (flushes
 * the tail utterance) or {@link cancel} (immediate teardown, e.g. unmount).
 */
export class DictationSession {
  private readonly events: DictationSessionEvents;
  private readonly audioContext: AudioContext;
  private mediaStream?: MediaStream;
  private ws?: WebSocket;
  private workletNode?: AudioWorkletNode;
  private starting?: {
    resolve: (session: DictationSession) => void;
    reject: (error: Error) => void;
  };
  private stopping?: { resolve: (tail: string) => void; reject: (error: Error) => void };
  private timer?: ReturnType<typeof setTimeout>;
  private closed = false;
  private audioReleased = false;
  analyser?: AnalyserNode;

  private constructor(events: DictationSessionEvents) {
    this.events = events;
    this.audioContext = new AudioContext();
  }

  static get unavailableReason(): string | null {
    if (globalThis.isSecureContext === false)
      return "Open Triune over HTTPS to use the microphone.";
    if (
      typeof navigator === "undefined" ||
      typeof navigator.mediaDevices?.getUserMedia !== "function"
    )
      return "Microphone access is unavailable. Try another browser.";
    if (
      typeof AudioContext !== "function" ||
      !("audioWorklet" in AudioContext.prototype) ||
      typeof AudioWorkletNode !== "function" ||
      typeof URL.createObjectURL !== "function" ||
      typeof WebSocket !== "function"
    )
      return "Voice input requires a newer browser.";
    return null;
  }

  static async start(events: DictationSessionEvents): Promise<DictationSession> {
    const reason = DictationSession.unavailableReason;
    if (reason) throw new DictationCaptureError(reason);
    const { signal } = events;
    signal?.throwIfAborted();
    const session = new DictationSession(events);
    const cancel = () => session.cancel();
    signal?.addEventListener("abort", cancel);
    try {
      return await new Promise<DictationSession>((resolve, reject) => {
        session.starting = { resolve, reject };
        void session.connect().catch((error) => session.fail(error));
      });
    } finally {
      signal?.removeEventListener("abort", cancel);
    }
  }

  private async connect(): Promise<void> {
    // Resume inside the initiating gesture. A suspended context can leave
    // resume() pending indefinitely, so only a real frame confirms capture.
    if (this.audioContext.state !== "running") {
      void this.audioContext.resume().catch(() => this.captureFailed());
    }
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true },
    });
    if (this.closed) {
      for (const track of stream.getTracks()) track.stop();
      return;
    }
    this.mediaStream = stream;
    for (const track of stream.getTracks()) track.onended = () => this.captureFailed();

    const ws = new WebSocket(buildDictationUrl());
    this.ws = ws;
    ws.binaryType = "arraybuffer";
    this.timer = setTimeout(
      () => this.fail(new Error("Dictation server timed out")),
      READY_TIMEOUT_MS,
    );
    ws.onclose = ({ code }) => {
      this.fail(
        code === WS_CLOSE_TRY_AGAIN_LATER
          ? new DictationBusyError("Dictation is at capacity")
          : new Error("Dictation connection closed"),
      );
    };
    ws.onerror = () => this.fail(new Error("Dictation connection failed"));
    let ready = false;
    ws.onmessage = (msg) => {
      if (this.closed || typeof msg.data !== "string") return;
      const event = parseDictationEvent(msg.data);
      if (event?.type === "error") this.fail(new Error(event.message));
      else if (event?.type === "ready" && !ready) {
        ready = true;
        this.watchCapture();
        void this.startCapture(stream, ws).catch(() => this.captureFailed());
      } else if (!this.starting) {
        if (event?.type === "partial") this.events.onPartial(event.text);
        else if (event?.type === "final") this.events.onFinal(event.text);
        else if (event?.type === "stopped" && this.stopping) {
          this.stopping.resolve(event.text);
          this.close();
        }
      }
    };
  }

  private async startCapture(stream: MediaStream, ws: WebSocket): Promise<void> {
    const context = this.audioContext;
    await context.audioWorklet.addModule(workletUrl());
    if (this.closed) return;
    const source = context.createMediaStreamSource(stream);
    this.analyser = context.createAnalyser();
    source.connect(this.analyser);
    const node = new AudioWorkletNode(context, "triune-pcm16-downsampler");
    this.workletNode = node;
    node.onprocessorerror = () => this.captureFailed();
    node.port.onmessage = (msg: MessageEvent<Int16Array<ArrayBuffer> | null>) => {
      if (this.closed) return;
      if (msg.data === null) {
        if (this.stopping) this.requestTail();
        return;
      }
      if (!msg.data.byteLength || ws.readyState !== WebSocket.OPEN) return;
      try {
        ws.send(msg.data.buffer);
      } catch {
        this.fail(new Error("Dictation connection failed"));
        return;
      }
      if (!this.stopping) this.watchCapture();
      this.starting?.resolve(this);
      this.starting = undefined;
    };
    // Keep the processor rendering without playing the input through the speakers.
    const mute = context.createGain();
    mute.gain.value = 0;
    source.connect(node);
    node.connect(mute);
    mute.connect(context.destination);
  }

  private watchCapture(): void {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.captureFailed(), CAPTURE_TIMEOUT_MS);
  }

  private captureFailed(): void {
    this.fail(new DictationCaptureError("No audio received from the microphone"));
  }

  /** Only a stopped acknowledgement can confirm an empty tail. */
  stop(): Promise<string> {
    const node = this.workletNode;
    if (!node || this.closed || this.stopping) return Promise.reject(new Error("Dictation ended"));
    return new Promise<string>((resolve, reject) => {
      this.stopping = { resolve, reject };
      clearTimeout(this.timer);
      this.timer = setTimeout(() => this.requestTail(), FLUSH_TIMEOUT_MS);
      try {
        node.port.postMessage("flush");
      } catch {
        this.requestTail();
      }
    });
  }

  private requestTail(): void {
    this.teardownAudio();
    clearTimeout(this.timer);
    this.timer = setTimeout(
      () => this.fail(new Error("Dictation stop timed out")),
      STOP_TIMEOUT_MS,
    );
    if (this.ws?.readyState !== WebSocket.OPEN) {
      this.fail(new Error("Dictation connection closed"));
      return;
    }
    try {
      this.ws.send(JSON.stringify({ type: "stop" }));
    } catch {
      this.fail(new Error("Dictation connection failed"));
    }
  }

  /** Immediate teardown without waiting for the tail (unmount, disable). */
  cancel(): void {
    this.fail(new DOMException("Dictation cancelled", "AbortError"));
  }

  private fail(error: Error): void {
    if (this.closed) return;
    this.close();
    if (this.starting) this.starting.reject(error);
    else if (this.stopping) this.stopping.reject(error);
    else if (error.name !== "AbortError") this.events.onError(error);
  }

  private close(): void {
    this.closed = true;
    clearTimeout(this.timer);
    this.teardownAudio();
    this.ws?.close();
  }

  private teardownAudio(): void {
    if (this.audioReleased) return;
    this.audioReleased = true;
    if (this.workletNode) {
      this.workletNode.port.onmessage = null;
      this.workletNode.onprocessorerror = null;
      this.workletNode = undefined;
    }
    for (const track of this.mediaStream?.getTracks() ?? []) {
      track.onended = null;
      track.stop();
    }
    this.mediaStream = undefined;
    if (this.audioContext.state !== "closed") void this.audioContext.close();
  }
}
