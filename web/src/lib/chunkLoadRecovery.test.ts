// Modified for Triune.
import { IDBFactory } from "fake-indexeddb";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { isChunkLoadError, reloadAfterChunkError } from "./chunkLoadRecovery";

const reload = vi.fn();

beforeEach(() => {
  sessionStorage.clear();
  reload.mockReset();
  vi.stubGlobal("location", { reload });
  vi.spyOn(navigator, "onLine", "get").mockReturnValue(true);
  vi.spyOn(Date, "now").mockReturnValue(1_000_000);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  sessionStorage.clear();
});

describe("isChunkLoadError", () => {
  it.each([
    new TypeError("Failed to fetch dynamically imported module: https://example.com/assets/old.js"),
    new TypeError("Importing a module script failed."),
    new TypeError("error loading dynamically imported module: https://example.com/assets/old.js"),
    new Error("Unable to preload CSS for /assets/old.css"),
    Object.assign(new Error("Loading chunk 123 failed."), { name: "ChunkLoadError" }),
    Object.assign(new Error("Loading CSS chunk 123 failed."), { code: "CSS_CHUNK_LOAD_FAILED" }),
    { message: "Failed to fetch dynamically imported module: /assets/old.js" },
  ])("recognizes a chunk load failure: %s", (error) => {
    expect(isChunkLoadError(error)).toBe(true);
  });

  it.each([
    new Error("render failed"),
    new TypeError("Cannot read properties of undefined (reading 'default')"),
    new TypeError("Failed to fetch"),
    new SyntaxError("Unexpected token"),
    null,
    undefined,
    "Failed to fetch",
    {},
    { message: 42 },
  ])("does not classify other failures as deployment errors: %s", (error) => {
    expect(isChunkLoadError(error)).toBe(false);
  });
});

describe("reloadAfterChunkError", () => {
  it("records the guard before refreshing the current URL", async () => {
    reload.mockImplementation(() => {
      expect(sessionStorage.getItem("triune:chunk-reload-at")).toBe("1000000");
    });

    expect(await reloadAfterChunkError()).toBe(true);
    expect(reload).toHaveBeenCalledExactlyOnceWith();
  });

  it("does not reload twice for concurrent failures", async () => {
    const attempts = await Promise.all([reloadAfterChunkError(), reloadAfterChunkError()]);
    expect(attempts).toEqual([true, false]);
    expect(reload).toHaveBeenCalledOnce();
  });

  it("retains the cooldown after a new document loads", async () => {
    await reloadAfterChunkError();
    vi.resetModules();
    const freshPage = await import("./chunkLoadRecovery");

    expect(await freshPage.reloadAfterChunkError()).toBe(false);
    expect(reload).toHaveBeenCalledOnce();
  });

  it.each(["saved", "failed", "offline", "cooldown", "edited", "viewer"] as const)(
    "rechecks an existing chat's draft before reload (%s)",
    async (outcome) => {
      vi.stubGlobal("indexedDB", new IDBFactory());
      vi.resetModules();
      const session = await import("./sessionDrafts");
      const recovery = await import("./chunkLoadRecovery");
      session.initializeSessionDraftPersistence("owner");
      await session.waitForSessionDraftSave();
      let finish!: () => void;
      const bytes = new Promise<ArrayBuffer>((resolve, reject) => {
        finish = () =>
          outcome === "failed" ? reject(new Error("quota")) : resolve(new ArrayBuffer(1));
      });
      const file = Object.assign(new File(["x"], "x.txt"), { arrayBuffer: () => bytes });
      session.setSessionDraft("chat", { text: "save me", files: [file] });
      const result = recovery.reloadAfterChunkError();
      expect(reload).not.toHaveBeenCalled();
      expect(sessionStorage.getItem("triune:chunk-reload-at")).toBeNull();
      if (outcome === "offline") vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
      if (outcome === "cooldown") sessionStorage.setItem("triune:chunk-reload-at", "999999");
      if (outcome === "edited")
        session.setSessionDraft("chat", { text: "new text", files: [file] });
      if (outcome === "viewer") session.initializeSessionDraftPersistence("other");
      finish();
      expect(await result).toBe(outcome === "saved");
      if (outcome === "viewer") await session.waitForSessionDraftSave();
      expect(reload).toHaveBeenCalledTimes(outcome === "saved" ? 1 : 0);
      if (outcome !== "saved")
        expect(sessionStorage.getItem("triune:chunk-reload-at")).toBe(
          outcome === "cooldown" ? "999999" : null,
        );
    },
  );

  it("allows recovery from a later deployment after the cooldown", async () => {
    await reloadAfterChunkError();
    vi.mocked(Date.now).mockReturnValue(1_059_999);
    expect(await reloadAfterChunkError()).toBe(false);
    vi.mocked(Date.now).mockReturnValue(1_060_000);
    expect(await reloadAfterChunkError()).toBe(true);
    expect(reload).toHaveBeenCalledTimes(2);
  });

  it("does not spend the automatic retry while offline", async () => {
    vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
    expect(await reloadAfterChunkError()).toBe(false);
    expect(reload).not.toHaveBeenCalled();
    expect(sessionStorage.getItem("triune:chunk-reload-at")).toBeNull();
  });

  it.each(["getItem", "setItem"] as const)(
    "does not reload if storage.%s throws",
    async (method) => {
      vi.spyOn(Storage.prototype, method).mockImplementation(() => {
        throw new Error("Storage unavailable");
      });
      expect(await reloadAfterChunkError()).toBe(false);
      expect(reload).not.toHaveBeenCalled();
    },
  );

  it("does not reload if sessionStorage itself is blocked", async () => {
    vi.spyOn(globalThis, "sessionStorage", "get").mockImplementation(() => {
      throw new DOMException("Storage blocked", "SecurityError");
    });
    expect(await reloadAfterChunkError()).toBe(false);
    expect(reload).not.toHaveBeenCalled();
  });
});
