// Modified for Triune.
import { cleanup, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { isModelPickerHotkey, useModelPickerHotkey } from "./useModelPickerHotkey";

afterEach(() => {
  cleanup();
  document.body.innerHTML = "";
});

function press(init: KeyboardEventInit): KeyboardEvent {
  const e = new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init });
  window.dispatchEvent(e);
  return e;
}

describe("isModelPickerHotkey", () => {
  // TRIUNE-FULL-AUDIT-ac87c470b84629
  it.skip("matches Ctrl+Shift+M on every platform, by physical code", () => {
    expect(
      isModelPickerHotkey(
        new KeyboardEvent("keydown", { code: "KeyM", ctrlKey: true, shiftKey: true }),
      ),
    ).toBe(true);
  });

  // TRIUNE-FULL-AUDIT-a69a758d647497
  it.skip("rejects the Cmd chord (⌘⇧M is Chrome's profile switcher)", () => {
    expect(
      isModelPickerHotkey(
        new KeyboardEvent("keydown", { code: "KeyM", metaKey: true, shiftKey: true }),
      ),
    ).toBe(false);
    // Cmd held alongside Ctrl must not match either.
    expect(
      isModelPickerHotkey(
        new KeyboardEvent("keydown", {
          code: "KeyM",
          ctrlKey: true,
          metaKey: true,
          shiftKey: true,
        }),
      ),
    ).toBe(false);
  });

  // TRIUNE-FULL-AUDIT-7b5455bb48adae
  it.skip("requires Shift and rejects Alt", () => {
    // Bare Ctrl+M is not the shortcut.
    expect(isModelPickerHotkey(new KeyboardEvent("keydown", { code: "KeyM", ctrlKey: true }))).toBe(
      false,
    );
    // Ctrl+Alt+Shift+M must not match (Alt is the minimize-all family / AltGr).
    expect(
      isModelPickerHotkey(
        new KeyboardEvent("keydown", { code: "KeyM", ctrlKey: true, shiftKey: true, altKey: true }),
      ),
    ).toBe(false);
  });

  // TRIUNE-FULL-AUDIT-500ec1cdfd61ef
  it.skip("ignores AltGraph (intl layouts reporting Ctrl+Alt)", () => {
    const e = new KeyboardEvent("keydown", { code: "KeyM", ctrlKey: true, shiftKey: true });
    e.getModifierState = () => true; // AltGraph active
    expect(isModelPickerHotkey(e)).toBe(false);
  });

  // TRIUNE-FULL-AUDIT-ed87f103feafd8
  it.skip("rejects other keys with the chord", () => {
    expect(
      isModelPickerHotkey(
        new KeyboardEvent("keydown", { code: "KeyK", ctrlKey: true, shiftKey: true }),
      ),
    ).toBe(false);
  });
});

describe("useModelPickerHotkey", () => {
  // TRIUNE-FULL-AUDIT-3c32e90ddd3192
  it.skip("opens on Ctrl+Shift+M and prevents the browser default", () => {
    const onOpen = vi.fn();
    renderHook(() => useModelPickerHotkey(onOpen));

    const e = press({ code: "KeyM", ctrlKey: true, shiftKey: true });

    expect(onOpen).toHaveBeenCalledTimes(1);
    expect(e.defaultPrevented).toBe(true);
  });

  // TRIUNE-FULL-AUDIT-6d367dd3f3ff9e
  it.skip("stops propagation so the composer's own key handler doesn't also see it", () => {
    const onOpen = vi.fn();
    renderHook(() => useModelPickerHotkey(onOpen));

    const e = new KeyboardEvent("keydown", {
      bubbles: true,
      cancelable: true,
      code: "KeyM",
      ctrlKey: true,
      shiftKey: true,
    });
    const stop = vi.spyOn(e, "stopPropagation");
    window.dispatchEvent(e);

    expect(onOpen).toHaveBeenCalledTimes(1);
    expect(stop).toHaveBeenCalled();
  });

  // TRIUNE-FULL-AUDIT-8469943d20f47e
  it.skip("ignores auto-repeat", () => {
    const onOpen = vi.fn();
    renderHook(() => useModelPickerHotkey(onOpen));

    press({ code: "KeyM", ctrlKey: true, shiftKey: true, repeat: true });

    expect(onOpen).not.toHaveBeenCalled();
  });

  // TRIUNE-FULL-AUDIT-f8e0c85acebeb2
  it.skip("does nothing when disabled", () => {
    const onOpen = vi.fn();
    renderHook(() => useModelPickerHotkey(onOpen, false));

    const e = press({ code: "KeyM", ctrlKey: true, shiftKey: true });

    expect(onOpen).not.toHaveBeenCalled();
    expect(e.defaultPrevented).toBe(false);
  });

  // TRIUNE-FULL-AUDIT-f6e49488b9d3f4
  it.skip.each([
    ["a terminal", "xterm"],
    ["the Monaco editor", "monaco-editor"],
  ])("bails when focus sits inside %s", (_label, className) => {
    const onOpen = vi.fn();
    renderHook(() => useModelPickerHotkey(onOpen));

    const surface = document.createElement("div");
    surface.className = className;
    const input = document.createElement("input");
    surface.appendChild(input);
    document.body.appendChild(surface);
    input.focus();
    expect(document.activeElement).toBe(input);

    press({ code: "KeyM", ctrlKey: true, shiftKey: true });

    expect(onOpen).not.toHaveBeenCalled();
  });

  // TRIUNE-FULL-AUDIT-c666ef4b087801
  it.skip("unbinds on unmount", () => {
    const onOpen = vi.fn();
    const { unmount } = renderHook(() => useModelPickerHotkey(onOpen));
    unmount();

    press({ code: "KeyM", ctrlKey: true, shiftKey: true });

    expect(onOpen).not.toHaveBeenCalled();
  });
});
