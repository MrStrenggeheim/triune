// Modified for Triune.
// Exercise routing with a Web Speech constructor installed by default.
// DictationSession stands in for the server transport and microphone.

import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useRef, useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { useReplyDictation } from "@/hooks/useReplyDictation";
import { CapabilitiesContext } from "@/lib/CapabilitiesContext";
import { SERVER_INFO_OFFLINE_FALLBACK } from "@/lib/bootCapabilities";
import { FALLBACK_SERVER_INFO, type ServerInfo } from "@/lib/capabilities";
import { DictationCaptureError, type DictationSessionEvents } from "@/lib/dictation";
import { ComposerMicButton, type ComposerMicControl } from "./ComposerMicButton";

// Controllable DictationSession stand-in for the server-mode tests. The
// factory reads the mutable spies at call time, so each test installs its
// own behavior in beforeEach.
interface SessionStub {
  stop: () => Promise<string>;
  cancel: () => void;
}
let sessionStartMock: Mock<(events: DictationSessionEvents) => Promise<SessionStub>>;
let sessionStopMock: Mock<() => Promise<string>>;
let sessionCancelMock: Mock<() => void>;
let sessionEvents: DictationSessionEvents | null;

let unavailableReason: string | null;
vi.mock("@/lib/dictation", async (importOriginal) => {
  return {
    ...(await importOriginal<object>()),
    DictationSession: {
      get unavailableReason() {
        return unavailableReason;
      },
      start: (events: DictationSessionEvents) => sessionStartMock(events),
    },
  };
});

// Spy on the toast so tests can assert a failure is actually surfaced to the
// user, not just tucked into the button tooltip.
const showToastMock = vi.fn();
vi.mock("@/components/ui/toast", () => ({ showToast: (msg: unknown) => showToastMock(msg) }));

async function expectTooltip(trigger: HTMLElement, text: string) {
  fireEvent.focus(trigger);
  expect(await screen.findByRole("tooltip")).toHaveTextContent(text);
  fireEvent.blur(trigger);
}

function installDictationSession() {
  unavailableReason = null;
  sessionEvents = null;
  sessionStopMock = vi.fn(async () => "");
  sessionCancelMock = vi.fn();
  sessionStartMock = vi.fn(async (events: DictationSessionEvents) => {
    sessionEvents = events;
    return { stop: sessionStopMock, cancel: sessionCancelMock };
  });
}

/** Captured event handlers keyed by event type, fed by the fake recognition. */
let handlers: Record<string, (event: unknown) => void>;
let startSpy: ReturnType<typeof vi.fn>;
let stopSpy: ReturnType<typeof vi.fn>;
let recognitionLang: string | undefined;
/** Original navigator.mediaDevices descriptor, restored after each test. */
let originalMediaDevices: PropertyDescriptor | undefined;
/** Original navigator.language descriptor, restored after each test. */
let originalLanguage: PropertyDescriptor | undefined;

function installSpeechRecognition() {
  handlers = {};
  startSpy = vi.fn();
  stopSpy = vi.fn();
  recognitionLang = undefined;
  // A class (not an arrow fn) so `new Ctor()` is constructable — the component
  // does `new Ctor()` in its mount effect.
  class FakeRecognition {
    private language = "en-US";
    get lang() {
      return this.language;
    }
    set lang(value: string) {
      this.language = value;
      recognitionLang = value;
    }
    continuous = false;
    interimResults = false;
    start = startSpy;
    stop = stopSpy;
    addEventListener(type: string, handler: (event: unknown) => void) {
      handlers[type] = handler;
    }
    removeEventListener() {}
  }
  vi.stubGlobal("SpeechRecognition", FakeRecognition);
}

/** Build a SpeechRecognition `result` event carrying one final transcript. */
function resultEvent(transcript: string) {
  return {
    resultIndex: 0,
    results: { length: 1, 0: { length: 1, isFinal: true, 0: { transcript } } },
  };
}

beforeEach(() => {
  installSpeechRecognition();
  installDictationSession();
  // The visualizer's getUserMedia is best-effort; reject so no AudioContext
  // (unavailable in jsdom) is ever constructed. Capture the original descriptor
  // first so afterEach can restore it — otherwise this navigator stub leaks.
  originalMediaDevices = Object.getOwnPropertyDescriptor(navigator, "mediaDevices");
  originalLanguage = Object.getOwnPropertyDescriptor(navigator, "language");
  Object.defineProperty(navigator, "mediaDevices", {
    configurable: true,
    value: { getUserMedia: vi.fn().mockRejectedValue(new Error("no mic")) },
  });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
  // Restore navigator.mediaDevices so the stub never leaks to other test files.
  if (originalMediaDevices) {
    Object.defineProperty(navigator, "mediaDevices", originalMediaDevices);
  } else {
    delete (navigator as { mediaDevices?: unknown }).mediaDevices;
  }
  if (originalLanguage) {
    Object.defineProperty(navigator, "language", originalLanguage);
  } else {
    delete (navigator as { language?: unknown }).language;
  }
});

