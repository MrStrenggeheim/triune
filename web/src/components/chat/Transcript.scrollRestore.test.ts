// Modified for Triune.
import { describe, expect, it } from "vitest";
import { captureTranscriptViewSnapshot, resolveTranscriptViewOffset } from "./Transcript";

describe("transcript semantic scroll snapshots", () => {
  // TRIUNE-FULL-AUDIT-8e4d5b6a53ee0a
  it.skip("stores bottom as a mode instead of a pixel offset", () => {
    expect(
      captureTranscriptViewSnapshot({
        atBottom: true,
        scrollTop: 4200,
        anchor: { key: "user-8", start: 4000 },
      }),
    ).toEqual({ atBottom: true });
  });

  // TRIUNE-FULL-AUDIT-e415bbeaa960a1
  it.skip("stores the visible bubble and its displacement from the viewport top", () => {
    expect(
      captureTranscriptViewSnapshot({
        atBottom: false,
        scrollTop: 4200,
        anchor: { key: "user-8", start: 4000 },
      }),
    ).toEqual({
      atBottom: false,
      anchorKey: "user-8",
      anchorOffset: -200,
      fallbackOffset: 4200,
    });
  });

  // TRIUNE-FULL-AUDIT-23a5d4944a8662
  it.skip("restores the same bubble after preceding row estimates change", () => {
    const snapshot = captureTranscriptViewSnapshot({
      atBottom: false,
      scrollTop: 4200,
      anchor: { key: "user-8", start: 4000 },
    });
    if (snapshot.atBottom) throw new Error("expected an anchor snapshot");

    expect(
      resolveTranscriptViewOffset(snapshot, (key) => (key === "user-8" ? 4600 : undefined)),
    ).toBe(4800);
  });

  // TRIUNE-FULL-AUDIT-0592b603b3fb77
  it.skip("uses the pixel fallback when the saved bubble is no longer loaded", () => {
    const snapshot = captureTranscriptViewSnapshot({
      atBottom: false,
      scrollTop: 4200,
      anchor: { key: "user-8", start: 4000 },
    });
    if (snapshot.atBottom) throw new Error("expected an anchor snapshot");

    expect(resolveTranscriptViewOffset(snapshot, () => undefined)).toBe(4200);
  });
});
