// Modified for Triune.
"use client";

import { ComposerActionButton } from "@/components/composer/ComposerActionButton";
import { DisabledActionTooltip } from "@/components/DisabledActionTooltip";
import { showToast } from "@/components/ui/toast";
import { useVoiceDictationHotkey } from "@/hooks/useVoiceDictationHotkey";
import { SERVER_INFO_OFFLINE_FALLBACK } from "@/lib/bootCapabilities";
import { FALLBACK_SERVER_INFO } from "@/lib/capabilities";
import { useServerInfo } from "@/lib/CapabilitiesContext";
import { DictationBusyError, DictationCaptureError, DictationSession } from "@/lib/dictation";
import { cn } from "@/lib/utils";
import { Loader2Icon, MicIcon, SquareIcon } from "lucide-react";
import {
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
  type Ref,
} from "react";

// Local-only types; speech-input.tsx already augments Window globally.
interface SpeechRecognitionLike {
  continuous: boolean;
  interimResults: boolean;
  lang: string;
  start: () => void;
  stop: () => void;
  addEventListener: (type: string, listener: (event: Event) => void) => void;
  removeEventListener: (type: string, listener: (event: Event) => void) => void;
}

interface SpeechRecognitionEventLike extends Event {
  results: {
    readonly length: number;
    [index: number]: {
      readonly length: number;
      [index: number]: { transcript: string };
      isFinal: boolean;
    };
  };
  resultIndex: number;
}

interface SpeechRecognitionErrorEventLike extends Event {
  error: string;
}

type SpeechRecognitionCtor = new () => SpeechRecognitionLike;

const getRecognitionCtor = (): SpeechRecognitionCtor | null => {
  if (typeof window === "undefined") return null;
  const w = window as unknown as {
    SpeechRecognition?: SpeechRecognitionCtor;
    webkitSpeechRecognition?: SpeechRecognitionCtor;
  };
  return w.SpeechRecognition ?? w.webkitSpeechRecognition ?? null;
};

const getDefaultDictationLang = (): string => {
  if (typeof navigator === "undefined") return "en-US";
  try {
    return navigator.language || "en-US";
  } catch {
    return "en-US";
  }
};

// FFT bin ranges per bar, weighted toward voice frequencies (~100Hz–3kHz).
const BAR_BINS: readonly (readonly [number, number])[] = [
  [1, 3],
  [3, 6],
  [6, 10],
  [10, 16],
];

const BAR_BASELINE = 0.2;

export interface ComposerMicState {
  available: boolean;
  phase: "idle" | "starting" | "listening" | "stopping";
}

export interface ComposerMicControl {
  start: () => boolean;
}

export interface ComposerMicButtonProps {
  controlRef?: Ref<ComposerMicControl>;
  onStateChange?: (state: ComposerMicState) => void;
  onTranscript: (text: string) => void;
  className?: string;
  /**
   * Streaming partial transcripts (server dictation only): called with the
   * revisable in-progress utterance as it forms, and with "" when the take
   * ends without finalizing it. Utterances that do finalize arrive via
   * onTranscript, which supersedes the pending interim. When absent, the
   * server path still works but only finals are inserted — the same
   * behavior the Web Speech path has always had.
   */
  onInterim?: (text: string) => void;
  disabled?: boolean;
  lang?: string;
  /** Bind the global ⌘⌥V dictation hotkey to this mic. Enable on exactly one
   *  mounted mic (the primary composer) so two don't fight for the device. */
  enableHotkey?: boolean;
  /** Fired when dictation begins. The parent should snapshot the composer text
   *  here so {@link onVoiceDiscard} can revert to it. */
  onVoiceStart?: () => void;
  /** Fired when Esc ends dictation. The parent should restore the text it
   *  snapshotted in {@link onVoiceStart}, discarding what was dictated. */
  onVoiceDiscard?: () => void;
}

/** getUserMedia permission failures, distinct from transport failures. */
const isPermissionError = (error: unknown): boolean =>
  error instanceof DOMException &&
  (error.name === "NotAllowedError" || error.name === "SecurityError");

