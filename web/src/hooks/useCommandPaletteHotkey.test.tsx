// Modified for Triune.
import { cleanup, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { isCommandPaletteHotkey, useCommandPaletteHotkey } from "./useCommandPaletteHotkey";

afterEach(() => {
  cleanup();
  document.body.innerHTML = "";
});

function event(init: KeyboardEventInit): KeyboardEvent {
  return new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init });
}

function press(init: KeyboardEventInit): KeyboardEvent {
  const e = event(init);
  window.dispatchEvent(e);
  return e;
}

describe("isCommandPaletteHotkey", () => {
  // TRIUNE-FULL-AUDIT-7c3a5f0f96964a
  it.skip("uses Cmd on macOS and Ctrl on other platforms", () => {
    expect(isCommandPaletteHotkey(event({ key: "k", metaKey: true }), true)).toBe(true);
    expect(isCommandPaletteHotkey(event({ key: "k", ctrlKey: true }), true)).toBe(false);
    expect(isCommandPaletteHotkey(event({ key: "k", ctrlKey: true }), false)).toBe(true);
    expect(isCommandPaletteHotkey(event({ key: "k", metaKey: true }), false)).toBe(false);
    // Uppercase (some layouts report "K" with the modifier).
    expect(isCommandPaletteHotkey(event({ key: "K", metaKey: true }), true)).toBe(true);
  });

  // TRIUNE-FULL-AUDIT-300bb6c9f2a3fb
  it.skip("rejects plain k, and k with Alt or Shift held", () => {
    expect(isCommandPaletteHotkey(event({ key: "k" }), true)).toBe(false);
    expect(isCommandPaletteHotkey(event({ key: "k", metaKey: true, altKey: true }), true)).toBe(
      false,
    );
    expect(isCommandPaletteHotkey(event({ key: "k", ctrlKey: true, shiftKey: true }), false)).toBe(
      false,
    );
  });

  // TRIUNE-FULL-AUDIT-4b9511ef0c36b9
  it.skip("rejects other keys with the modifier", () => {
    expect(isCommandPaletteHotkey(event({ key: "j", metaKey: true }), true)).toBe(false);
  });
});

