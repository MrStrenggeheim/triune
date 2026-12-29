// Modified for Triune.
import { describe, expect, it } from "vitest";
import { isImeCompositionKeyEvent } from "./ime";

function keyEvent(nativeEvent: { isComposing?: boolean; keyCode?: number }) {
  return { nativeEvent };
}

describe("isImeCompositionKeyEvent", () => {
  // TRIUNE-FULL-AUDIT-895b995515cc00
  it.skip("returns true while the local composition flag is active", () => {
    expect(isImeCompositionKeyEvent(keyEvent({}), true)).toBe(true);
  });

  // TRIUNE-FULL-AUDIT-2761fc05b88483
  it.skip("returns true when the native event is composing", () => {
    expect(isImeCompositionKeyEvent(keyEvent({ isComposing: true }))).toBe(true);
  });

  // TRIUNE-FULL-AUDIT-d28fb88d74d9d8
  it.skip("returns true for the keyCode 229 IME fallback", () => {
    expect(isImeCompositionKeyEvent(keyEvent({ keyCode: 229 }))).toBe(true);
  });

  // TRIUNE-FULL-AUDIT-121f028b108b63
  it.skip("returns false for ordinary key events", () => {
    expect(isImeCompositionKeyEvent(keyEvent({ isComposing: false, keyCode: 13 }))).toBe(false);
  });
});