function renderBrowserMic(element: React.ReactElement) {
  return render(
    <CapabilitiesContext.Provider value={NO_DICTATION_INFO}>
      {element}
    </CapabilitiesContext.Provider>,
  );
}

describe("ComposerMicButton", () => {
  // TRIUNE-AUDIT-20261203-157
  it.skip("renders nothing when the browser has no SpeechRecognition support", () => {
    vi.stubGlobal("SpeechRecognition", undefined);
    vi.stubGlobal("webkitSpeechRecognition", undefined);
    const { container } = renderBrowserMic(<ComposerMicButton onTranscript={vi.fn()} />);
    expect(container).toBeEmptyDOMElement();
  });

  // TRIUNE-FULL-AUDIT-0b13f786a0be22
  it.skip("renders an idle, un-pressed dictation button when supported", () => {
    renderBrowserMic(<ComposerMicButton onTranscript={vi.fn()} />);
    const button = screen.getByRole("button", { name: "Voice dictation" });
    expect(button).toHaveAttribute("aria-pressed", "false");
  });

  // TRIUNE-FULL-AUDIT-e60be7c8cbff8a
  it.skip("allows a caller to override sizing without changing dictation state classes", () => {
    renderBrowserMic(<ComposerMicButton className="size-8 md:size-7" onTranscript={vi.fn()} />);
    const button = screen.getByRole("button", { name: "Voice dictation" });

    expect(button).toHaveClass("size-8", "md:size-7");
    expect(button).not.toHaveClass("size-9", "md:size-8");
    expect(button).toHaveAttribute("aria-pressed", "false");

    fireEvent.click(button);
    act(() => handlers.start?.({}));

    expect(button).toHaveAttribute("aria-pressed", "true");
    expect(button).toHaveClass("bg-muted/60", "hover:text-destructive");
  });

  // TRIUNE-FULL-AUDIT-66a3152d9b8bfb
  it.skip("defaults Web Speech to the browser language", () => {
    Object.defineProperty(navigator, "language", { configurable: true, value: "ja-JP" });

    renderBrowserMic(<ComposerMicButton onTranscript={vi.fn()} />);

    expect(recognitionLang).toBe("ja-JP");
  });

  // TRIUNE-FULL-AUDIT-13afefe7ac61fe
  it.skip("prefers an explicit language over the browser language", () => {
    Object.defineProperty(navigator, "language", { configurable: true, value: "ja-JP" });

    renderBrowserMic(<ComposerMicButton onTranscript={vi.fn()} lang="en-GB" />);

    expect(recognitionLang).toBe("en-GB");
  });

  // TRIUNE-FULL-AUDIT-83449e8cc2663d
  it.skip("falls back to en-US when the browser language is empty", () => {
    Object.defineProperty(navigator, "language", { configurable: true, value: "" });

    renderBrowserMic(<ComposerMicButton onTranscript={vi.fn()} />);

    expect(recognitionLang).toBe("en-US");
  });

  // TRIUNE-FULL-AUDIT-81a95bea103cba
  it.skip("starts recognition on click and reflects the recording state", () => {
    renderBrowserMic(<ComposerMicButton onTranscript={vi.fn()} />);
    const button = screen.getByRole("button", { name: "Voice dictation" });

    fireEvent.click(button);
    expect(startSpy).toHaveBeenCalledTimes(1);

    // The recognizer's "start" event flips the pressed state.
    act(() => handlers.start?.({}));
    expect(button).toHaveAttribute("aria-pressed", "true");
  });

  // TRIUNE-FULL-AUDIT-9f9d699c25764f
  it.skip("stops recognition on a second click once recording", () => {
    renderBrowserMic(<ComposerMicButton onTranscript={vi.fn()} />);
    const button = screen.getByRole("button", { name: "Voice dictation" });

    fireEvent.click(button);
    act(() => handlers.start?.({}));
    fireEvent.click(button);
    expect(stopSpy).toHaveBeenCalledTimes(1);
  });

  // TRIUNE-FULL-AUDIT-cf6fe0657a74f2
  it.skip("delivers the trimmed final transcript via onTranscript", () => {
    const onTranscript = vi.fn();
    renderBrowserMic(<ComposerMicButton onTranscript={onTranscript} />);
    fireEvent.click(screen.getByRole("button", { name: "Voice dictation" }));
    act(() => handlers.start?.({}));

    act(() => handlers.result?.(resultEvent("  hello world  ")));
    expect(onTranscript).toHaveBeenCalledWith("hello world");
  });

  // TRIUNE-FULL-AUDIT-d62b37daec36f1
  it.skip("does not emit a transcript while the composer is disabled", () => {
    const onTranscript = vi.fn();
    renderBrowserMic(<ComposerMicButton onTranscript={onTranscript} disabled />);
    // The button is disabled, but a late recognition result must still be
    // dropped by the disabled guard rather than reaching the callback.
    act(() => handlers.result?.(resultEvent("late words")));
    expect(onTranscript).not.toHaveBeenCalled();
  });

  // TRIUNE-FULL-AUDIT-2f598f990fbc12
  it.skip("surfaces a permission-denied error in the tooltip and a toast", async () => {
    renderBrowserMic(<ComposerMicButton onTranscript={vi.fn()} />);
    const button = screen.getByRole("button", { name: "Voice dictation" });

    act(() => handlers.error?.({ error: "not-allowed" }));
    const message = "Microphone access denied. Allow access and try again.";
    await expectTooltip(button, message);
    expect(showToastMock).toHaveBeenCalledWith(message);
    expect(sessionStartMock).not.toHaveBeenCalled();
  });

  // TRIUNE-FULL-AUDIT-5740d1a76de6ed
  it.skip("ignores routine no-speech/aborted errors (no tooltip change, no toast)", async () => {
    renderBrowserMic(<ComposerMicButton onTranscript={vi.fn()} />);
    const button = screen.getByRole("button", { name: "Voice dictation" });

    act(() => handlers.error?.({ error: "no-speech" }));
    await expectTooltip(button, "Voice dictation");
    expect(showToastMock).not.toHaveBeenCalled();
  });

  // TRIUNE-FULL-AUDIT-36c40c724a8ac9
  it.skip("snapshots via onVoiceStart when dictation begins", () => {
    const onVoiceStart = vi.fn();
    renderBrowserMic(<ComposerMicButton onTranscript={vi.fn()} onVoiceStart={onVoiceStart} />);
    fireEvent.click(screen.getByRole("button", { name: "Voice dictation" }));

    act(() => handlers.start?.({}));
    expect(onVoiceStart).toHaveBeenCalledTimes(1);
  });

  // TRIUNE-FULL-AUDIT-30e70c58dad170
  it.skip("Enter while listening stops dictation and keeps the text (no discard)", () => {
    const onVoiceDiscard = vi.fn();
    renderBrowserMic(<ComposerMicButton onTranscript={vi.fn()} onVoiceDiscard={onVoiceDiscard} />);
    fireEvent.click(screen.getByRole("button", { name: "Voice dictation" }));
    act(() => handlers.start?.({}));

    const e = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true });
    act(() => {
      window.dispatchEvent(e);
    });

    expect(stopSpy).toHaveBeenCalledTimes(1);
    expect(onVoiceDiscard).not.toHaveBeenCalled();
    expect(e.defaultPrevented).toBe(true);
  });

  // TRIUNE-FULL-AUDIT-4807178f06e996
  it.skip("Esc while listening stops dictation and discards the text", () => {
    const onVoiceDiscard = vi.fn();
    renderBrowserMic(<ComposerMicButton onTranscript={vi.fn()} onVoiceDiscard={onVoiceDiscard} />);
    fireEvent.click(screen.getByRole("button", { name: "Voice dictation" }));
    act(() => handlers.start?.({}));

    const e = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    act(() => {
      window.dispatchEvent(e);
    });

    expect(stopSpy).toHaveBeenCalledTimes(1);
    expect(onVoiceDiscard).toHaveBeenCalledTimes(1);
    expect(e.defaultPrevented).toBe(true);
  });

  // TRIUNE-FULL-AUDIT-5afc47368be7c9
  it.skip("drops a late transcript that arrives after an Esc discard", () => {
    const onTranscript = vi.fn();
    renderBrowserMic(<ComposerMicButton onTranscript={onTranscript} onVoiceDiscard={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: "Voice dictation" }));
    act(() => handlers.start?.({}));

    act(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    // A trailing final result races in before the recognizer's end event.
    act(() => handlers.result?.(resultEvent("trailing words")));

    expect(onTranscript).not.toHaveBeenCalled();
  });

  // TRIUNE-FULL-AUDIT-9cd0350477bd70
  it.skip("does not intercept Enter/Esc when not listening", () => {
    const onVoiceDiscard = vi.fn();
    renderBrowserMic(<ComposerMicButton onTranscript={vi.fn()} onVoiceDiscard={onVoiceDiscard} />);
    // Never started listening.
    const enter = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true });
    const esc = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    act(() => {
      window.dispatchEvent(enter);
      window.dispatchEvent(esc);
    });

    expect(stopSpy).not.toHaveBeenCalled();
    expect(onVoiceDiscard).not.toHaveBeenCalled();
    expect(enter.defaultPrevented).toBe(false);
    expect(esc.defaultPrevented).toBe(false);
  });
});

