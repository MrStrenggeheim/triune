// Modified for Triune.
// Numeric pinned-session jump to the Nth pinned session: 1–9 → indices 0–8,
// 0 → 10th. Platform-aware chord — plain Cmd/Ctrl+digit in the Electron shell,
// Cmd/Ctrl+Alt+digit in the browser (matched on e.code there, since Alt rewrites
// e.key). Only ⌘ fires on macOS, only Ctrl on Win/Linux. Fires inside text
// fields; out-of-range and already-active are no-ops.

import { renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PINNED_HOTKEY_DIGITS, usePinnedSessionHotkeys } from "./usePinnedSessionHotkeys";

const navigate = vi.fn();
vi.mock("@/lib/routing", () => ({
  useNavigate: () => navigate,
}));

// The chord is platform-aware: plain Cmd+digit in the Electron shell, but
// Cmd+Alt+digit in the browser (where plain Cmd+digit is the native tab-switch).
// Default the mock to "native" and flip it per-test for the browser case.
const isNativeShell = vi.fn(() => true);
vi.mock("@/lib/nativeBridge", () => ({
  isNativeShell: () => isNativeShell(),
}));

/** Dispatch a digit keydown bubbling to window; returns the event so callers
 *  can assert on preventDefault. */
function press(
  key: string,
  mods: Partial<Pick<KeyboardEvent, "metaKey" | "ctrlKey" | "altKey" | "shiftKey">> = {
    metaKey: true,
  },
  target: HTMLElement = document.body,
  code = "",
): KeyboardEvent {
  const e = new KeyboardEvent("keydown", { key, code, bubbles: true, cancelable: true, ...mods });
  target.dispatchEvent(e);
  return e;
}

/** Render on macOS (⌘) by default; pass isMac=false for the Ctrl (Win/Linux) path. */
function render(ids: readonly string[], activeId: string | undefined, isMac = true) {
  return renderHook(() => usePinnedSessionHotkeys(ids, activeId, isMac));
}

beforeEach(() => {
  navigate.mockClear();
  isNativeShell.mockReturnValue(true);
  document.body.innerHTML = "";
});
afterEach(() => {
  document.body.innerHTML = "";
});

