// Modified for Triune.
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  getCliServerUrl,
  hostFetch,
  mobileChatAllowed,
  resolveWebSocketUrl,
  setMobileChatAccess,
  setTriuneHostConfig,
} from "./host";

afterEach(() => {
  setMobileChatAccess(undefined);
  vi.unstubAllGlobals();
  setTriuneHostConfig({});
  delete window.__TRIUNE_BASE_PATH__;
  vi.restoreAllMocks();
});

describe("mobile disclosure transport", () => {
  const revision = "a".repeat(64);
  const header = "X-Triune-Mobile-Disclosure";

  it("binds only private same-origin mutations to the active store disclosure", async () => {
    const fetcher = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response());
    window.__TRIUNE_BASE_PATH__ = "/triune";
    setMobileChatAccess(() => true, { revision, review: vi.fn() });
    const post = { method: "POST", headers: { "content-type": "application/json" } };
    await hostFetch("/v1/sessions", post);
    expect(fetcher).toHaveBeenLastCalledWith("/triune/v1/sessions", post);
    vi.stubGlobal("triuneNative", { kind: "android", storeRelease: true });
    await hostFetch("/v1/sessions");
    const publicPaths = [
      "/auth/login",
      "/auth/register",
      "/v1/info",
      "/api/public/abc",
      "/v1/links/example",
      "/c/example",
      "https://external.example.org/triune/v1/sessions",
      window.location.origin + "/other/v1/sessions",
    ];
    await Promise.all(publicPaths.map((path) => hostFetch(path, post)));
    for (const [, init] of fetcher.mock.calls) {
      expect(new Headers(init?.headers).has(header)).toBe(false);
    }
    fetcher.mockClear();
    const privatePaths = [
      "/v1/sessions",
      "/api/mobile/reports",
      window.location.origin + "/triune/v1/sessions",
    ];
    await Promise.all(privatePaths.map((path) => hostFetch(path, post)));
    expect(fetcher).toHaveBeenCalledTimes(privatePaths.length);
    for (const [, init] of fetcher.mock.calls) {
      expect(init).toMatchObject({ mode: "same-origin", redirect: "error" });
      expect(new Headers(init?.headers).get(header)).toBe(revision);
      expect(new Headers(init?.headers).get("Content-Type")).toBe("application/json");
    }
    expect(post.headers).toEqual({ "content-type": "application/json" });
  });

  it("ignores unrelated preconditions and late review responses from replaced grants", async () => {
    vi.stubGlobal("triuneNative", { kind: "ios", storeRelease: true });
    const review = vi.fn();
    const post = { method: "PATCH" };
    const fetcher = vi.spyOn(globalThis, "fetch");
    setMobileChatAccess(() => true, { revision, review });
    fetcher.mockResolvedValueOnce(new Response(null, { status: 412 }));
    await hostFetch("/v1/sessions/example", post);
    const rejected = new Response(null, {
      status: 412,
      headers: { "X-Triune-Mobile-Review": "required" },
    });
    fetcher.mockResolvedValue(rejected);
    const old = hostFetch("/v1/sessions/example", post);
    setMobileChatAccess(() => true, { revision, review });
    await old;
    expect(review).not.toHaveBeenCalled();
    expect(mobileChatAllowed()).toBe(true);
    await Promise.all([hostFetch("/v1/sessions/a", post), hostFetch("/v1/sessions/b", post)]);
    expect(mobileChatAllowed()).toBe(false);
    expect(review).toHaveBeenCalledOnce();
    expect(fetcher).toHaveBeenCalledTimes(4);
  });
});

describe("getCliServerUrl", () => {
  // TRIUNE-FULL-AUDIT-41cc856db8f7f6
  it.skip("returns window.location.origin when no suffix is configured", () => {
    setTriuneHostConfig({});
    const url = getCliServerUrl();
    expect(url).toBe(window.location.origin);
  });

  // TRIUNE-FULL-AUDIT-08dbca724b9862
  it.skip("appends the configured cliServerUrlSuffix", () => {
    setTriuneHostConfig({ cliServerUrlSuffix: "/api/2.0/triune" });
    const url = getCliServerUrl();
    expect(url).toBe(`${window.location.origin}/api/2.0/triune`);
  });

  // TRIUNE-FULL-AUDIT-4d46afb970a6c3
  it.skip("handles an empty string suffix the same as no suffix", () => {
    setTriuneHostConfig({ cliServerUrlSuffix: "" });
    expect(getCliServerUrl()).toBe(window.location.origin);
  });

  // TRIUNE-FULL-AUDIT-24f581930aec52
  it.skip("includes the base path before the suffix when one is configured", () => {
    window.__TRIUNE_BASE_PATH__ = "/proxy/6767";
    setTriuneHostConfig({ cliServerUrlSuffix: "/api" });
    expect(getCliServerUrl()).toBe(`${window.location.origin}/proxy/6767/api`);
  });
});