const captureWarning = "No microphone audio. Check your microphone and try again.";
const interruptedWarning = "Voice input was interrupted. Check your draft and try again.";

export const ComposerMicButton = ({
  controlRef,
  onStateChange,
  onTranscript,
  className,
  onInterim,
  disabled,
  lang = getDefaultDictationLang(),
  enableHotkey = false,
  onVoiceStart,
  onVoiceDiscard,
}: ComposerMicButtonProps) => {
  const serverInfo = useServerInfo();
  const serverAvailable = serverInfo !== "loading" && serverInfo.dictation_available;
  // Both probe failure and the boot timeout supply synthetic "off" values.
  // Only a successful probe can authorize sending speech to a browser service.
  const browserAllowed =
    serverInfo !== "loading" &&
    serverInfo !== SERVER_INFO_OFFLINE_FALLBACK &&
    serverInfo !== FALLBACK_SERVER_INFO &&
    !serverAvailable;
  const Ctor = browserAllowed ? getRecognitionCtor() : null;
  const unavailable = serverAvailable ? DictationSession.unavailableReason : null;
  const [phase, setPhase] = useState<ComposerMicState["phase"]>("idle");
  const connecting = phase === "starting";
  const isListening = phase === "listening";
  const stopping = phase === "stopping";
  const available = !!(Ctor || serverAvailable) && !disabled && !unavailable;
  useLayoutEffect(() => {
    onStateChange?.({ available, phase });
  }, [available, phase, onStateChange]);
  const [error, setError] = useState<string | null>(null);
  const recognitionRef = useRef<SpeechRecognitionLike | null>(null);
  const sessionRef = useRef<DictationSession | null>(null);
  const startupRef = useRef<AbortController | null>(null);
  // Keep each partial, its revisions and its final on the same draft.
  // A new utterance can follow the caret to a different reply field.
  const draft = { onTranscript, onInterim };
  const draftRef = useRef(draft);
  draftRef.current = draft;
  const utteranceRef = useRef<typeof draft | null>(null);
  // Synced refs so the mount-time listeners call the latest callbacks.
  const onVoiceStartRef = useRef(onVoiceStart);
  onVoiceStartRef.current = onVoiceStart;
  const onVoiceDiscardRef = useRef(onVoiceDiscard);
  onVoiceDiscardRef.current = onVoiceDiscard;
  // Ignore trailing Web Speech results after Escape until the next start.
  const discardingRef = useRef(false);
  // Synced prop ref so the recognition result handler (closure over the
  // mount-time effect) can drop late events when the composer goes
  // disabled mid-utterance.
  const disabledRef = useRef(disabled);
  disabledRef.current = disabled;
  // Block repeat toggles during either engine's start or stop.
  const transitionRef = useRef(false);
  const serverTake = useRef(false);
  // Invalidate pending handshakes and late frames on cancel or unmount.
  const serverTakeRef = useRef(0);
  // Latest server partial for the current take, so a crash can preserve what
  // was spoken instead of blanking it. Set on each partial, cleared on final,
  // and reset when a take starts so a stale partial can't resurrect.
  const interimRef = useRef("");

  // Surface a failure both in the button (tooltip + red tint) and as a toast,
  // so a failed take is an explained error rather than a silent flash back to
  // the idle mic. Stable identity: only setError/showToast, both stable.
  const reportError = useCallback((message: string) => {
    setError(message);
    showToast(message);
  }, []);

  // Written via .style.transform from rAF — avoids 60Hz React re-renders.
  const barRefs = useRef<(HTMLSpanElement | null)[]>(BAR_BINS.map(() => null));

  useLayoutEffect(() => {
    if (!Ctor) return;

    const recognition = new Ctor();
    let disposed = false;
    // Keep listening until the user clicks stop — no auto-stop on silence.
    recognition.continuous = true;
    recognition.interimResults = false;
    recognition.lang = lang;

    const handleStart = () => {
      if (disposed || disabledRef.current || discardingRef.current) return;
      transitionRef.current = false;
      setError(null);
      setPhase("listening");
      // Snapshot point: let the parent record the text so Esc can revert to it.
      onVoiceStartRef.current?.();
    };
    const handleEnd = () => {
      if (disposed) return;
      discardingRef.current = true;
      transitionRef.current = false;
      setPhase("idle");
    };
    const handleError = (event: Event) => {
      if (disposed) return;
      discardingRef.current = true;
      transitionRef.current = false;
      const err = (event as SpeechRecognitionErrorEventLike).error;
      // "no-speech" / "aborted" are routine (silence timeout, user stop).
      if (err === "not-allowed") {
        reportError("Microphone access denied. Allow access and try again.");
      } else if (err && err !== "no-speech" && err !== "aborted") {
        reportError("Voice input isn't available on this device.");
      }
      setPhase("idle");
    };
    const handleResult = (event: Event) => {
      // Drop late events that arrive after the composer went disabled, or after
      // an Esc discard the parent has already reverted.
      if (disposed || disabledRef.current || discardingRef.current) return;
      const speechEvent = event as SpeechRecognitionEventLike;
      let finalTranscript = "";
      for (let i = speechEvent.resultIndex; i < speechEvent.results.length; i += 1) {
        const result = speechEvent.results[i];
        if (result.isFinal) {
          finalTranscript += result[0]?.transcript ?? "";
        }
      }
      const trimmed = finalTranscript.trim();
      if (trimmed) draftRef.current.onTranscript(trimmed);
    };

    recognition.addEventListener("start", handleStart);
    recognition.addEventListener("end", handleEnd);
    recognition.addEventListener("error", handleError);
    recognition.addEventListener("result", handleResult);
    recognitionRef.current = recognition;

    return () => {
      disposed = true;
      recognition.removeEventListener("start", handleStart);
      recognition.removeEventListener("end", handleEnd);
      recognition.removeEventListener("error", handleError);
      recognition.removeEventListener("result", handleResult);
      try {
        recognition.stop();
      } catch {
        // An idle recognizer may already be stopped.
      }
      recognitionRef.current = null;
      transitionRef.current = false;
      setPhase("idle");
    };
  }, [Ctor, lang, reportError]);

  // Auto-stop if the composer goes disabled mid-dictation. Stops the
  // recognizer; the disabledRef guard in handleResult catches any final
  // events still queued before the end event fires. A server session is
  // cancelled outright (no tail flush) — the take is moot once the
  // composer can't accept text.
  useLayoutEffect(() => {
    if (phase === "idle") return;
    if (available && (serverTake.current ? serverAvailable : Ctor)) return;
    discardingRef.current = true;
    if (serverTake.current) {
      serverTakeRef.current++;
      startupRef.current?.abort();
      transitionRef.current = false;
      sessionRef.current?.cancel();
      sessionRef.current = null;
      setPhase("idle");
      utteranceRef.current?.onInterim?.("");
      utteranceRef.current = null;
      return;
    }
    try {
      recognitionRef.current?.stop();
    } catch {
      // .stop() on an already-stopped recognizer can throw in some
      // browsers; safe to ignore — the end event will reconcile state.
    }
    transitionRef.current = false;
    setPhase("idle");
  }, [available, phase, Ctor, serverAvailable]);

  // Release the mic if the component unmounts mid-take (e.g. the
  // new-chat dialog closes while dictating).
  useLayoutEffect(
    () => () => {
      serverTakeRef.current++;
      startupRef.current?.abort();
      sessionRef.current?.cancel();
      sessionRef.current = null;
    },
    [],
  );

  // The server meter shares the capture graph. Only Web Speech hides its input.
  useEffect(() => {
    if (!isListening) return;
    let cancelled = false;
    let stream: MediaStream | null = null;
    let audioCtx: AudioContext | null = null;
    let rafId: number | null = null;
    // Snapshot so cleanup doesn't read a stale .current (exhaustive-deps).
    const bars = barRefs.current;

    const showMeter = (analyser: AnalyserNode) => {
      analyser.fftSize = 64;
      // Built-in temporal smoothing so bars don't jitter frame-to-frame.
      analyser.smoothingTimeConstant = 0.75;
      const data = new Uint8Array(analyser.frequencyBinCount);

      const tick = () => {
        analyser.getByteFrequencyData(data);
        for (let i = 0; i < BAR_BINS.length; i += 1) {
          const [lo, hi] = BAR_BINS[i];
          let sum = 0;
          for (let j = lo; j < hi; j += 1) sum += data[j];
          const avg = sum / (hi - lo) / 255;
          // 1.6× headroom for quiet speech; clamp at 1 to fit the button.
          const scale = Math.max(BAR_BASELINE, Math.min(1, avg * 1.6));
          const el = bars[i];
          if (el) el.style.transform = `scaleY(${scale})`;
        }
        rafId = requestAnimationFrame(tick);
      };
      rafId = requestAnimationFrame(tick);
    };

    const startBrowserMeter = async () => {
      if (!navigator.mediaDevices?.getUserMedia || typeof AudioContext !== "function") return;
      try {
        stream = await navigator.mediaDevices.getUserMedia({ audio: true });
        if (cancelled) {
          for (const track of stream.getTracks()) track.stop();
          return;
        }
        audioCtx = new AudioContext();
        const analyser = audioCtx.createAnalyser();
        audioCtx.createMediaStreamSource(stream).connect(analyser);
        showMeter(analyser);
      } catch {
        // The optional meter must never interrupt browser recognition.
        for (const track of stream?.getTracks() ?? []) track.stop();
        if (audioCtx && audioCtx.state !== "closed") void audioCtx.close();
      }
    };
    if (sessionRef.current?.analyser) showMeter(sessionRef.current.analyser);
    else if (!serverTake.current) void startBrowserMeter();

    return () => {
      cancelled = true;
      if (rafId !== null) cancelAnimationFrame(rafId);
      if (stream) {
        for (const track of stream.getTracks()) track.stop();
      }
      if (audioCtx && audioCtx.state !== "closed") {
        audioCtx.close();
      }
      // Reset for the next session.
      for (const el of bars) {
        if (el) el.style.transform = `scaleY(${BAR_BASELINE})`;
      }
    };
  }, [isListening]);

  // Server-dictation toggle. Start resolves only once the mic + socket
  // handshake are up, so isListening flips exactly when audio flows.
  const toggleServer = useCallback(async () => {
    transitionRef.current = true;
    const session = sessionRef.current;
    if (session) {
      setPhase("stopping");
      const target = (utteranceRef.current ??= draftRef.current);
      let tail: string;
      try {
        tail = (await session.stop()).trim();
      } catch {
        if (sessionRef.current !== session) return;
        session.cancel();
        reportError(interruptedWarning);
        tail = interimRef.current.trim();
      }
      if (sessionRef.current !== session) return;
      sessionRef.current = null;
      utteranceRef.current = null;
      serverTakeRef.current++;
      if (!disabledRef.current) {
        // A non-empty tail supersedes the pending interim via
        // onTranscript; an empty one just clears the interim region.
        if (tail) target.onTranscript(tail);
        else target.onInterim?.("");
      }
      setPhase("idle");
      transitionRef.current = false;
      return;
    }
    const take = ++serverTakeRef.current;
    const startup = new AbortController();
    startupRef.current = startup;
    try {
      // Snapshot point: let the parent record the text so Esc can revert to it.
      interimRef.current = "";
      utteranceRef.current = null;
      setError(null);
      discardingRef.current = false;
      setPhase("starting");
      onVoiceStartRef.current?.();
      const next = await DictationSession.start({
        signal: startup.signal,
        onPartial: (text) => {
          if (take === serverTakeRef.current && !disabledRef.current && !discardingRef.current) {
            interimRef.current = text;
            utteranceRef.current ??= draftRef.current;
            utteranceRef.current.onInterim?.(text);
          }
        },
        onFinal: (text) => {
          if (take !== serverTakeRef.current || discardingRef.current) return;
          const trimmed = text.trim();
          if (trimmed && !disabledRef.current) {
            interimRef.current = "";
            (utteranceRef.current ?? draftRef.current).onTranscript(trimmed);
            if (!transitionRef.current) utteranceRef.current = null;
          }
        },
        onError: (failure) => {
          if (take !== serverTakeRef.current) return;
          serverTakeRef.current++;
          transitionRef.current = false;
          sessionRef.current = null;
          if (discardingRef.current) {
            setPhase("idle");
            return;
          }
          // Preserve anything spoken but not yet finalized: pin the pending
          // partial as a final rather than blanking it, so a crash mid-take
          // doesn't discard the user's words.
          const pending = interimRef.current.trim();
          interimRef.current = "";
          const target = utteranceRef.current ?? draftRef.current;
          utteranceRef.current = null;
          if (pending && !disabledRef.current) {
            target.onTranscript(pending);
          } else {
            target.onInterim?.("");
          }
          reportError(
            failure instanceof DictationCaptureError ? captureWarning : interruptedWarning,
          );
          setPhase("idle");
        },
      });
      if (take !== serverTakeRef.current) {
        next.cancel();
        return;
      }
      if (discardingRef.current) {
        next.cancel();
        serverTakeRef.current++;
        transitionRef.current = false;
        setPhase("idle");
        return;
      }
      sessionRef.current = next;
      setPhase("listening");
    } catch (startError) {
      if (take !== serverTakeRef.current) return;
      serverTakeRef.current++;
      if (!discardingRef.current)
        reportError(
          startError instanceof DictationBusyError
            ? "Voice input is busy. Please try again shortly."
            : isPermissionError(startError)
              ? "Microphone access denied. Allow access and try again."
              : startError instanceof DictationCaptureError
                ? captureWarning
                : "Voice input failed. Please try again.",
        );
      setPhase("idle");
    } finally {
      if (startupRef.current === startup) startupRef.current = null;
    }
    // Reached only by the start path (the stop branch returns earlier), so this
    // clears the handshake spinner on both success and failure.
    transitionRef.current = false;
  }, [reportError]);

  const toggle = useCallback(() => {
    if (!available || disabledRef.current) return;
    if (connecting) {
      discardingRef.current = true;
      setPhase("stopping");
      startupRef.current?.abort();
      if (recognitionRef.current) {
        try {
          recognitionRef.current.stop();
        } catch {
          transitionRef.current = false;
          setPhase("idle");
        }
      }
      return;
    }
    if (transitionRef.current) return;
    serverTake.current = !!(serverAvailable || sessionRef.current);
    if (serverAvailable || sessionRef.current) {
      void toggleServer();
      return;
    }
    const recognition = recognitionRef.current;
    if (!recognition) return;
    transitionRef.current = true;
    try {
      if (isListening) {
        setPhase("stopping");
        recognition.stop();
      } else {
        discardingRef.current = false;
        setError(null);
        setPhase("starting");
        recognition.start();
      }
    } catch {
      reportError("Voice input isn't available on this device.");
      setPhase("idle");
      transitionRef.current = false;
    }
  }, [available, connecting, isListening, reportError, serverAvailable, toggleServer]);

  useImperativeHandle(
    controlRef,
    () => ({
      start: () => {
        if (!available || phase !== "idle" || transitionRef.current) return false;
        if (!serverAvailable && !recognitionRef.current) return false;
        toggle();
        return true;
      },
    }),
    [available, phase, serverAvailable, toggle],
  );

  // ⌘⌥V toggles dictation from anywhere — same as clicking the button. Enabled
  // whenever dictation could run (Web Speech OR the server path) and the
  // composer isn't disabled, so the chord is inert when it can't do anything.
  useVoiceDictationHotkey(toggle, enableHotkey && available);

  // While listening, Enter commits (end the take, keep the text) and Esc
  // cancels (end the take, discard back to the pre-dictation snapshot). Bound in
  // the capture phase so it preempts the composer's own Enter-sends / Esc-stops.
  // Path-aware: a live server take is torn down via the DictationSession, a Web
  // Speech take via the recognizer.
  useEffect(() => {
    if (phase === "idle") return;
    const handler = (e: globalThis.KeyboardEvent): void => {
      if (e.repeat || e.metaKey || e.ctrlKey || e.altKey) return;
      if (e.key === "Enter" && !e.shiftKey) {
        // Commit: end the take and keep the text. toggle() routes to the right
        // path — Web Speech stop, or a server stop that flushes the tail.
        e.preventDefault();
        e.stopPropagation();
        if (isListening) toggle();
      } else if (e.key === "Escape") {
        // Cancel: flag the discard so trailing results are dropped, revert the
        // composer, then tear the take down immediately (no tail flush).
        e.preventDefault();
        e.stopPropagation();
        if (connecting) {
          toggle();
          return;
        }
        if (stopping) return;
        discardingRef.current = true;
        onVoiceDiscardRef.current?.();
        const session = sessionRef.current;
        if (session) {
          sessionRef.current = null;
          serverTakeRef.current++;
          transitionRef.current = false;
          session.cancel();
          setPhase("idle");
        } else {
          toggle();
        }
      }
    };
    window.addEventListener("keydown", handler, true);
    return () => window.removeEventListener("keydown", handler, true);
  }, [phase, isListening, connecting, stopping, toggle]);

  if (!Ctor && !serverAvailable) return null;

  // Stable accessible name with aria-pressed signals toggle state to
  // screen readers. Error text takes over the tooltip when set.
  const a11yLabel = "Voice dictation";
  const tooltip =
    unavailable ??
    error ??
    (connecting
      ? "Starting voice input… Click to cancel"
      : stopping
        ? "Finishing voice input…"
        : isListening
          ? "Stop voice dictation"
          : a11yLabel);

  const button = (
    <ComposerActionButton
      type="button"
      menuFeedback={phase !== "idle" || error ? undefined : "composer"}
      disabled={!available || stopping}
      onClick={toggle}
      aria-pressed={isListening}
      aria-busy={connecting || stopping}
      aria-label={a11yLabel}
      aria-description={tooltip}
      data-server-dictation-available={serverAvailable}
      title={tooltip}
      className={cn(
        isListening && "bg-muted/60 text-foreground hover:bg-destructive/10 hover:text-destructive",
        error && "text-destructive",
        className,
      )}
    >
      {connecting || stopping ? (
        <Loader2Icon className="size-4 animate-spin" data-icon-size="16" aria-hidden />
      ) : isListening ? (
        // Bars fade out and stop icon fades in on hover OR keyboard focus,
        // so keyboard users get the stop affordance without needing hover.
        <span className="relative flex size-4 items-center justify-center" aria-hidden>
          <span className="flex h-full items-center gap-[2px] transition-opacity group-hover/button:opacity-0 group-focus-visible/button:opacity-0 [@media(hover:none)]:opacity-0">
            {BAR_BINS.map(([lo, hi], i) => (
              <span
                key={`${lo}-${hi}`}
                ref={(el) => {
                  barRefs.current[i] = el;
                }}
                className="block h-3 w-[2px] origin-center rounded-full bg-current"
                style={{ transform: `scaleY(${BAR_BASELINE})` }}
              />
            ))}
          </span>
          <SquareIcon className="absolute size-3 fill-current opacity-0 transition-opacity group-hover/button:opacity-100 group-focus-visible/button:opacity-100 [@media(hover:none)]:opacity-100" />
        </span>
      ) : (
        <MicIcon className="size-4" data-icon-size="16" />
      )}
    </ComposerActionButton>
  );
  return unavailable ? (
    <DisabledActionTooltip reason={unavailable} label={a11yLabel}>
      {button}
    </DisabledActionTooltip>
  ) : (
    button
  );
};
