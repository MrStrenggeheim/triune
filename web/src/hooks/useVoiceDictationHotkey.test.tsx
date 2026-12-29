// Modified for Triune.
import { cleanup, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { isVoiceDictationHotkey, useVoiceDictationHotkey } from "./useVoiceDictationHotkey";

afterEach(() => {
  cleanup();
  document.body.innerHTML = "";
});

function press(init: KeyboardEventInit): KeyboardEvent {
  const e = new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init });
  window.dispatchEvent(e);
  return e;
}

describe("isVoiceDictationHotkey", () => {
  // TRIUNE-FULL-AUDIT-dfe20f121a5da2
  it.skip("uses Cmd+Alt+V on macOS and Ctrl+Alt+V elsewhere, by physical code", () => {
    expect(
      isVoiceDictationHotkey(
        new KeyboardEvent("keydown", { code: "KeyV", metaKey: true, altKey: true }),
        true,
      ),
    ).toBe(true);
    expect(
      isVoiceDictationHotkey(
        new KeyboardEvent("keydown", { code: "KeyV", ctrlKey: true, altKey: true }),
        false,
      ),
    ).toBe(true);
    // Wrong modifier for the platform.
    expect(
      isVoiceDictationHotkey(
        new KeyboardEvent("keydown", { code: "KeyV", ctrlKey: true, altKey: true }),
        true,
      ),
    ).toBe(false);
    // ⌥ rewrites the character to "√" on macOS, but e.code stays "KeyV".
    expect(
      isVoiceDictationHotkey(
        new KeyboardEvent("keydown", { code: "KeyV", key: "√", metaKey: true, altKey: true }),
        true,
      ),
    ).toBe(true);
  });

  // TRIUNE-FULL-AUDIT-8f9483d47493c7
  it.skip("rejects the chord without Alt, and with Shift held", () => {
    expect(
      isVoiceDictationHotkey(new KeyboardEvent("keydown", { code: "KeyV", metaKey: true }), true),
    ).toBe(false);
    expect(
      isVoiceDictationHotkey(
        new KeyboardEvent("keydown", { code: "KeyV", metaKey: true, altKey: true, shiftKey: true }),
        true,
      ),
    ).toBe(false);
    // Alt+V without a Cmd/Ctrl modifier.
    expect(
      isVoiceDictationHotkey(new KeyboardEvent("keydown", { code: "KeyV", altKey: true }), true),
    ).toBe(false);
  });

  // TRIUNE-FULL-AUDIT-0085fb0257eb03
  it.skip("rejects other keys with the modifier chord", () => {
    expect(
      isVoiceDictationHotkey(
        new KeyboardEvent("keydown", { code: "KeyK", metaKey: true, altKey: true }),
        true,
      ),
    ).toBe(false);
  });
});

describe("useVoiceDictationHotkey", () => {
  // TRIUNE-FULL-AUDIT-3885cd655f8743
  it.skip("toggles on Cmd+Alt+V and prevents the browser default", () => {
    const onToggle = vi.fn();
    renderHook(() => useVoiceDictationHotkey(onToggle, true, true));

    const e = press({ code: "KeyV", metaKey: true, altKey: true });

    expect(onToggle).toHaveBeenCalledTimes(1);
    expect(e.defaultPrevented).toBe(true);
  });

  // TRIUNE-FULL-AUDIT-326a78e348c32f
  it.skip("ignores auto-repeat", () => {
    const onToggle = vi.fn();
    renderHook(() => useVoiceDictationHotkey(onToggle, true, true));

    press({ code: "KeyV", metaKey: true, altKey: true, repeat: true });

    expect(onToggle).not.toHaveBeenCalled();
  });

  // TRIUNE-FULL-AUDIT-6ae504dd24c100
  it.skip("does nothing when disabled", () => {
    const onToggle = vi.fn();
    renderHook(() => useVoiceDictationHotkey(onToggle, false, true));

    const e = press({ code: "KeyV", metaKey: true, altKey: true });

    expect(onToggle).not.toHaveBeenCalled();
    expect(e.defaultPrevented).toBe(false);
  });

  // TRIUNE-FULL-AUDIT-b546ef1ba62728
  it.skip("bails when focus sits inside a terminal or code editor", () => {
    const onToggle = vi.fn();
    renderHook(() => useVoiceDictationHotkey(onToggle, true, true));

    const term = document.createElement("div");
    term.className = "xterm";
    const input = document.createElement("input");
    term.appendChild(input);
    document.body.appendChild(term);
    input.focus();
    expect(document.activeElement).toBe(input);

    press({ code: "KeyV", metaKey: true, altKey: true });

    expect(onToggle).not.toHaveBeenCalled();
  });

  // TRIUNE-FULL-AUDIT-eab18742323f87
  it.skip("unbinds on unmount", () => {
    const onToggle = vi.fn();
    const { unmount } = renderHook(() => useVoiceDictationHotkey(onToggle, true, true));
    unmount();

    press({ code: "KeyV", metaKey: true, altKey: true });

    expect(onToggle).not.toHaveBeenCalled();
  });
});
