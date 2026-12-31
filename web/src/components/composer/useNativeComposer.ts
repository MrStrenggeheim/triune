// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
import { useCallback, useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react";
import type { ComposerMicControl, ComposerMicState } from "@/components/ComposerMicButton";
import { inlineComposerLinks } from "@/lib/composerLinks";
import { inlineMentions, mentionAfterEdit } from "@/lib/composerMentions";
import { readHarnessAccountObservation } from "@/lib/harnessAccountBinding";
import { getCurrentUserId } from "@/lib/identity";
import { useListDensity } from "@/lib/listDensityPreferences";
import {
  dispatchNativeAction,
  useNativeActive,
  useNativeAvailable,
  useNativeSurface,
  type NativeAction,
} from "@/lib/nativeWorkspace";
import { randomUUID } from "@/lib/randomUUID";
import { sessionMetadataAuthority } from "@/lib/sessionsApi";
import { composerMarkdown } from "./composerMarkdown";
import { NativeComposerAttachment, nativeAttachmentLimit } from "./NativeComposerAttachment";

// Even an all-control-character draft fits in a 512 KiB command after JSON escaping.
const maxTextLength = 64 * 1024;

interface Editor {
  anchor: HTMLElement | null;
  input: RefObject<HTMLTextAreaElement | null>;
  text: string;
  eligible: boolean;
  paneFocused?: boolean;
  selectPane?: () => void;
  webFocused: boolean;
  placeholder: string;
  model: string;
  canSend: boolean;
  canAttach: boolean;
  interrupt?: boolean;
  canStop?: boolean;
  turn?: string | null;
  current: () => boolean;
  edit: (text: string) => void;
  handoff: (input: HTMLTextAreaElement, previous: string) => void;
  submit: () => boolean;
  stop?: () => void;
  addFiles: (files: File[]) => void;
  openModel: () => void;
}

interface Composer extends Omit<Editor, "text"> {
  session: string | null;
  host?: string | null;
  agent: string | null;
  harness: string | null;
  draft: { text: string };
}

function accountBoundary(session: string) {
  const account = readHarnessAccountObservation(session);
  return JSON.stringify([sessionMetadataAuthority(), account?.id, account?.usageAfter]);
}

function needsEditor(text: string) {
  return (
    /(^|\s)[/$]/.test(text) ||
    inlineMentions(text).length > 0 ||
    inlineComposerLinks(text, false).length > 0 ||
    composerMarkdown(text).length > 0
  );
}

function isCaret(index: number | undefined, text: string): index is number {
  return index !== undefined && Number.isSafeInteger(index) && index >= 0 && index <= text.length;
}

function useRevision(key: unknown) {
  return useMemo(() => (key == null ? null : randomUUID()), [key]);
}

export function useNativeComposer(options: Composer) {
  const { session, host, agent, harness, draft } = options;
  const available = useNativeAvailable();
  const authority = session && getCurrentUserId() ? accountBoundary(session) : null;
  const owner = JSON.stringify([authority, session, host, agent, harness]);
  const editor = useNativeEditor(
    {
      ...options,
      text: draft.text,
      current: () => !!session && options.current() && accountBoundary(session) === authority,
    },
    available && authority ? owner : null,
    draft,
  );
  // Negotiating a shell during a web take must not remount its recognizer.
  const micKey = useRevision(owner);
  return { ...editor, micKey };
}

/** Both hosts retain their own storage, admission checks and submission callbacks. */
export function useNativeEditor(options: Editor, owner: string | null, revision: object | string) {
  const { text, anchor, input, turn } = options;
  const nativeModel = useNativeActive("model");
  const density = useListDensity();
  const controlRef = useRef<ComposerMicControl>(null);
  const [mic, setMic] = useState<ComposerMicState>({ available: false, phase: "idle" });
  const dictating = mic.phase !== "idle";
  // Never publish identity, host or provider account details in an editor snapshot.
  const scope = useRevision(owner);
  const id = useRevision(scope && revision);
  const stopId = useRevision(scope && options.canStop ? JSON.stringify([scope, turn]) : null);
  const [attachment] = useState(() => new NativeComposerAttachment());
  const [web, setWeb] = useState<string | null>(null);
  const [editing, setEditing] = useState<{
    id: string;
    echo?: string;
    text: string;
    previous?: string;
  }>();
  const [height, setHeight] = useState<number>();
  const [focus, setFocus] = useState(0);
  const pendingCaret = useRef<number | null>(null);
  const supported = !!(scope && id && anchor && options.eligible && text.length <= maxTextLength);
  const complex = supported && needsEditor(text);
  // Only the immediate echo of a native edit may resume pending typing.
  // A Send, recovery or later web revision breaks the chain, even for identical text.
  const echoOf =
    editing?.text === text && (!editing.echo || editing.echo === id) ? editing.id : undefined;
  useLayoutEffect(() => {
    if (!editing) return;
    if (!echoOf || !id) setEditing(undefined);
    else if (!editing.echo) setEditing({ ...editing, echo: id });
  }, [editing, echoOf, id]);
  // Keep the text view mounted until it has flushed any typing ahead of this echo.
  const requiresWeb = !!echoOf && editing?.previous !== undefined;
  const state =
    supported && !dictating && !options.webFocused && web !== scope && (!complex || requiresWeb)
      ? {
          id,
          echoOf,
          paneFocused: options.paneFocused,
          density,
          text,
          placeholder: options.placeholder,
          model: options.model,
          nativeModel,
          canDictate: mic.available && !requiresWeb,
          canSend: options.canSend && !requiresWeb && !options.interrupt,
          canAttach: options.canAttach && !requiresWeb,
          interrupt: options.interrupt ?? false,
          stopId,
          requiresWeb,
          focus,
          maxTextLength,
          maxFileSize: nativeAttachmentLimit,
        }
      : null;

  function showWeb(caret?: number) {
    pendingCaret.current = caret ?? null;
    setWeb(scope);
  }

  function handle(action: NativeAction): boolean | Promise<boolean> {
    if (!state || !active || !getCurrentUserId() || !options.current()) {
      attachment.reset();
      return false;
    }
    const { type, value, index } = action;
    if (type === "stop") {
      if (!stopId || action.id !== stopId || !options.stop) return false;
      options.stop();
      return true;
    }
    if (!id || action.id !== id) return false;
    if (type === "focus") {
      if (!options.selectPane) return false;
      if (!options.paneFocused) options.selectPane();
      return true;
    }
    if (type.startsWith("file")) {
      return state.canAttach && attachment.receive(action, options.addFiles);
    }
    if (type === "height") {
      if (action.detail && action.detail !== density) return false;
      if (!index || !Number.isInteger(index) || index < 0 || index > 512) return false;
      setHeight(index);
      return true;
    }
    if (attachment.busy) return false;
    switch (type) {
      case "edit": {
        if (typeof value !== "string" || value.length > maxTextLength || !isCaret(index, value))
          return false;
        const previous = editing?.previous ?? text;
        const rich = needsEditor(value) || mentionAfterEdit(previous, value, index, null);
        setEditing({ id, text: value, previous: rich ? previous : undefined });
        options.edit(value);
        return true;
      }
      case "web":
        if (!isCaret(index, text)) return false;
        // A delayed rich-text echo requests this automatically. Only an explicit
        // Full composer tap should transfer the keyboard away from the file.
        showWeb(requiresWeb && options.paneFocused === false ? undefined : index);
        return true;
      case "dictate":
        if (!state.canDictate || !isCaret(index, text) || !controlRef.current?.start())
          return false;
        showWeb(index);
        return true;
      case "model":
        if (requiresWeb) return false;
        if (nativeModel) return dispatchNativeAction("model", { type: "open" });
        showWeb();
        options.openModel();
        return true;
      case "send":
        return state.canSend && options.submit();
      default:
        return false;
    }
  }

  const owned = useNativeSurface("composer", state ? scope : null, state, handle, anchor);
  const offered = state !== null;
  const active = offered && owned;
  // React 18 drops a boolean inert prop. Keep the card measurable during takeover.
  useLayoutEffect(() => {
    if (!active || !anchor) return;
    anchor.setAttribute("inert", "");
    return () => anchor.removeAttribute("inert");
  }, [active, anchor]);
  const attach = active && !!state?.canAttach;
  useLayoutEffect(() => () => attachment.reset(), [attachment, scope, id, attach]);

  useLayoutEffect(() => {
    setEditing(undefined);
    setFocus(0);
    pendingCaret.current = null;
  }, [scope]);

  // Keyboard and web starts also keep the mic, Stop and any error in the same editor.
  const onMicChange = useCallback(
    (next: ComposerMicState) => {
      setMic(next);
      if (next.phase !== "idle") setWeb(scope);
    },
    [scope],
  );

  useLayoutEffect(() => {
    if (offered) return;
    setHeight(undefined);
    if (web === scope) setEditing(undefined);
    const caret = pendingCaret.current;
    pendingCaret.current = null;
    const field = input.current;
    if (caret === null || !field || !scope || scope !== web || !options.current()) return;
    field.setSelectionRange(caret, caret);
    field.focus({ preventScroll: true });
    options.handoff(field, editing?.previous ?? text);
  }, [offered, input, web, scope, editing, text, options]);

  // Hidden web controls can be taller than the native strip, including the tablet minimum.
  const cardHeight = active && height ? `min(${height}px, max(7rem, 40dvh))` : undefined;
  return {
    active,
    dictating,
    micProps: { controlRef, onStateChange: onMicChange },
    height: active ? height : undefined,
    cardStyle: cardHeight
      ? { minHeight: cardHeight, maxHeight: cardHeight, overflow: "hidden" }
      : undefined,
    focus: () => setFocus((serial) => serial + 1),
    showWeb: () => showWeb(),
    resume:
      supported && web === scope && !complex && !dictating
        ? () => {
            input.current?.blur();
            setWeb(null);
            setFocus((serial) => serial + 1);
          }
        : undefined,
  };
}
