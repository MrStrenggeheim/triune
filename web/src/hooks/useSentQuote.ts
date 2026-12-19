// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
import { useContext, useEffect, useRef, type MouseEvent, type PointerEvent } from "react";
import { ChatSearchRevealContext } from "@/lib/chatSearchHighlights";
import { readQuoteText } from "@/lib/quoteSource";
import { TOUCH_MENU_DELAY, TOUCH_SLOP } from "@/lib/touchContextGesture";
import { interruptibleQuote } from "./useQuoteNavigation";

function hasSelection(band: Element) {
  const selection = band.ownerDocument.getSelection();
  return (
    selection &&
    !selection.isCollapsed &&
    selection.rangeCount > 0 &&
    selection.getRangeAt(0).intersectsNode(band)
  );
}

export function useSentQuote() {
  const openQuote = useContext(ChatSearchRevealContext)?.openQuote;
  const delayed = useRef<AbortController | null>(null);
  const press = useRef<{ x: number; y: number; time: number; cancelled: boolean } | null>(null);
  useEffect(() => () => delayed.current?.abort(), []);

  function activate(band: HTMLElement) {
    const source = band.querySelector<HTMLAnchorElement>("[data-quote-source] a");
    if (source) {
      source.click();
      return;
    }
    const owner = band.closest<HTMLElement>("[data-message-id]");
    if (!owner?.dataset.messageId) return;
    const index = Array.from(owner.querySelectorAll("[data-sent-quote]")).indexOf(band);
    if (index >= 0) openQuote?.(readQuoteText(band), owner.dataset.messageId, index);
  }

  return {
    "data-sent-quote": "",
    onPointerDownCapture(event: PointerEvent<HTMLElement>) {
      press.current = {
        x: event.clientX,
        y: event.clientY,
        time: event.timeStamp,
        cancelled: !!hasSelection(event.currentTarget),
      };
    },
    onPointerMove(event: PointerEvent<HTMLElement>) {
      const start = press.current;
      if (start && Math.hypot(event.clientX - start.x, event.clientY - start.y) >= TOUCH_SLOP)
        start.cancelled = true;
    },
    onPointerCancel() {
      if (press.current) press.current.cancelled = true;
    },
    onClickCapture(event: MouseEvent<HTMLElement>) {
      const start = press.current;
      press.current = null;
      if (!(event.target instanceof Element) || event.target.closest("[data-quote-jump]")) return;
      if (
        hasSelection(event.currentTarget) ||
        start?.cancelled ||
        (start && event.timeStamp - start.time >= TOUCH_MENU_DELAY)
      ) {
        event.preventDefault();
      }
    },
    onClick(event: MouseEvent<HTMLElement>) {
      if (
        event.defaultPrevented ||
        event.button ||
        event.altKey ||
        event.ctrlKey ||
        event.metaKey ||
        event.shiftKey ||
        event.detail > 1 ||
        !(event.target instanceof Element)
      )
        return;
      const band = event.currentTarget;
      if (event.target.closest("[data-quote-jump]")) {
        activate(band);
        return;
      }
      if (
        event.target.closest("a, button, input, [role=button], [role=link], [contenteditable=true]")
      )
        return;
      // Give a second press time to select a word before moving the viewport.
      delayed.current?.abort();
      const controller = interruptibleQuote(() => controller.abort());
      delayed.current = controller;
      const timer = window.setTimeout(() => {
        controller.abort();
        if (band.isConnected && !hasSelection(band)) activate(band);
      }, 250);
      controller.signal.addEventListener("abort", () => window.clearTimeout(timer));
    },
  };
}
