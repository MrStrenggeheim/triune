// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
import { beforeEach, expect, it, vi } from "vitest";
import { serializeReplyDraft, type StoredReplyDraft } from "./replyDraft";

const viewer = vi.hoisted(() => ({ user: "reader" as string | null, server: "server" }));
vi.mock("./identity", () => ({ getCurrentUserId: () => viewer.user }));
vi.mock("./host", () => ({ getOmnigentServerIdentity: () => viewer.server }));
beforeEach(() => {
  localStorage.clear();
  vi.resetModules();
  viewer.user = "reader";
  viewer.server = "server";
});

const draft: StoredReplyDraft = {
  version: 1,
  quotes: ["first", "second"].map((itemId) => ({
    before: "",
    text: "Repeated excerpt",
    anchor: { conversationId: "chat", itemId },
  })),
  text: "Private answer",
};
const text = serializeReplyDraft(draft);

it("recovers duplicate excerpts by reply alias and ordinal after reload without saving text", async () => {
  const { rememberQuoteAnchors } = await import("./quoteAnchors");
  rememberQuoteAnchors("chat", "stable", text, draft);
  expect(JSON.stringify(localStorage)).not.toMatch(/Repeated excerpt|Private answer/);
  vi.resetModules();
  const { quoteAnchor } = await import("./quoteAnchors");
  const ids = ["native", "stable"];
  expect(quoteAnchor("chat", ids, 0)).toBe("first");
  expect(quoteAnchor("chat", ids, 1)).toBe("second");
  expect(quoteAnchor("chat", ids, 2)).toBeUndefined();
  expect(quoteAnchor("chat", ["native"], 0)).toBeUndefined();
  expect(quoteAnchor("other", ids, 0)).toBeUndefined();
  viewer.user = "other";
  expect(quoteAnchor("chat", ids, 0)).toBeUndefined();
  viewer.user = "reader";
  viewer.server = "other";
  expect(quoteAnchor("chat", ids, 0)).toBeUndefined();
});

it("ignores mismatched drafts, temporary items, self references and unbound identities", async () => {
  const { rememberQuoteAnchors, quoteAnchor } = await import("./quoteAnchors");
  rememberQuoteAnchors("chat", "edited", text + "!", draft);
  rememberQuoteAnchors("other", "moved", text, draft);
  expect(quoteAnchor("other", ["moved"], 0)).toBeUndefined();
  expect(quoteAnchor("chat", ["edited"], 0)).toBeUndefined();
  const mixed = {
    ...draft,
    quotes: [
      {
        before: "",
        text: "Repeated excerpt",
        anchor: { conversationId: "chat", itemId: "live:1" },
      },
      draft.quotes[1]!,
    ],
  };
  rememberQuoteAnchors("chat", "stable", text, mixed);
  expect(quoteAnchor("chat", ["stable"], 0)).toBeUndefined();
  expect(quoteAnchor("chat", ["stable"], 1)).toBe("second");
  expect(quoteAnchor("chat", ["stable", "second"], 1)).toBeUndefined();
  viewer.user = null;
  rememberQuoteAnchors("chat", "anonymous", text, draft);
  expect(quoteAnchor("chat", ["anonymous"], 0)).toBeUndefined();
});
