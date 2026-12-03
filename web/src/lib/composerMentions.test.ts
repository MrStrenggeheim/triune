import { expect, it } from "vitest";
import {
  rankMentionEntries,
  inlineMentionToken,
  inlineMentions,
  deliverInlineMentions,
  mentionAfterEdit,
} from "./composerMentions";

// TRIUNE-FULL-AUDIT-a907d0710c9bcd
it.skip("keeps spaces in the active query and preserves the text after the caret", () => {
  const previous = "See @Design and follow up";
  const active = { query: "Design", start: 4, end: 11 };
  expect(mentionAfterEdit(previous, "See @Design  and follow up", 12, active)).toEqual({
    query: "Design ",
    start: 4,
    end: 12,
  });
  expect(mentionAfterEdit(previous, "See @Design\n and follow up", 12, active)).toBeNull();
});

// TRIUNE-FULL-AUDIT-cabafe4b505cfd
it.skip("starts from a new trigger and leaves earlier mentions dismissed", () => {
  expect(mentionAfterEdit("See @design", "See @design review", 18, null)).toBeNull();
  expect(mentionAfterEdit("See @design ", "See @design @", 13, null)).toEqual({
    query: "",
    start: 12,
    end: 13,
  });
  expect(mentionAfterEdit("@old", "@@old", 1, null)).toEqual({ query: "", start: 0, end: 1 });
  expect(mentionAfterEdit("me", "me@host", 7, null)).toBeNull();
});

// TRIUNE-FULL-AUDIT-823c0a45ace4fc
it.skip("ranks exact and prefix relevance across types before folder/name ties, then caps", () => {
  const rows = [
    { name: "my source", type: "chat" },
    { name: "source.txt", type: "file" },
    { name: "source", type: "chat" },
    { name: "source-dir", type: "directory" },
    { name: "unrelated", type: "file" },
  ];
  expect(rankMentionEntries(rows, "source", 3).map((row) => row.name)).toEqual([
    "source",
    "source-dir",
    "source.txt",
  ]);
});

// TRIUNE-FULL-AUDIT-7bda1f479daac8
it.skip("round trips repeated files and chat links in authored order through draft storage", () => {
  const file = { path: "data/日本 語.csv", isDir: false };
  const chat = {
    path: "First chat",
    isDir: false,
    reference: { version: 2 as const, source_id: "one", source_title: "First chat", url: "/c/one" },
  };
  const draft = `Read ${inlineMentionToken(file)}
${inlineMentionToken(chat)} and ${inlineMentionToken(file)}.`;
  const restored = JSON.parse(JSON.stringify(draft));
  expect(inlineMentions(restored).map(({ item }) => item)).toEqual([file, chat, file]);
  expect(deliverInlineMentions(restored, "codex-native")).toBe(
    "Read [Attached file: data/日本 語.csv]\n[First chat](</c/one>) and [Attached file: data/日本 語.csv].",
  );
  expect(deliverInlineMentions("literal \uFFFCinvalid\uFFFC", null)).toBe(
    "literal \uFFFCinvalid\uFFFC",
  );
});