/** ServerInfo with dictation on; the other capabilities are irrelevant here. */
const DICTATION_INFO: ServerInfo = {
  accounts_enabled: false,
  single_user: false,
  login_url: null,
  needs_setup: false,
  managed_sandboxes_enabled: false,
  sandbox_provider: null,
  enabled_connections: [],
  sharing_mode: "on",
  public_sharing_enabled: true,
  server_version: "test",
  smart_routing_enabled: false,
  smart_routing_sources: { external: false, oss: false },
  features: {},
  harness_install_enabled: false,
  installable_harnesses: [],
  dictation_available: true,
};

const NO_DICTATION_INFO: ServerInfo = {
  ...DICTATION_INFO,
  dictation_available: false,
};

function renderServerMode(
  props: Partial<React.ComponentProps<typeof ComposerMicButton>> = {},
  info: ServerInfo = DICTATION_INFO,
) {
  vi.stubGlobal("SpeechRecognition", undefined);
  vi.stubGlobal("webkitSpeechRecognition", undefined);
  return renderMic(props, info);
}

function renderMic(
  props: Partial<React.ComponentProps<typeof ComposerMicButton>> = {},
  info: ServerInfo | "loading" = DICTATION_INFO,
) {
  return render(
    <CapabilitiesContext.Provider value={info}>
      <ComposerMicButton onTranscript={vi.fn()} {...props} />
    </CapabilitiesContext.Provider>,
  );
}

