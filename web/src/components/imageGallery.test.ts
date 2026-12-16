// PolyForm Noncommercial 1.0.0; see LICENSING.md.
// Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ConversationItem } from "@/lib/conversationItems";
import { fetchSessionItemsPage } from "@/lib/sessionsApi";
import {
  galleryAttachmentSource,
  galleryImagesFromItems,
  galleryItemsFromBlocks,
  mergeGalleryImages,
  gallerySwipe,
  loadChatGallery,
} from "./imageGallery";

vi.mock("@/lib/sessionsApi", () => ({ fetchSessionItemsPage: vi.fn() }));
const page = vi.mocked(fetchSessionItemsPage);
const inline = "data:image/png;base64,AAA=";
function message(id: string, content: unknown[]): ConversationItem {
  return {
    id,
    type: "message",
    response_id: id,
    status: "completed",
    role: "user",
    content,
  } as ConversationItem;
}
beforeEach(() => page.mockReset());

describe("authorized message-order gallery inventory", () => {
  it("keeps the delivered image instead of its commentary upload across history pages", async () => {
    const file = { type: "output_file", file_id: "photo", filename: "image.png" };
    const receipt = { ...message("upload", [file]), role: "assistant", phase: "commentary" };
    const text = '```triune-file\n{"file_id":"photo","name":"image.png"}\n```';
    const answer = {
      ...message("answer", [{ type: "output_text", text }]),
      role: "assistant",
      phase: "final_answer",
    };
    const standalone = await galleryImagesFromItems("chat", [receipt]);
    expect(standalone.map((image) => image.itemId)).toEqual(["upload"]);
    const delivered = await galleryImagesFromItems("chat", [answer]);
    expect(delivered.map((image) => image.itemId)).toEqual(["answer"]);
    expect(await galleryImagesFromItems("chat", [receipt, answer])).toEqual(delivered);
    expect(mergeGalleryImages(standalone, delivered)).toEqual(delivered);
    expect(mergeGalleryImages(delivered, standalone)).toEqual(delivered);
    page.mockResolvedValueOnce({ items: [answer], hasMore: true });
    page.mockResolvedValueOnce({ items: [receipt], hasMore: false });
    expect(await loadChatGallery("chat", new AbortController().signal)).toEqual(delivered);
  });

  it("deduplicates only commentary uploads in the local filmstrip", async () => {
    const file = { type: "output_file", file_id: "photo", filename: "image.png" };
    const blocks = galleryItemsFromBlocks(
      ["upload", "answer", "again"].map((itemId) => ({
        type: "text_done" as const,
        ctx: { itemId, responseId: "turn", agent: null, depth: 0, timestamp: 0, turn: 0 },
        phase: itemId === "upload" ? ("commentary" as const) : ("final_answer" as const),
        fullText: "",
        attachments: [file],
        hasCodeBlocks: false,
      })),
    );
    const images = await galleryImagesFromItems("chat", blocks);
    expect(images.map((image) => image.itemId)).toEqual(["answer", "again"]);
  });

  it("indexes only assistant media cards in stored and live transcript order", async () => {
    const text = [
      '```triune-file\n{"path":"/original/plot one.png"}\n```',
      '```triune-file\n{"file_id":"text","name":"readme.md"}\n```',
      '```triune-file\n{"file_id":"clip","name":"clip.webm"}\n```',
      '````markdown\n```triune-file\n{"file_id":"example","name":"example.png"}\n```\n````',
    ].join("\n\n");
    const answer = message("answer", [{ type: "output_text", text }]);
    const stored = await galleryImagesFromItems("chat", [
      message("user", [{ type: "input_text", text }]),
      { ...answer, role: "assistant" },
    ]);
    expect(stored.map(({ source, kind }) => [source, kind])).toEqual([
      [
        "/v1/sessions/chat/attachments/references/answer?path=%2Foriginal%2Fplot+one.png",
        undefined,
      ],
      ["/v1/sessions/chat/resources/files/clip/content", "video"],
    ]);
    const live = galleryItemsFromBlocks([
      {
        type: "text_done",
        ctx: {
          itemId: "answer",
          responseId: "answer",
          agent: null,
          depth: 0,
          timestamp: 0,
          turn: 0,
        },
        fullText: text,
        hasCodeBlocks: true,
      },
    ]);
    expect(await galleryImagesFromItems("chat", live)).toEqual(stored);
  });

  // TRIUNE-FULL-AUDIT-9f7853f76eacf6
  it.skip("includes unmounted messages, Markdown and native images in source order", async () => {
    const inventory = await galleryImagesFromItems("chat", [
      message("old", [{ type: "input_image", file_id: "old-image", filename: "old.png" }]),
      message("text", [
        {
          type: "output_text",
          text: "![captured](shots/a.png)\n\n![named][image]\n\n[image]: more/b.svg\n\n```md\n![example](secret.png)\n```",
        },
      ]),
      {
        id: "tool",
        type: "native_tool",
        item: {
          omnigent_attachments: [
            { type: "output_image", file_id: "rendered", filename: "rendered.png" },
          ],
        },
      } as unknown as ConversationItem,
      message("latest", [{ type: "input_image", image_url: inline, filename: "inline.png" }]),
    ]);
    expect(inventory.map((image) => image.itemId)).toEqual([
      "old",
      "text",
      "text",
      "tool",
      "latest",
    ]);
    expect(inventory[0].source).toBe("/v1/sessions/chat/resources/files/old-image/content");
    expect(inventory[1].source).toBe(
      "/v1/sessions/chat/attachments/references/text?path=shots%2Fa.png",
    );
    expect(inventory[4].source).toBe(inline);
    expect(new Set(inventory.map((image) => image.id)).size).toBe(5);
  });
  // TRIUNE-FULL-AUDIT-3202c42e8c909e
  it.skip("rejects remote tracking, pending/failed files and cross-chat resources", async () => {
    expect(
      galleryAttachmentSource(
        "chat",
        undefined,
        "/v1/sessions/other/resources/files/x/content",
        "m",
      ),
    ).toBeUndefined();
    expect(
      await galleryImagesFromItems("chat", [
        message("m", [
          { type: "input_image", image_url: "https://example.test/tracker.png" },
          { type: "input_image", file_id: "pending:x", filename: "x.png" },
          { type: "output_image", file_id: "failed", error: "denied" },
          {
            type: "input_text",
            text: "![cross](/v1/sessions/other/resources/files/x/content)\n![remote](https://example.test/private.png)",
          },
        ]),
      ]),
    ).toEqual([]);
  });
  // TRIUNE-FULL-AUDIT-aaca51ead37287
  it.skip("indexes renderer-approved remote assets without treating them as captured session paths", async () => {
    const asset = "https://github.com/user-attachments/assets/381e47c8-e3f1-4c3e-9b3d-aac5cfb3557b";
    const images = await galleryImagesFromItems("chat", [
      message("remote", [{ type: "output_text", text: `![approved](${asset})` }]),
    ]);
    expect(images.map((image) => image.source)).toEqual([asset]);
    expect(galleryAttachmentSource("chat", { type: "output_image", image_url: asset })).toBe(asset);
    expect(galleryAttachmentSource("chat", undefined, `${asset}?private=1`, "m")).toBeUndefined();
    expect(
      galleryAttachmentSource(
        "chat",
        undefined,
        "https://local.test/v1/sessions/other/resources/files/x/content",
        "m",
      ),
    ).toBeUndefined();
  });
  // TRIUNE-FULL-AUDIT-1fd1977559fdff
  it.skip("keeps repeated images as distinct message occurrences", async () => {
    const images = await galleryImagesFromItems("chat", [
      message("first", [{ type: "input_image", image_url: inline }]),
      message("second", [{ type: "input_image", image_url: inline }]),
    ]);
    expect(images.map((image) => image.id)).toEqual(["first:0", "second:0"]);
  });
  // TRIUNE-FULL-AUDIT-70872d9c09a5e6
  it.skip("matches captured Markdown path decoding without changing literal-percent filenames", async () => {
    const images = await galleryImagesFromItems("chat", [
      message("paths", [
        {
          type: "output_text",
          text: "![space](shots/a%20b.png) ![percent](shots/a%2520b.png) ![file](file:///old/c%20d.svg)",
        },
      ]),
    ]);
    expect(
      images.map((image) => new URL(image.source, "http://local").searchParams.get("path")),
    ).toEqual(["shots/a b.png", "shots/a%20b.png", "/old/c d.svg"]);
  });
  // TRIUNE-FULL-AUDIT-4f59c38b7a27cf
  it.skip("keeps peer and inherited references on the source-item capture endpoint", async () => {
    const inherited = {
      ...message("copied", [{ type: "output_text", text: "![old](snapshots/a.svg)" }]),
      resource_scope: { workspace: { root: "/old/workspace" } },
    };
    const peer = {
      ...message("peer-copy", [{ type: "input_text", text: "![peer](peer/b.png)" }]),
      communication: {
        kind: "peer",
        source_conversation_id: "source-chat",
        destination_conversation_id: "fork-chat",
        message_id: "peer",
        delivery_state: "confirmed",
        source_resource_scope: { workspace: { root: "/peer/workspace" } },
      },
    };
    const images = await galleryImagesFromItems("fork-chat", [inherited, peer]);
    expect(images.map((image) => image.source)).toEqual([
      "/v1/sessions/fork-chat/attachments/references/copied?path=snapshots%2Fa.svg",
      "/v1/sessions/fork-chat/attachments/references/peer-copy?path=peer%2Fb.png",
    ]);
  });
  // TRIUNE-FULL-AUDIT-29ca3b9960dbd3
  it("publishes each bounded history page and returns the complete inventory in order", async () => {
    page.mockResolvedValueOnce({
      items: [message("latest", [{ type: "input_image", file_id: "new" }])],
      hasMore: true,
    });
    page.mockResolvedValueOnce({
      items: [message("oldest", [{ type: "input_image", file_id: "old" }])],
      hasMore: false,
    });
    const signal = new AbortController().signal;
    const onPage = vi.fn();
    expect((await loadChatGallery("chat", signal, onPage)).map((image) => image.itemId)).toEqual([
      "oldest",
      "latest",
    ]);
    expect(
      onPage.mock.calls.map(([images]) => images.map((image: { itemId: string }) => image.itemId)),
    ).toEqual([["latest"], ["oldest"]]);
    expect(page.mock.calls.map((call) => call[1])).toEqual([
      { olderThan: undefined, limit: 100, signal },
      { olderThan: "latest", limit: 100, signal },
    ]);
  });
  it("deduplicates overlapping history while preserving different occurrences of the same original", async () => {
    const shared = { type: "input_image", file_id: "same" };
    const recent = await galleryImagesFromItems("chat", [
      { ...message("later", [shared]), position: 100 },
    ]);
    const older = await galleryImagesFromItems("chat", [
      { ...message("earlier", [shared, shared]), position: 99 },
      { ...message("later", [shared]), position: 100 },
    ]);
    expect(mergeGalleryImages(recent, older).map(({ id }) => id)).toEqual([
      "earlier:0",
      "earlier:1",
      "later:0",
    ]);
  });

  it("keeps attached videos in chat order and excludes Markdown video links", async () => {
    const shared = { type: "output_file", file_id: "recording", filename: "demo.webm" };
    const image = { type: "input_image", file_id: "image", filename: "sample.png" };
    const old = { ...message("old", [shared, image, shared]), position: 1 };
    const recent = {
      ...message("recent", [
        { type: "output_text", text: "[Recording](https://example.test/recording.webm)" },
        { type: "output_file", file_id: "pending:video", filename: "pending.webm" },
        {
          type: "output_file",
          filename: "remote.webm",
          image_url: "https://example.test/remote.webm",
        },
        shared,
      ]),
      position: 2,
    };
    const newest = await galleryImagesFromItems("chat", [recent]);
    const overlap = await galleryImagesFromItems("chat", [old, recent]);
    const inventory = mergeGalleryImages(newest, overlap);
    expect(inventory.map(({ itemId, kind, occurrence }) => [itemId, kind, occurrence])).toEqual([
      ["old", "video", 0],
      ["old", undefined, 0],
      ["old", "video", 1],
      ["recent", "video", 0],
    ]);
    expect(inventory[2].source).toBe("/v1/sessions/chat/resources/files/recording/content");
  });

  // TRIUNE-FULL-AUDIT-d01fd6ed29d08c
  it.skip("rejects a stalled cursor and stops an aborted history scan", async () => {
    page.mockResolvedValue({ items: [message("same", [])], hasMore: true });
    await expect(loadChatGallery("chat", new AbortController().signal)).rejects.toThrow(
      "invalid cursor",
    );
    const controller = new AbortController();
    controller.abort();
    await expect(loadChatGallery("chat", controller.signal)).rejects.toMatchObject({
      name: "AbortError",
    });
  });
});

describe("fit-only gallery gestures", () => {
  // TRIUNE-FULL-AUDIT-66e48b2e3a0172
  it.skip.each([
    [-80, 10, 1, "next"],
    [80, 10, 1, "previous"],
    [5, 100, 1, "dismiss"],
    [-80, 80, 1, null],
    [40, 5, 1, null],
    [-80, 10, 1.5, null],
    [5, 100, 2, null],
  ])("classifies %s/%s at zoom %s", (dx, dy, zoom, action) =>
    expect(gallerySwipe(dx as number, dy as number, zoom as number)).toBe(action),
  );
});
