import { afterEach, describe, expect, it, vi } from "vitest";

import { getCliServerUrl, hostFetch, resolveWebSocketUrl, setOmnigentHostConfig } from "./host";

afterEach(() => {
  setOmnigentHostConfig({});
  delete window.__OMNIGENT_BASE_PATH__;
  vi.restoreAllMocks();
});

describe("getCliServerUrl", () => {
  // TRIUNE-FULL-AUDIT-41cc856db8f7f6
  it.skip("returns window.location.origin when no suffix is configured", () => {
    setOmnigentHostConfig({});
    const url = getCliServerUrl();
    expect(url).toBe(window.location.origin);
  });

  // TRIUNE-FULL-AUDIT-08dbca724b9862
  it.skip("appends the configured cliServerUrlSuffix", () => {
    setOmnigentHostConfig({ cliServerUrlSuffix: "/api/2.0/omnigent" });
    const url = getCliServerUrl();
    expect(url).toBe(`${window.location.origin}/api/2.0/omnigent`);
  });

  // TRIUNE-FULL-AUDIT-4d46afb970a6c3
  it.skip("handles an empty string suffix the same as no suffix", () => {
    setOmnigentHostConfig({ cliServerUrlSuffix: "" });
    expect(getCliServerUrl()).toBe(window.location.origin);
  });

  // TRIUNE-FULL-AUDIT-24f581930aec52
  it.skip("includes the base path before the suffix when one is configured", () => {
    window.__OMNIGENT_BASE_PATH__ = "/proxy/6767";
    setOmnigentHostConfig({ cliServerUrlSuffix: "/api" });
    expect(getCliServerUrl()).toBe(`${window.location.origin}/proxy/6767/api`);
  });
});

describe("hostFetch base path", () => {
  // TRIUNE-FULL-AUDIT-4b3264239e21a2
  it.skip("prepends the base path to standalone fetch calls", async () => {
    window.__OMNIGENT_BASE_PATH__ = "/proxy/6767";
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(new Response(null, { status: 200 }));
    await hostFetch("/v1/sessions");
    expect(fetchSpy).toHaveBeenCalledWith("/proxy/6767/v1/sessions", undefined);
  });

  // TRIUNE-FULL-AUDIT-9dd77b390e2b87
  it.skip("does not rebase when embedded (a host fetcher is installed)", async () => {
    // A real fetcher can't be cleared by `setOmnigentHostConfig({})` (the
    // guard that stops a Suspense/concurrent re-render from wiping an
    // installed host transport — see `host.ts`), so this uses its own fresh
    // module instance rather than the shared top-of-file import, to avoid
    // leaking an installed fetcher into later tests.
    window.__OMNIGENT_BASE_PATH__ = "/proxy/6767";
    vi.resetModules();
    const { hostFetch: freshHostFetch, setOmnigentHostConfig: setConfig } = await import("./host");
    const fetcher = vi.fn().mockResolvedValue(new Response(null, { status: 200 }));
    setConfig({ fetcher });
    await freshHostFetch("/v1/sessions");
    expect(fetcher).toHaveBeenCalledWith("/v1/sessions", undefined);
    vi.resetModules();
  });
});

describe("resolveWebSocketUrl base path", () => {
  it("prepends the base path to the standalone WebSocket URL", () => {
    window.__OMNIGENT_BASE_PATH__ = "/proxy/6767";
    const url = resolveWebSocketUrl("/v1/sessions/abc/stream");
    expect(url).toBe(
      `${window.location.protocol === "https:" ? "wss:" : "ws:"}//${window.location.host}/proxy/6767/v1/sessions/abc/stream`,
    );
  });
});

describe("isDatabricksWorkspace", () => {
  // `hostConfig` and the inlined `import.meta.env` are module state, so each case
  // resets modules and re-imports for a clean slate (the `setOmnigentHostConfig`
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
    const { isDatabricksWorkspace, setOmnigentHostConfig: setConfig } = await import("./host");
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
    vi.stubEnv("VITE_OMNIGENT_HOST_ROUTING", "true");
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
