// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
import { useCallback, useEffect, useRef } from "react";
import { create } from "zustand";
import type { SearchSource } from "@/lib/chatSearchHighlights";
import { earlierQuoteSource } from "@/lib/quoteSource";
import { showToast } from "@/components/ui/toast";

export interface QuoteTarget {
  conversationId: string;
  itemId: string;
  text: string;
  viewId?: string;
}

// A single, short-lived handoff survives opening a different chat without putting text in its URL.
const usePendingQuote = create<QuoteTarget | null>(() => null);
let expiration: number | undefined;
let clearMark: (() => void) | undefined;

function missingQuote() {
  showToast("Couldn’t locate the quoted text.", { duration: 2200 });
}

// A newer gesture takes precedence while a quote awaits history, mounting or alignment.
export function interruptibleQuote(cancel: () => void) {
  const controller = new AbortController();
  for (const type of ["pointerdown", "wheel", "keydown"]) {
    document.addEventListener(type, cancel, {
      capture: true,
      passive: true,
      signal: controller.signal,
    });
  }
  return controller;
}

let pending: AbortController | undefined;

export function requestQuote(target: QuoteTarget) {
  window.clearTimeout(expiration);
  clearMark?.();
  pending?.abort();
  pending = interruptibleQuote(() => finishQuote(target));
  usePendingQuote.setState(target, true);
  expiration = window.setTimeout(() => finishQuote(target, null), 15_000);
}

export function finishQuote(target: QuoteTarget, range?: Range | null) {
  if (usePendingQuote.getState() !== target) return;
  pending?.abort();
  window.clearTimeout(expiration);
  usePendingQuote.setState(null, true);
  if (range === null) missingQuote();
  if (!range || typeof CSS === "undefined" || !CSS.highlights || typeof Highlight === "undefined")
    return;
  const mark = new Highlight(range);
  mark.priority = 2;
  const registry = CSS.highlights;
  registry.set("quote-source", mark);
  clearMark = () => {
    if (registry.get("quote-source") === mark) registry.delete("quote-source");
    clearMark = undefined;
    window.clearTimeout(timer);
  };
  const timer = window.setTimeout(clearMark, 1800);
}

export function useQuoteTarget(
  conversationId: string | null,
  viewId: string | undefined,
  routeMessageId: string | null,
) {
  return usePendingQuote((target) =>
    target &&
    target.conversationId === conversationId &&
    (target.viewId ? target.viewId === viewId : target.itemId === routeMessageId)
      ? target
      : null,
  );
}

export function useOpenQuote(
  conversationId: string | null,
  viewId: string | undefined,
  sources: readonly SearchSource[],
  hasOlder: boolean,
) {
  const lookup = useRef<AbortController | null>(null);
  useEffect(() => () => lookup.current?.abort(), [conversationId, viewId]);
  return useCallback(
    (text: string, ownerId: string, quoteIndex: number) => {
      if (!conversationId || !viewId || !text) return missingQuote();
      lookup.current?.abort();
      const controller = interruptibleQuote(() => controller.abort());
      lookup.current = controller;
      const show = (itemId?: string) => {
        if (controller.signal.aborted) return;
        if (!itemId || itemId === ownerId) return missingQuote();
        requestQuote({ conversationId, itemId, text, viewId });
      };
      void earlierQuoteSource(
        conversationId,
        sources,
        ownerId,
        quoteIndex,
        text,
        hasOlder,
        controller.signal,
      )
        .then(show)
        .catch((error) => {
          if (controller.signal.aborted) return;
          console.error("Could not locate earlier quoted text", error);
          missingQuote();
        })
        .finally(() => controller.abort());
    },
    [conversationId, viewId, sources, hasOlder],
  );
}