describe("useCommandPaletteHotkey", () => {
  // TRIUNE-FULL-AUDIT-b7fafa3cb533af
  it.skip("opens session search with Cmd+Alt+S using the physical key", () => {
    const onToggle = vi.fn();
    const onSearch = vi.fn();
    renderHook(() => useCommandPaletteHotkey(onToggle, true, true, onSearch));
    expect(press({ key: "ß", code: "KeyS", metaKey: true, altKey: true }).defaultPrevented).toBe(
      true,
    );
    expect(onSearch).toHaveBeenCalledOnce();
    expect(onToggle).not.toHaveBeenCalled();
    press({ code: "KeyS", metaKey: true, altKey: true, shiftKey: true });
    press({ code: "KeyS", metaKey: true, altKey: true, repeat: true });
    press({ code: "KeyS", ctrlKey: true, altKey: true });
    expect(press({ key: "s", code: "KeyS", metaKey: true }).defaultPrevented).toBe(false);
    expect(onSearch).toHaveBeenCalledOnce();
  });

  // TRIUNE-FULL-AUDIT-a90dc916935a6f
  it.skip("uses Ctrl+Alt+S on Windows/Linux but yields to terminal shortcuts", () => {
    const onSearch = vi.fn();
    renderHook(() => useCommandPaletteHotkey(vi.fn(), true, false, onSearch));
    press({ code: "KeyS", ctrlKey: true, altKey: true });
    expect(onSearch).toHaveBeenCalledOnce();
    document.body.innerHTML = '<div class="xterm"><textarea></textarea></div>';
    document.querySelector("textarea")!.focus();
    expect(press({ code: "KeyS", ctrlKey: true, altKey: true }).defaultPrevented).toBe(false);
    expect(onSearch).toHaveBeenCalledOnce();
  });

  // TRIUNE-FULL-AUDIT-d0fc05cceaae56
  it.skip.each([true, false])("leaves Print and Open untouched (isMac=%s)", (isMac) => {
    const onToggle = vi.fn();
    const onSearch = vi.fn();
    renderHook(() => useCommandPaletteHotkey(onToggle, true, isMac, onSearch));
    for (const key of ["p", "P", "o", "O"]) {
      expect(press({ key, metaKey: isMac, ctrlKey: !isMac }).defaultPrevented).toBe(false);
    }
    expect(onToggle).not.toHaveBeenCalled();
    expect(onSearch).not.toHaveBeenCalled();
  });

  // TRIUNE-FULL-AUDIT-10188e8bf5b982
  it.skip("does not interpret AltGr typing as session search", () => {
    const onSearch = vi.fn();
    renderHook(() => useCommandPaletteHotkey(vi.fn(), true, false, onSearch));
    const keydown = event({ code: "KeyS", ctrlKey: true, altKey: true });
    vi.spyOn(keydown, "getModifierState").mockImplementation((modifier) => modifier === "AltGraph");
    window.dispatchEvent(keydown);
    expect(keydown.defaultPrevented).toBe(false);
    expect(onSearch).not.toHaveBeenCalled();
  });

  // TRIUNE-FULL-AUDIT-b05461a93188b1
  it.skip("toggles on Cmd+K and prevents the browser default", () => {
    const onToggle = vi.fn();
    renderHook(() => useCommandPaletteHotkey(onToggle, true, true));

    const e = press({ key: "k", metaKey: true });

    expect(onToggle).toHaveBeenCalledTimes(1);
    expect(e.defaultPrevented).toBe(true);
  });

  // TRIUNE-FULL-AUDIT-f206b403e471c9
  it.skip("leaves Ctrl+K alone on macOS (emacs kill-to-end-of-line keeps working)", () => {
    const onToggle = vi.fn();
    renderHook(() => useCommandPaletteHotkey(onToggle, true, true));

    const e = press({ key: "k", ctrlKey: true });

    expect(onToggle).not.toHaveBeenCalled();
    expect(e.defaultPrevented).toBe(false);
  });

  // TRIUNE-FULL-AUDIT-e1e357dcbed612
  it.skip("fires on Ctrl+K on Windows/Linux", () => {
    const onToggle = vi.fn();
    renderHook(() => useCommandPaletteHotkey(onToggle, true, false));

    const e = press({ key: "k", ctrlKey: true });

    expect(onToggle).toHaveBeenCalledTimes(1);
    expect(e.defaultPrevented).toBe(true);
  });

  // TRIUNE-FULL-AUDIT-96445304634c25
  it.skip("ignores auto-repeat", () => {
    const onToggle = vi.fn();
    renderHook(() => useCommandPaletteHotkey(onToggle, true, true));

    press({ key: "k", metaKey: true, repeat: true });

    expect(onToggle).not.toHaveBeenCalled();
  });

  // TRIUNE-FULL-AUDIT-3bde7fc2de1784
  it.skip("does nothing when disabled", () => {
    const onToggle = vi.fn();
    renderHook(() => useCommandPaletteHotkey(onToggle, false, true));

    const e = press({ key: "k", metaKey: true });

    expect(onToggle).not.toHaveBeenCalled();
    expect(e.defaultPrevented).toBe(false);
  });

  /** Focus an input inside a container with `className`, e.g. "xterm". */
  function focusInside(className: string): void {
    const surface = document.createElement("div");
    surface.className = className;
    const input = document.createElement("input");
    surface.appendChild(input);
    document.body.appendChild(surface);
    input.focus();
    expect(document.activeElement).toBe(input);
  }

  // TRIUNE-FULL-AUDIT-5a65df93a20334
  it.skip("claims the chord in the capture phase, ahead of host-page listeners", () => {
    // The desktop shell renders the embed build over a CSS-hidden host page
    // with its own ⌘K listener; the chord must reach us, not them. Dispatch
    // from a deep node so the event actually propagates (dispatching on
    // window would never reach document listeners regardless).
    const onToggle = vi.fn();
    const hostListener = vi.fn();
    renderHook(() => useCommandPaletteHotkey(onToggle, true, true));
    document.addEventListener("keydown", hostListener);
    const deep = document.createElement("div");
    document.body.appendChild(deep);

    deep.dispatchEvent(
      new KeyboardEvent("keydown", { key: "k", metaKey: true, bubbles: true, cancelable: true }),
    );

    expect(onToggle).toHaveBeenCalledTimes(1);
    expect(hostListener).not.toHaveBeenCalled();
    document.removeEventListener("keydown", hostListener);
  });

  // TRIUNE-FULL-AUDIT-a4c0dc0e4de94a
  it.skip("lets the chord through to host-page listeners when a focused surface owns it", () => {
    const onToggle = vi.fn();
    const hostListener = vi.fn();
    renderHook(() => useCommandPaletteHotkey(onToggle, true, true));
    document.addEventListener("keydown", hostListener);
    focusInside("monaco-editor");

    // Dispatch from the focused input so the event propagates up to document.
    document.activeElement?.dispatchEvent(
      new KeyboardEvent("keydown", { key: "k", metaKey: true, bubbles: true, cancelable: true }),
    );

    expect(onToggle).not.toHaveBeenCalled();
    expect(hostListener).toHaveBeenCalledTimes(1);
    document.removeEventListener("keydown", hostListener);
  });

  // TRIUNE-FULL-AUDIT-efd86e6a0af07a
  it.skip("bails on Ctrl+K in a terminal — xterm sends it to the PTY as ^K", () => {
    const onToggle = vi.fn();
    renderHook(() => useCommandPaletteHotkey(onToggle, true, false));
    focusInside("xterm");

    press({ key: "k", ctrlKey: true });

    expect(onToggle).not.toHaveBeenCalled();
  });

  // TRIUNE-FULL-AUDIT-ca3458a9184c4b
  it.skip("claims Cmd+K in a terminal — xterm drops Cmd chords, so nothing owns it", () => {
    const onToggle = vi.fn();
    renderHook(() => useCommandPaletteHotkey(onToggle, true, true));
    focusInside("xterm");

    press({ key: "k", metaKey: true });

    expect(onToggle).toHaveBeenCalledTimes(1);
  });

  // TRIUNE-FULL-AUDIT-dac971c45b3b15
  it.skip("bails on the platform command variant inside the code editor", () => {
    const onToggle = vi.fn();
    renderHook(() => useCommandPaletteHotkey(onToggle, true, true));
    focusInside("monaco-editor");

    press({ key: "k", metaKey: true });

    expect(onToggle).not.toHaveBeenCalled();
  });

  // TRIUNE-FULL-AUDIT-215f56d3bc6737
  it.skip("unbinds on unmount", () => {
    const onToggle = vi.fn();
    const { unmount } = renderHook(() => useCommandPaletteHotkey(onToggle, true, true));
    unmount();

    press({ key: "k", metaKey: true });

    expect(onToggle).not.toHaveBeenCalled();
  });
});
