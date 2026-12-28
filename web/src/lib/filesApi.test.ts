// Modified for Triune.
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("./identity", () => ({ authenticatedFetch: vi.fn() }));
vi.mock("./sessionsApi", () => ({ apiErrorFromResponse: vi.fn() }));

import { authenticatedFetch } from "./identity";
import { uploadFile } from "./filesApi";

afterEach(() => vi.resetAllMocks());

describe("uploadFile", () => {
  it.each([
    ["photo.png", "image/png", 4],
    ["notes.txt", "text/plain", 2 * 1024 * 1024],
    ["unknown.bin", "application/octet-stream", 8],
  ] as const)("pins the private upload of %s to the captured target", async (name, type, size) => {
    vi.mocked(authenticatedFetch).mockResolvedValue(Response.json({ id: "stored" }));
    const file = new File([new Uint8Array(size)], name, { type });
    await uploadFile("chat", file, { privateQueue: true, expectedQueueBinding: "original" });
    const [url, init] = vi.mocked(authenticatedFetch).mock.calls[0]!;
    expect(url).toBe("/v1/sessions/chat/resources/files?presentation=true&private_queue=true");
    const headers = new Headers(init?.headers);
    expect(headers.get("X-Triune-Expected-Queue-Binding")).toBe("original");
    expect(headers.has("Content-Type")).toBe(false);
    const form = init!.body as FormData;
    expect(form.get("file")).toMatchObject({ name, type, size });
  });

  it("omits the precondition for a legacy private upload", async () => {
    vi.mocked(authenticatedFetch).mockResolvedValue(Response.json({ id: "stored" }));
    await uploadFile("chat", new File(["text"], "note.txt"), { privateQueue: true });
    const [url, init] = vi.mocked(authenticatedFetch).mock.calls[0]!;
    expect(url).toContain("private_queue=true");
    expect(new Headers(init?.headers).has("X-Triune-Expected-Queue-Binding")).toBe(false);
  });

  it.each([
    ["screenshot.png", "screenshot.png"],
    ["", "image.png"],
  ])("uploads %j as %j without renaming the original File", async (name, expected) => {
    const file = new File([new Uint8Array(4)], name, { type: "image/png" });
    vi.mocked(authenticatedFetch).mockResolvedValue(
      new Response(JSON.stringify({ id: "file_1" }), { status: 201 }),
    );

    const uploaded = await uploadFile("session/1", file);

    expect(authenticatedFetch).toHaveBeenCalledWith(
      "/v1/sessions/session%2F1/resources/files?presentation=true",
      expect.objectContaining({ method: "POST", body: expect.any(FormData) }),
    );
    const form = vi.mocked(authenticatedFetch).mock.calls[0]![1]!.body as FormData;
    expect((form.get("file") as File).name).toBe(expected);
    expect(uploaded.filename).toBe(expected);
    expect(file.name).toBe(name);
  });

  it("prefers the server's authoritative filename", async () => {
    vi.mocked(authenticatedFetch).mockResolvedValue(
      new Response(
        JSON.stringify({
          id: "file_1",
          name: "resource-name",
          metadata: { filename: "stored.png" },
        }),
        { status: 201 },
      ),
    );
    const uploaded = await uploadFile("session_1", new File([], "", { type: "image/png" }));
    expect(uploaded.filename).toBe("stored.png");
  });
});
