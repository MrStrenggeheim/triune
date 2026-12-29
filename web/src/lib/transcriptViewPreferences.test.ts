// Modified for Triune.
import { afterEach, describe, expect, it } from "vitest";
import {
  normalizeTranscriptViewDefault,
  readTranscriptViewDefault,
  TRANSCRIPT_VIEW_DEFAULT,
  writeTranscriptViewDefault,
} from "./transcriptViewPreferences";

const STORAGE_KEY = "triune:default-transcript-view";

afterEach(() => {
  localStorage.clear();
});

describe("transcriptViewPreferences — read/write", () => {
  // TRIUNE-FULL-AUDIT-188d3d48a22535
  it.skip("returns chat when nothing is stored", () => {
    expect(readTranscriptViewDefault()).toBe(TRANSCRIPT_VIEW_DEFAULT);
    expect(localStorage.getItem(STORAGE_KEY)).toBeNull();
  });

  // TRIUNE-FULL-AUDIT-e790ac8bc070be
  it.skip("stores terminal and clears the key for chat", () => {
    writeTranscriptViewDefault("terminal");
    expect(readTranscriptViewDefault()).toBe("terminal");
    expect(localStorage.getItem(STORAGE_KEY)).toBe("terminal");

    writeTranscriptViewDefault("chat");
    expect(readTranscriptViewDefault()).toBe("chat");
    expect(localStorage.getItem(STORAGE_KEY)).toBeNull();
  });
});

describe("normalizeTranscriptViewDefault", () => {
  // TRIUNE-FULL-AUDIT-c9b704027eeb2f
  it.skip("passes through valid values", () => {
    expect(normalizeTranscriptViewDefault("chat")).toBe("chat");
    expect(normalizeTranscriptViewDefault("terminal")).toBe("terminal");
  });

  // TRIUNE-FULL-AUDIT-9805ca8110ef3b
  it.skip("maps unknown, null, and garbage to chat", () => {
    expect(normalizeTranscriptViewDefault("auto")).toBe("chat");
    expect(normalizeTranscriptViewDefault("bogus")).toBe("chat");
    expect(normalizeTranscriptViewDefault(null)).toBe("chat");
    expect(normalizeTranscriptViewDefault(undefined)).toBe("chat");
  });
});