async function clickMic() {
  // toggle() kicks off the async DictationSession.start; flush it inside act.
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "Voice dictation" }));
  });
}

function DraftMic({ owner = "chat" }: { owner?: string }) {
  const [text, setText] = useState("alpha omega");
  const input = useRef<HTMLTextAreaElement>(null);
  const insert = useReplyDictation(owner, { text }, null, (_, next) => setText(next), input);
  return (
    <CapabilitiesContext.Provider value={DICTATION_INFO}>
      <textarea
        ref={input}
        onFocus={insert.noteFocus}
        value={text}
        onChange={(event) => setText(event.target.value)}
      />
      <ComposerMicButton
        onVoiceStart={insert.begin}
        onVoiceDiscard={insert.discard}
        onTranscript={insert.appendFinal}
        onInterim={insert.replaceInterim}
      />
    </CapabilitiesContext.Provider>
  );
}

describe("ComposerMicButton (server dictation)", () => {
  it.each([
    ["interrupted", "alpha server omega"],
    ["empty", "alpha omega"],
    ["final", "alpha final omega"],
    ["typed", "my correction"],
    ["changed owner", "alpha server omega"],
  ])("settles the draft at the caret after Stop (%s)", async (outcome, expected) => {
    let finish!: (tail: string) => void;
    let interrupt!: (error: Error) => void;
    sessionStopMock.mockReturnValueOnce(
      new Promise((resolve, reject) => {
        finish = resolve;
        interrupt = reject;
      }),
    );
    const view = render(<DraftMic />);
    const input = screen.getByRole<HTMLTextAreaElement>("textbox");
    act(() => input.focus());
    input.setSelectionRange(5, 5);
    await clickMic();
    act(() => sessionEvents?.onPartial("server"));
    expect(input).toHaveValue("alpha server omega");
    await clickMic();
    if (outcome === "typed") fireEvent.change(input, { target: { value: "my correction" } });
    if (outcome === "changed owner") view.rerender(<DraftMic owner="another" />);
    await act(async () => {
      if (outcome === "interrupted" || outcome === "typed") interrupt(new Error("lost"));
      else finish(outcome === "empty" ? "" : "final");
    });
    expect(input).toHaveValue(expected);
    expect(startSpy).not.toHaveBeenCalled();
    expect(showToastMock).toHaveBeenCalledTimes(
      outcome === "interrupted" || outcome === "typed" ? 1 : 0,
    );
  });

  it("explains unavailable capture and gates click, shortcut and native start together", async () => {
    unavailableReason = "Microphone unavailable";
    const controlRef = { current: null as ComposerMicControl | null };
    const onStateChange = vi.fn();
    renderMic({ controlRef, onStateChange, enableHotkey: true });
    const button = screen.getByRole("button", { name: "Voice dictation" });
    expect(button).toBeDisabled();
    expect(onStateChange).toHaveBeenLastCalledWith({ available: false, phase: "idle" });
    await expectTooltip(screen.getByRole("group", { name: "Voice dictation" }), unavailableReason);
    fireEvent.click(button);
    fireEvent.keyDown(window, { code: "KeyV", ctrlKey: true, altKey: true });
    expect(controlRef.current?.start()).toBe(false);
    expect(sessionStartMock).not.toHaveBeenCalled();
    expect(startSpy).not.toHaveBeenCalled();
  });

  it("warns about stalled capture, then retries on the server without a second mic", async () => {
    let stall!: (error: Error) => void;
    sessionStartMock.mockReturnValueOnce(
      new Promise((_, reject) => {
        stall = reject;
      }),
    );
    const onStateChange = vi.fn();
    renderMic({ onStateChange });
    await clickMic();
    await act(async () => stall(new DictationCaptureError()));
    expect(onStateChange.mock.calls.map(([state]) => state.phase)).toEqual([
      "idle",
      "starting",
      "idle",
    ]);
    expect(showToastMock).toHaveBeenCalledWith(expect.stringMatching(/microphone/i));
    await clickMic();
    expect(onStateChange).toHaveBeenLastCalledWith({ available: true, phase: "listening" });
    expect(navigator.mediaDevices.getUserMedia).not.toHaveBeenCalled();
    expect(startSpy).not.toHaveBeenCalled();
  });

  it("keeps cancellation pending until a slow handshake releases its microphone", async () => {
    let ready!: (session: SessionStub) => void;
    sessionStartMock.mockReturnValueOnce(
      new Promise((resolve) => {
        ready = resolve;
      }),
    );
    const onStateChange = vi.fn();
    const onTranscript = vi.fn();
    renderMic({ onTranscript, onStateChange });
    await clickMic();
    expect(onStateChange).toHaveBeenLastCalledWith({ available: true, phase: "starting" });
    await clickMic();
    expect(onStateChange).toHaveBeenLastCalledWith({ available: true, phase: "stopping" });
    expect(sessionStartMock.mock.calls[0][0].signal?.aborted).toBe(true);
    await act(async () => ready({ stop: sessionStopMock, cancel: sessionCancelMock }));
    expect(sessionCancelMock).toHaveBeenCalledOnce();
    expect(onStateChange).toHaveBeenLastCalledWith({ available: true, phase: "idle" });
    act(() => sessionStartMock.mock.calls[0][0].onFinal("late"));
    expect(onTranscript).not.toHaveBeenCalled();
  });

  it("drops a final after an owner change while Stop is flushing", async () => {
    let finish!: (tail: string) => void;
    sessionStopMock.mockReturnValueOnce(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    const transcript = vi.fn();
    const owner = (key: string) => (
      <CapabilitiesContext.Provider value={DICTATION_INFO}>
        <ComposerMicButton key={key} onTranscript={transcript} />
      </CapabilitiesContext.Provider>
    );
    const view = render(owner("first"));
    await clickMic();
    await clickMic();
    view.rerender(owner("second"));
    expect(sessionCancelMock).toHaveBeenCalledOnce();
    await act(async () => finish("late"));
    act(() => sessionEvents?.onFinal("late frame"));
    expect(transcript).not.toHaveBeenCalled();
  });

  it("waits for a successful probe before enabling the mic or shortcut", async () => {
    const mic = <ComposerMicButton enableHotkey onTranscript={vi.fn()} />;
    const { rerender } = renderMic({ enableHotkey: true }, "loading");
    const shortcut = () => fireEvent.keyDown(window, { code: "KeyV", ctrlKey: true, altKey: true });
    for (const info of ["loading", SERVER_INFO_OFFLINE_FALLBACK, FALLBACK_SERVER_INFO] as const) {
      rerender(<CapabilitiesContext.Provider value={info}>{mic}</CapabilitiesContext.Provider>);
      expect(screen.queryByRole("button", { name: "Voice dictation" })).toBeNull();
      shortcut();
    }
    expect(sessionStartMock).not.toHaveBeenCalled();
    expect(startSpy).not.toHaveBeenCalled();
    rerender(
      <CapabilitiesContext.Provider value={DICTATION_INFO}>{mic}</CapabilitiesContext.Provider>,
    );
    await act(async () => {
      shortcut();
    });
    expect(sessionStartMock).toHaveBeenCalledTimes(1);
    expect(startSpy).not.toHaveBeenCalled();
  });

  it("streams server speech, flushes on Enter and discards on Escape with Web Speech present", async () => {
    const onTranscript = vi.fn();
    const onInterim = vi.fn();
    const onVoiceDiscard = vi.fn();
    sessionStopMock.mockResolvedValue("tail");
    renderMic({ onTranscript, onInterim, onVoiceDiscard });
    await clickMic();
    expect(recognitionLang).toBeUndefined();
    act(() => sessionEvents?.onPartial("hel"));
    expect(onInterim).toHaveBeenCalledWith("hel");
    act(() => sessionEvents?.onFinal("hello"));
    await act(async () => {
      fireEvent.keyDown(window, { key: "Enter" });
    });
    expect(onTranscript.mock.calls).toEqual([["hello"], ["tail"]]);
    await clickMic();
    const cancelled = sessionEvents;
    fireEvent.keyDown(window, { key: "Escape" });
    expect(sessionCancelMock).toHaveBeenCalledTimes(1);
    expect(onVoiceDiscard).toHaveBeenCalledTimes(1);
    await clickMic();
    act(() => cancelled?.onFinal("stale"));
    expect(onTranscript).toHaveBeenCalledTimes(2);
    expect(sessionStartMock).toHaveBeenCalledTimes(3);
    expect(startSpy).not.toHaveBeenCalled();
  });

  it("reports denial and stream failures without switching engines on retry", async () => {
    vi.stubGlobal("webkitSpeechRecognition", Reflect.get(window, "SpeechRecognition"));
    vi.stubGlobal("SpeechRecognition", undefined);
    sessionStartMock.mockRejectedValueOnce(new DOMException("denied", "NotAllowedError"));
    const onTranscript = vi.fn();
    renderMic({ onTranscript });
    await clickMic();
    expect(showToastMock).toHaveBeenCalledWith(expect.stringMatching(/microphone access denied/i));
    expect(navigator.mediaDevices.getUserMedia).not.toHaveBeenCalled();
    await clickMic();
    act(() => {
      sessionEvents?.onPartial("still here");
      sessionEvents?.onError(new Error("connection lost"));
    });
    expect(onTranscript).toHaveBeenCalledWith("still here");
    expect(showToastMock).toHaveBeenCalledTimes(2);
    await clickMic();
    expect(sessionStartMock).toHaveBeenCalledTimes(3);
    expect(startSpy).not.toHaveBeenCalled();
  });

  it("cancels a late handshake when the composer closes during startup", async () => {
    let ready!: (session: SessionStub) => void;
    sessionStartMock.mockReturnValueOnce(
      new Promise<SessionStub>((resolve) => {
        ready = resolve;
      }),
    );
    const { unmount } = renderMic();
    await clickMic();
    expect(screen.getByRole("button", { name: "Voice dictation" })).toHaveAttribute(
      "aria-busy",
      "true",
    );
    await clickMic();
    expect(sessionStartMock).toHaveBeenCalledOnce();
    unmount();
    await act(async () => ready({ stop: sessionStopMock, cancel: sessionCancelMock }));
    expect(sessionCancelMock).toHaveBeenCalledOnce();
    expect(startSpy).not.toHaveBeenCalled();
  });

  it("keeps the last partial and unlocks the mic when stopping fails", async () => {
    const onTranscript = vi.fn();
    sessionStopMock.mockRejectedValueOnce(new Error("lost connection"));
    renderMic({ onTranscript });
    await clickMic();
    act(() => sessionEvents?.onPartial("last words"));
    await clickMic();
    expect(onTranscript).toHaveBeenCalledWith("last words");
    expect(showToastMock).toHaveBeenCalledOnce();
    await clickMic();
    expect(sessionStartMock).toHaveBeenCalledTimes(2);
    expect(startSpy).not.toHaveBeenCalled();
  });

  it("retains a final during a failed Stop without duplicating its partial or sending", async () => {
    const onTranscript = vi.fn();
    const submit = vi.fn();
    sessionStopMock.mockImplementationOnce(async () => {
      sessionEvents?.onFinal("Last words.");
      throw new Error("closed");
    });
    render(
      <CapabilitiesContext.Provider value={DICTATION_INFO}>
        <form onSubmit={submit}>
          <ComposerMicButton onTranscript={onTranscript} />
        </form>
      </CapabilitiesContext.Provider>,
    );
    await clickMic();
    act(() => sessionEvents?.onPartial("last"));
    await act(async () => {
      expect(fireEvent.keyDown(window, { key: "Enter" })).toBe(false);
    });
    act(() => sessionEvents?.onFinal("late"));
    expect(onTranscript.mock.calls).toEqual([["Last words."]]);
    expect(showToastMock).toHaveBeenCalledOnce();
    expect(submit).not.toHaveBeenCalled();
    expect(startSpy).not.toHaveBeenCalled();
  });

  it("uses browser finals only when the server reports no engine", async () => {
    const onTranscript = vi.fn();
    renderMic({ onTranscript }, NO_DICTATION_INFO);
    await clickMic();
    expect(startSpy).toHaveBeenCalledOnce();
    act(() => {
      handlers.start({});
      handlers.result(resultEvent("  voice  "));
      handlers.error({ error: "not-allowed" });
    });
    expect(onTranscript).toHaveBeenCalledWith("voice");
    expect(showToastMock).toHaveBeenCalledOnce();
    expect(sessionStartMock).not.toHaveBeenCalled();
  });

  // TRIUNE-FULL-AUDIT-be202d3bb28bb4
  it.skip("renders the button when the server advertises dictation", () => {
    renderServerMode();
    expect(screen.getByRole("button", { name: "Voice dictation" })).toBeInTheDocument();
  });

  // TRIUNE-FULL-AUDIT-8467ad31cc9e24
  it.skip("renders nothing when neither Web Speech nor the server can help", () => {
    const { container } = renderServerMode({}, NO_DICTATION_INFO);
    expect(container).toBeEmptyDOMElement();
  });

  // TRIUNE-FULL-AUDIT-1f98127f53cedb
  it.skip("starts a session on click and reflects the recording state", async () => {
    renderServerMode();
    await clickMic();
    expect(sessionStartMock).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("button", { name: "Voice dictation" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
  });

  // TRIUNE-FULL-AUDIT-1906a6a63c7afc
  it.skip("shows a connecting state during the handshake, then flips to listening", async () => {
    // Hold the handshake open so the connecting window is observable (the real
    // first take cold-loads the model for up to ~40s).
    let resolveStart!: (s: SessionStub) => void;
    sessionStartMock = vi.fn((events: DictationSessionEvents) => {
      sessionEvents = events;
      return new Promise<SessionStub>((resolve) => {
        resolveStart = resolve;
      });
    });
    renderServerMode();
    const button = screen.getByRole("button", { name: "Voice dictation" });

    await act(async () => {
      fireEvent.click(button);
    });
    // Handshake in flight: busy, not yet pressed (no audio is flowing).
    expect(button).toHaveAttribute("aria-busy", "true");
    expect(button).toHaveAttribute("aria-pressed", "false");
    await expectTooltip(button, "Starting voice input…");

    await act(async () => {
      resolveStart({ stop: sessionStopMock, cancel: sessionCancelMock });
    });
    // Ready: the take is live and the spinner is gone.
    expect(button).toHaveAttribute("aria-busy", "false");
    expect(button).toHaveAttribute("aria-pressed", "true");
  });

  // TRIUNE-FULL-AUDIT-dde1c3e6cb449d
  it.skip("routes partials to onInterim and finals to onTranscript", async () => {
    const onTranscript = vi.fn();
    const onInterim = vi.fn();
    renderServerMode({ onTranscript, onInterim });
    await clickMic();

    act(() => sessionEvents?.onPartial("hello wor"));
    expect(onInterim).toHaveBeenCalledWith("hello wor");
    expect(onTranscript).not.toHaveBeenCalled();

    act(() => sessionEvents?.onFinal("Hello, world."));
    expect(onTranscript).toHaveBeenCalledWith("Hello, world.");
  });

  // TRIUNE-FULL-AUDIT-b23c29b0f3128b
  it.skip("stop click flushes the tail into onTranscript", async () => {
    const onTranscript = vi.fn();
    sessionStopMock = vi.fn(async () => "tail words");
    renderServerMode({ onTranscript });
    await clickMic();
    await clickMic();

    expect(sessionStopMock).toHaveBeenCalledTimes(1);
    expect(onTranscript).toHaveBeenCalledWith("tail words");
    expect(screen.getByRole("button", { name: "Voice dictation" })).toHaveAttribute(
      "aria-pressed",
      "false",
    );
  });

  // TRIUNE-FULL-AUDIT-d03effd05f6882
  it.skip("stop with an empty tail clears the interim region instead", async () => {
    const onTranscript = vi.fn();
    const onInterim = vi.fn();
    renderServerMode({ onTranscript, onInterim });
    await clickMic();
    await clickMic();

    expect(onTranscript).not.toHaveBeenCalled();
    expect(onInterim).toHaveBeenCalledWith("");
  });

  // TRIUNE-FULL-AUDIT-f19280a8262ea2
  it.skip("surfaces mic permission denial in the tooltip and a toast", async () => {
    sessionStartMock = vi.fn(async () => {
      throw new DOMException("denied", "NotAllowedError");
    });
    renderServerMode();
    await clickMic();
    const message = "Microphone access denied. Allow access and try again.";
    await expectTooltip(screen.getByRole("button", { name: "Voice dictation" }), message);
    expect(showToastMock).toHaveBeenCalledWith(message);
  });

  // TRIUNE-FULL-AUDIT-43f55c176fd245
  it.skip("a mid-take transport error resets state and surfaces the failure", async () => {
    const onInterim = vi.fn();
    renderServerMode({ onInterim });
    await clickMic();

    act(() => sessionEvents?.onError(new Error("dictation failed")));
    const button = screen.getByRole("button", { name: "Voice dictation" });
    expect(button).toHaveAttribute("aria-pressed", "false");
    await expectTooltip(button, "Voice input was interrupted");
    expect(showToastMock).toHaveBeenCalledOnce();
    // No partial was in flight, so the interim region is just cleared.
    expect(onInterim).toHaveBeenCalledWith("");
  });

  // TRIUNE-FULL-AUDIT-2c321989b9b251
  it.skip("preserves an in-flight partial when a take crashes", async () => {
    const onTranscript = vi.fn();
    const onInterim = vi.fn();
    renderServerMode({ onTranscript, onInterim });
    await clickMic();

    // The user has spoken; a partial is showing but hasn't finalized.
    act(() => sessionEvents?.onPartial("half a sentence"));
    onInterim.mockClear();

    act(() => sessionEvents?.onError(new Error("dictation failed")));
    // The partial is pinned as a final rather than blanked, so the words survive.
    expect(onTranscript).toHaveBeenCalledWith("half a sentence");
    expect(onInterim).not.toHaveBeenCalledWith("");
  });

  // TRIUNE-FULL-AUDIT-32629ab23f313e
  it.skip.each(["SpeechRecognition", "webkitSpeechRecognition"])(
    "uses the server on successive takes despite %s",
    async (name) => {
      const ctor = Reflect.get(window, "SpeechRecognition");
      vi.stubGlobal("SpeechRecognition", undefined);
      vi.stubGlobal(name, ctor);
      renderMic();
      await clickMic();
      await clickMic();
      await clickMic();
      expect(sessionStartMock).toHaveBeenCalledTimes(2);
      expect(startSpy).not.toHaveBeenCalled();
    },
  );

  // TRIUNE-FULL-AUDIT-090ceeccbfea69
  it.skip("reports a busy server distinctly from a broken one", async () => {
    const { DictationBusyError } = await import("@/lib/dictation");
    sessionStartMock = vi.fn(async () => {
      throw new DictationBusyError("at capacity");
    });
    renderServerMode();
    await clickMic();
    await expectTooltip(
      screen.getByRole("button", { name: "Voice dictation" }),
      "Voice input is busy. Please try again shortly.",
    );
  });

  // TRIUNE-FULL-AUDIT-60418f472745b6
  it.skip.each(["network", "service-not-allowed"])("reports %s without a server", async (error) => {
    render(
      <CapabilitiesContext.Provider value={NO_DICTATION_INFO}>
        <ComposerMicButton onTranscript={vi.fn()} />
      </CapabilitiesContext.Provider>,
    );
    const button = screen.getByRole("button", { name: "Voice dictation" });
    fireEvent.click(button);
    await act(async () => handlers.error?.({ error }));
    expect(sessionStartMock).not.toHaveBeenCalled();
    await expectTooltip(button, "Voice input isn't available on this device.");
    expect(showToastMock).toHaveBeenCalledWith("Voice input isn't available on this device.");
  });

  // TRIUNE-FULL-AUDIT-807b96d5e1f8ec
  it.skip("cancels the session when the composer goes disabled mid-take", async () => {
    const { rerender } = renderServerMode();
    await clickMic();

    rerender(
      <CapabilitiesContext.Provider value={DICTATION_INFO}>
        <ComposerMicButton onTranscript={vi.fn()} disabled />
      </CapabilitiesContext.Provider>,
    );
    expect(sessionCancelMock).toHaveBeenCalledTimes(1);
  });

  // TRIUNE-FULL-AUDIT-0976e213c0685c
  it.skip("fires onVoiceStart when a server take begins", async () => {
    const onVoiceStart = vi.fn();
    renderServerMode({ onVoiceStart });
    await clickMic();
    expect(onVoiceStart).toHaveBeenCalledTimes(1);
  });

  // TRIUNE-FULL-AUDIT-a89fef018941ac
  it.skip("in Electron goes straight to the server, skipping the doomed Web Speech take", async () => {
    (window as unknown as Record<string, unknown>).triuneDesktop = { kind: "electron" };
    try {
      render(
        <CapabilitiesContext.Provider value={DICTATION_INFO}>
          <ComposerMicButton onTranscript={vi.fn()} />
        </CapabilitiesContext.Provider>,
      );
      await clickMic();

      // Server path taken directly; the Web Speech recognizer never started.
      expect(sessionStartMock).toHaveBeenCalledTimes(1);
      expect(startSpy).not.toHaveBeenCalled();
      expect(screen.getByRole("button", { name: "Voice dictation" })).toHaveAttribute(
        "aria-pressed",
        "true",
      );
    } finally {
      delete (window as unknown as Record<string, unknown>).triuneDesktop;
    }
  });

  // TRIUNE-FULL-AUDIT-34ce877962d15e
  it.skip("Enter while listening ends the server take via stop (keeps the tail)", async () => {
    const onVoiceDiscard = vi.fn();
    sessionStopMock = vi.fn(async () => "tail words");
    renderServerMode({ onVoiceDiscard });
    await clickMic();

    const e = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true });
    await act(async () => {
      window.dispatchEvent(e);
    });

    expect(sessionStopMock).toHaveBeenCalledTimes(1);
    expect(sessionCancelMock).not.toHaveBeenCalled();
    expect(onVoiceDiscard).not.toHaveBeenCalled();
    expect(e.defaultPrevented).toBe(true);
  });

  // TRIUNE-FULL-AUDIT-dea344983879ec
  it.skip("Esc while listening cancels the server take and discards, dropping late results", async () => {
    const onTranscript = vi.fn();
    const onInterim = vi.fn();
    const onVoiceDiscard = vi.fn();
    renderServerMode({ onTranscript, onInterim, onVoiceDiscard });
    await clickMic();

    const e = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    act(() => {
      window.dispatchEvent(e);
    });

    expect(sessionCancelMock).toHaveBeenCalledTimes(1);
    expect(sessionStopMock).not.toHaveBeenCalled();
    expect(onVoiceDiscard).toHaveBeenCalledTimes(1);
    expect(e.defaultPrevented).toBe(true);

    // A partial/final racing in after the cancel must not repopulate the
    // composer the parent just reverted.
    onInterim.mockClear();
    onTranscript.mockClear();
    act(() => {
      sessionEvents?.onPartial("late partial");
      sessionEvents?.onFinal("late final");
    });
    expect(onInterim).not.toHaveBeenCalled();
    expect(onTranscript).not.toHaveBeenCalled();
  });
});