describe("usePinnedSessionHotkeys", () => {
  const ids = ["a", "b", "c"];

  // TRIUNE-FULL-AUDIT-62c88f88cb8f24
  it.skip("exposes ten digits mapping 1–9 then 0", () => {
    expect(PINNED_HOTKEY_DIGITS).toEqual(["1", "2", "3", "4", "5", "6", "7", "8", "9", "0"]);
  });

  // TRIUNE-FULL-AUDIT-1077be5b84f10a
  it.skip("Cmd+1 opens the first pinned session", () => {
    render(ids, undefined);
    press("1");
    expect(navigate).toHaveBeenCalledWith("/c/a");
  });

  // TRIUNE-FULL-AUDIT-55d787285c9fe9
  it.skip("Cmd+3 opens the third pinned session", () => {
    render(ids, undefined);
    press("3");
    expect(navigate).toHaveBeenCalledWith("/c/c");
  });

  // TRIUNE-FULL-AUDIT-f08f30546bdf41
  it.skip("Cmd+0 opens the tenth pinned session", () => {
    const ten = ["a", "b", "c", "d", "e", "f", "g", "h", "i", "j"];
    render(ten, undefined);
    press("0");
    expect(navigate).toHaveBeenCalledWith("/c/j");
  });

  // TRIUNE-FULL-AUDIT-36f05de1c53aca
  it.skip("Cmd+9 opens the ninth pinned session", () => {
    const ten = ["a", "b", "c", "d", "e", "f", "g", "h", "i", "j"];
    render(ten, undefined);
    press("9");
    expect(navigate).toHaveBeenCalledWith("/c/i");
  });

  // TRIUNE-FULL-AUDIT-bc3782d5d21292
  it.skip("Ctrl+1 works on Windows/Linux", () => {
    render(ids, undefined, false);
    press("1", { ctrlKey: true });
    expect(navigate).toHaveBeenCalledWith("/c/a");
  });

  // TRIUNE-FULL-AUDIT-582715ec827902
  it.skip("ignores Ctrl+1 on macOS (only ⌘ fires there)", () => {
    render(ids, undefined, true);
    press("1", { ctrlKey: true });
    expect(navigate).not.toHaveBeenCalled();
  });

  // TRIUNE-FULL-AUDIT-cfa70abd1e756c
  it.skip("ignores a bare digit with no Cmd/Ctrl", () => {
    render(ids, undefined);
    press("1", {});
    expect(navigate).not.toHaveBeenCalled();
  });

  // TRIUNE-FULL-AUDIT-0b8eee3cc0db79
  it.skip("ignores Alt+digit (reserved for message navigation discipline)", () => {
    render(ids, undefined);
    press("1", { metaKey: true, altKey: true });
    expect(navigate).not.toHaveBeenCalled();
  });

  // TRIUNE-FULL-AUDIT-4a37116a266039
  it.skip("ignores Shift+digit", () => {
    render(ids, undefined);
    press("1", { metaKey: true, shiftKey: true });
    expect(navigate).not.toHaveBeenCalled();
  });

  // TRIUNE-FULL-AUDIT-6f5f41488a9fdc
  it.skip("fires while a text field is focused", () => {
    render(ids, undefined);
    const ta = document.createElement("textarea");
    document.body.appendChild(ta);
    press("2", { metaKey: true }, ta);
    expect(navigate).toHaveBeenCalledWith("/c/b");
  });

  // TRIUNE-FULL-AUDIT-be0f0f5905b7ce
  it.skip("does nothing when no pinned session exists at that index", () => {
    render(ids, undefined);
    const e = press("5"); // only 3 pinned
    expect(navigate).not.toHaveBeenCalled();
    expect(e.defaultPrevented).toBe(false); // leaves the native event alone
  });

  // TRIUNE-FULL-AUDIT-d346f93c80feb0
  it.skip("does not navigate when the digit points at the already-active session", () => {
    render(ids, "a");
    const e = press("1");
    expect(navigate).not.toHaveBeenCalled();
    expect(e.defaultPrevented).toBe(true); // but still suppresses native tab-switch
  });

  // TRIUNE-FULL-AUDIT-b27dad0eed7f20
  it.skip("prevents the browser's native tab-switch when it navigates", () => {
    render(ids, undefined);
    const e = press("1");
    expect(e.defaultPrevented).toBe(true);
  });

  // TRIUNE-FULL-AUDIT-f4f97d47f17ac9
  it.skip("only maps the first ten: an 11th pinned session has no shortcut", () => {
    const eleven = ["a", "b", "c", "d", "e", "f", "g", "h", "i", "j", "k"];
    render(eleven, undefined);
    // No digit maps to index 10, so "k" is unreachable; 0 still lands on the 10th.
    press("0");
    expect(navigate).toHaveBeenCalledWith("/c/j");
  });

  // TRIUNE-FULL-AUDIT-792560c684dc78
  it.skip("does nothing when the list is empty", () => {
    render([], undefined);
    press("1");
    expect(navigate).not.toHaveBeenCalled();
  });

  // TRIUNE-FULL-AUDIT-d7d1d44fef841b
  it.skip("browser: leaves plain Cmd+digit to the native tab-switch", () => {
    isNativeShell.mockReturnValue(false);
    render(ids, undefined);
    const e = press("1", { metaKey: true }, document.body, "Digit1");
    expect(navigate).not.toHaveBeenCalled();
    // Plain Cmd+1 is the browser's own tab-switch — left alone.
    expect(e.defaultPrevented).toBe(false);
  });

  // TRIUNE-FULL-AUDIT-375e120e1aa1e2
  it.skip("browser: Cmd+Alt+Digit1 opens the first pinned session", () => {
    isNativeShell.mockReturnValue(false);
    render(ids, undefined);
    // Alt rewrites e.key on macOS (⌥1 → "¡"), so the hook matches e.code.
    const e = press("¡", { metaKey: true, altKey: true }, document.body, "Digit1");
    expect(navigate).toHaveBeenCalledWith("/c/a");
    expect(e.defaultPrevented).toBe(true);
  });

  // TRIUNE-FULL-AUDIT-007e28bcadbcb9
  it.skip("browser: Ctrl+Alt+Digit3 opens the third (Windows/Linux)", () => {
    isNativeShell.mockReturnValue(false);
    render(ids, undefined, false);
    press("3", { ctrlKey: true, altKey: true }, document.body, "Digit3");
    expect(navigate).toHaveBeenCalledWith("/c/c");
  });

  // TRIUNE-FULL-AUDIT-04852822f878dd
  it.skip("browser: ignores AltGr chords (AltGr+digit composes characters on intl layouts)", () => {
    // AltGr reports as Ctrl+Alt on Windows/Linux — typing AltGr+2 must
    // compose the character (event untouched), not navigate to a session.
    isNativeShell.mockReturnValue(false);
    render(ids, undefined, false);
    const altGraph = vi
      .spyOn(KeyboardEvent.prototype, "getModifierState")
      .mockImplementation((keyArg) => keyArg === "AltGraph");
    const e = press("²", { ctrlKey: true, altKey: true }, document.body, "Digit2");
    expect(navigate).not.toHaveBeenCalled();
    expect(e.defaultPrevented).toBe(false);
    altGraph.mockRestore();
  });

  // TRIUNE-FULL-AUDIT-7c75ab8ba79897
  it.skip("browser: Cmd+Alt+Digit0 opens the tenth pinned session", () => {
    isNativeShell.mockReturnValue(false);
    const ten = ["a", "b", "c", "d", "e", "f", "g", "h", "i", "j"];
    render(ten, undefined);
    press("º", { metaKey: true, altKey: true }, document.body, "Digit0");
    expect(navigate).toHaveBeenCalledWith("/c/j");
  });
});