describe("hostFetch base path", () => {
  // TRIUNE-FULL-AUDIT-4b3264239e21a2
  it.skip("prepends the base path to standalone fetch calls", async () => {
    window.__TRIUNE_BASE_PATH__ = "/proxy/6767";
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(new Response(null, { status: 200 }));
    await hostFetch("/v1/sessions");
    expect(fetchSpy).toHaveBeenCalledWith("/proxy/6767/v1/sessions", undefined);
  });

  // TRIUNE-FULL-AUDIT-9dd77b390e2b87
  it.skip("does not rebase when embedded (a host fetcher is installed)", async () => {
    // A real fetcher can't be cleared by `setTriuneHostConfig({})` (the
    // guard that stops a Suspense/concurrent re-render from wiping an
    // installed host transport — see `host.ts`), so this uses its own fresh
    // module instance rather than the shared top-of-file import, to avoid
    // leaking an installed fetcher into later tests.
    window.__TRIUNE_BASE_PATH__ = "/proxy/6767";
    vi.resetModules();
    const { hostFetch: freshHostFetch, setTriuneHostConfig: setConfig } = await import("./host");
    const fetcher = vi.fn().mockResolvedValue(new Response(null, { status: 200 }));
    setConfig({ fetcher });
    await freshHostFetch("/v1/sessions");
    expect(fetcher).toHaveBeenCalledWith("/v1/sessions", undefined);
    vi.resetModules();
  });
});

describe("resolveWebSocketUrl base path", () => {
  it("prepends the base path to the standalone WebSocket URL", () => {
    window.__TRIUNE_BASE_PATH__ = "/proxy/6767";
    const url = resolveWebSocketUrl("/v1/sessions/abc/stream");
    expect(url).toBe(
      `${window.location.protocol === "https:" ? "wss:" : "ws:"}//${window.location.host}/proxy/6767/v1/sessions/abc/stream`,
    );
  });
});

describe("isDatabricksWorkspace", () => {
  // `hostConfig` and the inlined `import.meta.env` are module state, so each case
  // resets modules and re-imports for a clean slate (the `setTriuneHostConfig`
  // guard won't let an empty config clear an installed fetcher otherwise).
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  // TRIUNE-FULL-AUDIT-d3c9e7e7302bec
  it.skip("is false for a bare local / self-hosted server (no fetcher, no flag)", async () => {
    const { isDatabricksWorkspace } = await import("./host");
    expect(isDatabricksWorkspace()).toBe(false);
  });

  // TRIUNE-FULL-AUDIT-b981d4535c9284
  it.skip("is true when embedded (a host fetcher is installed)", async () => {
    const { isDatabricksWorkspace, setTriuneHostConfig: setConfig } = await import("./host");
    setConfig({ fetcher: (path, init) => fetch(path, init) });
    expect(isDatabricksWorkspace()).toBe(true);
  });

  // TRIUNE-FULL-AUDIT-8c6aa915d055ef
  it.skip("is true in standalone dev against a workspace (VITE_DATABRICKS_WORKSPACE)", async () => {
    // `npm run dev` at a workspace URL installs no fetcher; the build-time flag
    // is the only signal that the server is a Databricks workspace.
    vi.stubEnv("VITE_DATABRICKS_WORKSPACE", "true");
    const { isDatabricksWorkspace } = await import("./host");
    expect(isDatabricksWorkspace()).toBe(true);
  });
});

describe("isHostRoutingEnabled", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  // TRIUNE-FULL-AUDIT-316d2264779f11
  it.skip("defaults to disabled for an OSS server", async () => {
    const { isHostRoutingEnabled } = await import("./host");
    expect(isHostRoutingEnabled()).toBe(false);
  });

  // TRIUNE-FULL-AUDIT-5a818fe1f4ceb4
  it.skip("enables OSS host routing without enabling Databricks behavior", async () => {
    vi.stubEnv("VITE_TRIUNE_HOST_ROUTING", "true");
    const { isHostRoutingEnabled, isDatabricksWorkspace } = await import("./host");
    expect(isHostRoutingEnabled()).toBe(true);
    expect(isDatabricksWorkspace()).toBe(false);
  });

  // TRIUNE-FULL-AUDIT-d568b03cc292a3
  it.skip("keeps host routing enabled for Databricks", async () => {
    vi.stubEnv("VITE_DATABRICKS_WORKSPACE", "true");
    const { isHostRoutingEnabled } = await import("./host");
    expect(isHostRoutingEnabled()).toBe(true);
  });
});
