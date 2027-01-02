// Modified for Triune.
import { afterEach, describe, expect, it, vi } from "vitest";
import { DictationCaptureError, DictationSession, parseDictationEvent } from "./dictation";

// Keep real session sequencing, replacing only the device, worklet and socket.
function capture() {
  vi.useFakeTimers();
  const stop = vi.fn();
  const getUserMedia = vi.fn(async () => ({ getTracks: () => [{ stop }] }));
  const resume = vi.fn(async () => {});
  const close = vi.fn(async () => {});
  const connect = vi.fn();
  const analyser = {};
  const port = {
    postMessage: vi.fn(),
    onmessage: null as null | ((event: { data: Int16Array | null }) => void),
  };
  class Context {
    state = "suspended";
    resume = resume;
    close = close;
    get audioWorklet() {
      return { addModule: async () => {} };
    }
    createMediaStreamSource = () => ({ connect });
    createGain = () => ({ gain: {}, connect });
    createAnalyser = () => analyser;
  }
  class Socket {
    static OPEN = 1;
    readyState = Socket.OPEN;
    send = vi.fn();
    close = vi.fn();
    onmessage?: (event: { data: string }) => void;
    onclose?: (event: { code: number }) => void;
    constructor() {
      sockets.push(this);
    }
  }
  const sockets: Socket[] = [];
  vi.stubGlobal("navigator", { mediaDevices: { getUserMedia } });
  vi.stubGlobal("AudioContext", Context);
  vi.stubGlobal(
    "AudioWorkletNode",
    class {
      port = port;
      connect = connect;
    },
  );
  vi.stubGlobal("WebSocket", Socket);
  vi.stubGlobal(
    "URL",
    class extends URL {
      static override createObjectURL = () => "blob:synthetic";
    },
  );
  const controller = new AbortController();
  const events = {
    onError: vi.fn(),
    onPartial: vi.fn(),
    onFinal: vi.fn(),
    signal: controller.signal,
  };
  const receive = (type: string, text = "") =>
    sockets[0].onmessage?.({ data: JSON.stringify({ type, text }) });
  const frame = (data: Int16Array | null) => port.onmessage?.({ data });
  const start = () => DictationSession.start(events);
  const ready = async () => {
    await vi.advanceTimersByTimeAsync(0);
    receive("ready");
    await vi.advanceTimersByTimeAsync(0);
  };
  const listen = async () => {
    const pending = start();
    await ready();
    frame(new Int16Array(1600));
    return pending;
  };
  return {
    events,
    start,
    ready,
    listen,
    frame,
    receive,
    controller,
    getUserMedia,
    resume,
    analyser,
    get socket() {
      return sockets[0];
    },
    expectReleased() {
      expect(close).toHaveBeenCalledOnce();
      expect(stop).toHaveBeenCalledOnce();
      expect(sockets[0].close).toHaveBeenCalledOnce();
      expect(vi.getTimerCount()).toBe(0);
    },
  };
}

