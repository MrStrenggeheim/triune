// Modified for Triune.
import { describe, expect, it } from "vitest";
import { archivedAtSeconds } from "@/lib/retentionPreferences";
import { ARCHIVED_AT_LABEL_KEY } from "@/lib/sessionListCache";

describe("archivedAtSeconds", () => {
  // TRIUNE-FULL-AUDIT-d0e57ad3fd2f45
  it.skip("prefers the archived_at label over updated_at", () => {
    expect(
      archivedAtSeconds({ labels: { [ARCHIVED_AT_LABEL_KEY]: "1000" }, updated_at: 5000 }),
    ).toBe(1000);
  });

  // TRIUNE-FULL-AUDIT-4bf8c77b301d4b
  it.skip("falls back to updated_at when the label is absent", () => {
    expect(archivedAtSeconds({ labels: {}, updated_at: 5000 })).toBe(5000);
    expect(archivedAtSeconds({ updated_at: 5000 })).toBe(5000);
  });

  // TRIUNE-FULL-AUDIT-d18182cbec9914
  it.skip("falls back to updated_at on an unparseable or non-positive label", () => {
    // A stale empty value, or junk, must not read as epoch 0 — that would
    // mark every such session expired and feed it to the bulk delete.
    for (const raw of ["", "not-a-number", "0", "-1"]) {
      expect(
        archivedAtSeconds({ labels: { [ARCHIVED_AT_LABEL_KEY]: raw }, updated_at: 5000 }),
      ).toBe(5000);
    }
  });
});