describe("DictationSession", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it.each(["navigator", "AudioContext", "AudioWorkletNode", "WebSocket", "isSecureContext"])(
    "blocks capture before requesting a track without %s",
    async (api) => {
      const take = capture();
      vi.stubGlobal(api, api === "isSecureContext" ? false : undefined);
      expect(DictationSession.unavailableReason).toBeTruthy();
      await expect(take.start()).rejects.toBeInstanceOf(DictationCaptureError);
      expect(take.getUserMedia).not.toHaveBeenCalled();
    },
  );

  it("resumes in the starting gesture, waits for real PCM and detects a later stall", async () => {
    const take = capture();
    const listening = vi.fn();
    const pending = take.start().then((session) => {
      listening();
      return session;
    });
    expect(take.resume).toHaveBeenCalledOnce();
    await take.ready();
    take.frame(new Int16Array());
    await vi.advanceTimersByTimeAsync(1000);
    expect(listening).not.toHaveBeenCalled();
    const silent = new Int16Array(1600);
    take.frame(silent);
    expect((await pending).analyser).toBe(take.analyser);
    expect(take.socket.send).toHaveBeenCalledWith(silent.buffer);
    expect(take.getUserMedia).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(2000);
    take.frame(silent);
    await vi.advanceTimersByTimeAsync(2000);
    expect(take.events.onError).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(2000);
    expect(take.events.onError).toHaveBeenCalledWith(expect.any(DictationCaptureError));
    take.expectReleased();
  });

  it("fails closed when resume never settles and no worklet frames arrive", async () => {
    const take = capture();
    take.resume.mockReturnValue(new Promise(() => {}));
    const rejected = expect(take.start()).rejects.toBeInstanceOf(DictationCaptureError);
    await take.ready();
    await vi.advanceTimersByTimeAsync(4000);
    await rejected;
    expect(take.socket.send).not.toHaveBeenCalled();
    expect(take.events.onError).not.toHaveBeenCalled();
    take.expectReleased();
  });

  it("cancels while waiting for the engine and ignores a late ready", async () => {
    const take = capture();
    const pending = take.start();
    await vi.advanceTimersByTimeAsync(0);
    take.controller.abort();
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    await take.ready();
    take.frame(new Int16Array(1600));
    expect(take.socket.send).not.toHaveBeenCalled();
    take.expectReleased();
  });

  it.each(["during flush", "after stop", "timeout"])(
    "rejects an interrupted Stop (%s) and ignores a late tail",
    async (fault) => {
      const take = capture();
      const session = await take.listen();
      const rejected = expect(session.stop()).rejects.toThrow();
      if (fault !== "during flush") take.frame(null);
      if (fault === "timeout") await vi.advanceTimersByTimeAsync(16_000);
      else take.socket.onclose?.({ code: 1000 });
      await rejected;
      take.receive("final", "late");
      take.receive("stopped", "late");
      expect(take.events.onFinal).not.toHaveBeenCalled();
      expect(take.events.onError).not.toHaveBeenCalled();
      take.expectReleased();
    },
  );

  it.each(["", "tail"])(
    "flushes the last chunk and respects acknowledged tail %j",
    async (tail) => {
      const take = capture();
      const session = await take.listen();
      const stopped = session.stop();
      const last = new Int16Array([2, 1]);
      take.frame(last);
      take.frame(null);
      expect(take.socket.send.mock.calls.slice(1)).toEqual([
        [last.buffer],
        [JSON.stringify({ type: "stop" })],
      ]);
      take.receive("final", "first");
      take.receive("stopped", tail);
      take.socket.onclose?.({ code: 1000 });
      await expect(stopped).resolves.toBe(tail);
      expect(take.events.onFinal).toHaveBeenCalledWith("first");
      expect(take.events.onError).not.toHaveBeenCalled();
      take.expectReleased();
    },
  );
});

describe("parseDictationEvent", () => {
  // TRIUNE-FULL-AUDIT-565bdd6237f524
  it.skip("parses the transcript event shapes", () => {
    expect(parseDictationEvent('{"type":"ready"}')).toEqual({ type: "ready" });
    expect(parseDictationEvent('{"type":"partial","text":"hel"}')).toEqual({
      type: "partial",
      text: "hel",
    });
    expect(parseDictationEvent('{"type":"final","text":"hello."}')).toEqual({
      type: "final",
      text: "hello.",
    });
    expect(parseDictationEvent('{"type":"stopped","text":""}')).toEqual({
      type: "stopped",
      text: "",
    });
    expect(parseDictationEvent('{"type":"error","message":"boom"}')).toEqual({
      type: "error",
      message: "boom",
    });
  });

  // TRIUNE-FULL-AUDIT-f175f8f176128d
  it.skip("returns null for malformed or unknown frames", () => {
    expect(parseDictationEvent("not json")).toBeNull();
    expect(parseDictationEvent("42")).toBeNull();
    expect(parseDictationEvent("null")).toBeNull();
    expect(parseDictationEvent('{"type":"future-thing"}')).toBeNull();
    // Known types with a missing/mistyped payload are dropped, not crashed on.
    expect(parseDictationEvent('{"type":"partial"}')).toBeNull();
    expect(parseDictationEvent('{"type":"partial","text":7}')).toBeNull();
    expect(parseDictationEvent('{"type":"error"}')).toBeNull();
  });
});
