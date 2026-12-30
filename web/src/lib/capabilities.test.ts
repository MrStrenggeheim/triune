// Modified for Triune.

// Unit tests for `capabilities.ts` — the `/v1/info` probe's defensive parse
// and the sandbox-provider option helpers.
//
// `capabilities.ts` caches the probe result at module scope, so each test calls
// `vi.resetModules()` and re-imports to start from a clean slate.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
// resolveServerInfo is imported dynamically inside each probe (below) so every
// test starts from a fresh module cache; only the pure helpers are static.
import { sandboxOptionLabel, sandboxProviderOptions } from "./capabilities";
import type { ServerInfo } from "./capabilities";

/** A ServerInfo with only the sandbox fields a test cares about set. */
function info(overrides: Partial<ServerInfo>): ServerInfo {
  return {
    accounts_enabled: false,
    single_user: true,
    login_url: null,
    needs_setup: false,
    managed_sandboxes_enabled: true,
    sandbox_provider: null,
    sandbox_providers: [],
    enabled_connections: [],
    sharing_mode: "on",
    public_sharing_enabled: true,
    server_version: null,
    smart_routing_enabled: false,
    smart_routing_sources: { external: false, oss: false },
    features: {},
    harness_install_enabled: false,
    installable_harnesses: [],
    dictation_available: false,
    ...overrides,
  };
}

function mockJsonResponse(body: unknown, init?: { ok?: boolean }): Response {
  return {
    ok: init?.ok ?? true,
    status: 200,
    statusText: "OK",
    json: async () => body,
  } as unknown as Response;
}

const fetchMock = vi.fn();

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
  vi.resetModules();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/** Probe once against *body* and hand back the parsed `ServerInfo`. */
async function probe(body: unknown) {
  fetchMock.mockResolvedValueOnce(mockJsonResponse(body));
  const { resolveServerInfo } = await import("./capabilities");
  return resolveServerInfo();
}

describe("shared server discovery", () => {
  it.each(["network", "503"])("shares one retry after a transient %s failure", async (failure) => {
    const api = await import("./capabilities");
    if (failure === "network") fetchMock.mockRejectedValueOnce(new TypeError("fetch failed"));
    else fetchMock.mockResolvedValueOnce(new Response(null, { status: 503 }));
    fetchMock.mockResolvedValueOnce(Response.json({ durable_message_queue: true }));
    const first = api.resolveServerInfo();
    const concurrent = api.resolveServerInfo();
    expect(api.getCachedServerInfo()).toBeNull();
    const pending = api.pendingServerInfoProbe();
    const result = await first;
    expect(result.durable_message_queue).toBe(true);
    expect(await concurrent).toBe(result);
    expect(await pending).toBe(result);
    expect(await api.resolveServerInfo()).toBe(result);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[1][1].signal).toBeDefined();
  });

  it.each([301, 302, 307, 401, 403, 404, 429, 501])("does not retry HTTP %i", async (status) => {
    const api = await import("./capabilities");
    fetchMock.mockResolvedValueOnce(new Response(null, { status }));
    expect(await api.resolveServerInfo()).toBe(api.FALLBACK_SERVER_INFO);
    expect(fetchMock).toHaveBeenCalledExactlyOnceWith("/v1/info", { redirect: "manual" });
  });

  it.each(["bad JSON", "old server", "offline", "abort", "mobile redirect"])(
    "does not retry %s",
    async (scenario) => {
      const api = await import("./capabilities");
      if (scenario === "bad JSON") fetchMock.mockResolvedValueOnce(new Response("{"));
      if (scenario === "old server") fetchMock.mockResolvedValueOnce(Response.json({}));
      if (scenario === "offline") {
        vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
        fetchMock.mockRejectedValueOnce(new TypeError("offline"));
      }
      if (scenario === "abort") fetchMock.mockRejectedValueOnce(new DOMException("", "AbortError"));
      if (scenario === "mobile redirect") {
        vi.spyOn(await import("./nativeBridge"), "isMobileStoreRelease").mockReturnValue(true);
        fetchMock.mockRejectedValueOnce(new TypeError("redirect blocked"));
      }
      expect((await api.resolveServerInfo()).durable_message_queue).toBeFalsy();
      expect(fetchMock).toHaveBeenCalledOnce();
    },
  );

  it("does not retry a transient status reached through a host redirect", async () => {
    const api = await import("./capabilities");
    const redirected = new Response(null, { status: 503 });
    Object.defineProperty(redirected, "redirected", { value: true });
    fetchMock.mockResolvedValueOnce(redirected);
    expect(await api.resolveServerInfo()).toBe(api.FALLBACK_SERVER_INFO);
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it("caches the fallback after two failures", async () => {
    const api = await import("./capabilities");
    fetchMock.mockResolvedValue(new Response(null, { status: 502 }));
    expect(await api.resolveServerInfo()).toBe(api.FALLBACK_SERVER_INFO);
    expect(await api.resolveServerInfo()).toBe(api.FALLBACK_SERVER_INFO);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("renders on the original boot deadline while the shared probe is pending", async () => {
    const api = await import("./capabilities");
    const { createBootServerInfo, SERVER_INFO_OFFLINE_FALLBACK } =
      await import("./bootCapabilities");
    vi.useFakeTimers();
    try {
      let finish!: (response: Response) => void;
      fetchMock.mockReturnValueOnce(
        new Promise<Response>((resolve) => {
          setTimeout(resolve, 1200, new Response(null, { status: 504 }));
        }),
      );
      fetchMock.mockReturnValueOnce(
        new Promise<Response>((resolve) => {
          finish = resolve;
        }),
      );
      const boot = createBootServerInfo(api.resolveServerInfo());
      await vi.advanceTimersByTimeAsync(1500);
      expect(await boot.initial).toBe(SERVER_INFO_OFFLINE_FALLBACK);
      expect(api.getCachedServerInfo()).toBeNull();
      finish(Response.json({ durable_message_queue: true }));
      expect((await boot.settled).durable_message_queue).toBe(true);
      expect(fetchMock).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("sandboxProviderOptions", () => {
  it("yields one entry per configured provider, in order", () => {
    // The order the operator configured is the order the user sees.
    expect(
      sandboxProviderOptions(
        info({ sandbox_provider: "modal", sandbox_providers: ["modal", "e2b", "daytona"] }),
      ),
    ).toEqual(["modal", "e2b", "daytona"]);
  });

  it("falls back to the single provider when the list is empty", () => {
    // An older server reports only the scalar, and must still offer a row.
    expect(
      sandboxProviderOptions(info({ sandbox_provider: "modal", sandbox_providers: [] })),
    ).toEqual(["modal"]);
  });

  it("yields one unnamed row when the server names no provider", () => {
    // An embedding deployment may enable sandboxes without naming one.
    const options = sandboxProviderOptions(info({}));
    expect(options).toEqual([null]);
    expect(sandboxOptionLabel(options[0])).toBe("New Sandbox");
  });
});

describe("resolveServerInfo sandbox_providers", () => {
  it.each([undefined, "true", true])(
    "requires explicit release notice support (%s)",
    async (value) => {
      const result = await probe({ capabilities: { release_notice: value, server_update: true } });
      expect(result.capabilities).toEqual({ release_notice: value === true, server_update: true });
    },
  );
  it.each([undefined, false, "true", true])(
    "parses durable message queues only when explicitly enabled (%s)",
    async (value) => {
      expect((await probe({ durable_message_queue: value })).durable_message_queue).toBe(
        value === true,
      );
    },
  );
  // TRIUNE-FULL-AUDIT-6a442e656815a7
  it.skip.each([undefined, false, "true", true])(
    "parses host initial-input support explicitly (%s)",
    async (value) => {
      expect((await probe({ durable_host_initial_input: value })).durable_host_initial_input).toBe(
        value === true,
      );
    },
  );
  // TRIUNE-FULL-AUDIT-ab92726805228a
  it.skip.each([undefined, false, "true", true])(
    "requires an explicit durable-input capability (%s)",
    async (value) => {
      expect((await probe({ durable_initial_input: value })).durable_initial_input).toBe(
        value === true,
      );
    },
  );

  // TRIUNE-FULL-AUDIT-c7fdef17a15890
  it.skip.each([undefined, null, "", "manage", 2, true])(
    "defaults an absent or invalid public ceiling %s to Read",
    async (value) => {
      expect((await probe({ public_sharing_max_level: value })).public_sharing_max_level).toBe(
        "read",
      );
    },
  );

  // TRIUNE-FULL-AUDIT-ebad8a2150ff14
  it.skip("recognizes an explicit public Edit ceiling", async () => {
    expect((await probe({ public_sharing_max_level: "edit" })).public_sharing_max_level).toBe(
      "edit",
    );
  });

  it("keeps the provider list from the probe", async () => {
    // Regression: the probe rebuilds ServerInfo field by field, so a
    // forgotten field is dropped before any component sees it.
    const resolved = await probe({
      managed_sandboxes_enabled: true,
      sandbox_provider: "modal",
      sandbox_providers: ["modal", "e2b"],
    });
    expect(resolved.sandbox_providers).toEqual(["modal", "e2b"]);
  });

  it("defaults the provider list to empty when the server omits it", async () => {
    // Must land as [] so sandboxProviderOptions can read .length.
    const resolved = await probe({
      managed_sandboxes_enabled: true,
      sandbox_provider: "modal",
    });
    expect(resolved.sandbox_providers).toEqual([]);
    expect(sandboxProviderOptions(resolved)).toEqual(["modal"]);
  });

  it("drops non-string entries from the provider list", async () => {
    // /v1/info is untrusted input, as with installable_harnesses.
    const resolved = await probe({
      managed_sandboxes_enabled: true,
      sandbox_providers: ["modal", 7, null, "e2b"],
    });
    expect(resolved.sandbox_providers).toEqual(["modal", "e2b"]);
  });
});

describe("mobile companion disclosure", () => {
  const profile = {
    version: 1,
    revision: "a0".repeat(32),
    operator: "Example server",
    recipients: ["Provider A", "Provider B"],
    privacy_url: "https://example.org/privacy/",
  };

  it("preserves the complete disclosure", async () => {
    expect((await probe({ mobile_companion: profile })).mobile_companion).toEqual(profile);
  });

  const demo = { ...profile, demo: true, revision: undefined, privacy_url: "/privacy/" };

  it("accepts the local notice for an explicit demo without a disclosure revision", async () => {
    expect((await probe({ mobile_companion: demo })).mobile_companion).toEqual(demo);
  });

  it.each([
    { privacy_url: "https://example.org/privacy/" },
    { privacy_url: "//example.org/privacy/" },
    { privacy_url: "privacy/" },
    { privacy_url: "/privacy" },
    { privacy_url: "/privacy/?sample=1" },
    { privacy_url: "/privacy/#sample" },
    { revision: profile.revision },
  ])("rejects the demo profile for %j", async (change) => {
    const parsed = await probe({ mobile_companion: { ...demo, ...change } });
    expect(parsed.mobile_companion).toBeUndefined();
  });

  it.each([
    { version: 2 },
    { demo: "true" },
    { demo: false, privacy_url: "/privacy/" },
    { revision: undefined },
    { revision: "A".repeat(64) },
    { revision: "z".repeat(64) },
    { revision: "a".repeat(63) },
    { revision: "a".repeat(65) },
    { operator: " " },
    { recipients: [] },
    { recipients: ["Provider A", 1] },
    { recipients: ["Provider A", "\u202eB"] },
    { privacy_url: "/privacy/" },
    { privacy_url: "http://example.org/" },
    { privacy_url: "https://user@example.org/" },
    { privacy_url: "https://127.0.0.1/" },
    { privacy_url: "https://server.local/" },
    { privacy_url: "https://example.org/?user=1" },
    { privacy_url: "https://example.org/#sample" },
    { privacy_url: "https://example.org/?" },
    { privacy_url: "https://example.org/#" },
  ])("rejects the entire profile for %j", async (change) => {
    const parsed = await probe({ mobile_companion: { ...profile, ...change } });
    expect(parsed.mobile_companion).toBeUndefined();
  });
});

describe("resolveServerInfo release features", () => {
  // TRIUNE-FULL-AUDIT-0db8022b6f6665
  it.skip("keeps boolean feature values and drops malformed entries", async () => {
    const parsed = await probe({
      features: {
        usage_page: true,
        harness_install: false,
        automations_v2: true,
        malformed: "yes",
      },
    });
    expect(parsed.features).toEqual({
      usage_page: true,
      harness_install: false,
      automations_v2: true,
    });
    const { isFeatureEnabled } = await import("./capabilities");
    expect(isFeatureEnabled(parsed, "automations_v2")).toBe(true);
  });

  // TRIUNE-FULL-AUDIT-d0f6feb86a2454
  it.skip("defaults missing features off", async () => {
    const { isFeatureEnabled } = await import("./capabilities");
    const parsed = await probe({});
    expect(isFeatureEnabled(parsed, "usage_page")).toBe(false);
    expect(isFeatureEnabled(parsed, "harness_install")).toBe(false);
    expect(isFeatureEnabled(parsed, "canvas")).toBe(false);
  });

  // TRIUNE-FULL-AUDIT-93b315eccb101b
  it.skip("falls back to the legacy harness field from an older server", async () => {
    const { isFeatureEnabled } = await import("./capabilities");
    const parsed = await probe({ harness_install_enabled: true });
    expect(isFeatureEnabled(parsed, "harness_install")).toBe(true);
  });

  // TRIUNE-FULL-AUDIT-085c426429132e
  it.skip("fails all release features closed when the probe fails", async () => {
    fetchMock.mockRejectedValueOnce(new Error("offline"));
    const { isFeatureEnabled, resolveServerInfo } = await import("./capabilities");
    const parsed = await resolveServerInfo();
    expect(isFeatureEnabled(parsed, "usage_page")).toBe(false);
    expect(isFeatureEnabled(parsed, "harness_install")).toBe(false);
  });
});

describe("resolveServerInfo session_search_scope", () => {
  it("reads the advertised capability", async () => {
    expect((await probe({ session_search_scope: true })).session_search_scope).toBe(true);
  });

  it("is off for an older server that omits it", async () => {
    expect((await probe({})).session_search_scope).toBe(false);
  });
});

describe("resolveServerInfo archive_worktree_cleanup", () => {
  // TRIUNE-FULL-AUDIT-49a71d3b835993
  it.skip("reads the advertised capability", async () => {
    expect((await probe({ archive_worktree_cleanup: true })).archive_worktree_cleanup).toBe(true);
  });

  // TRIUNE-FULL-AUDIT-2277564472b35f
  it.skip("is off for an older server that omits it", async () => {
    expect((await probe({})).archive_worktree_cleanup).toBe(false);
  });
});

describe("resolveServerInfo request_managed_sandbox_host_id", () => {
  it.each([
    [true, true],
    [undefined, false],
    ["true", false],
  ])("parses %s strictly as %s", async (advertised, expected) => {
    const parsed = await probe({ request_managed_sandbox_host_id: advertised });
    expect(parsed.request_managed_sandbox_host_id).toBe(expected);
  });
});

describe("resolveServerInfo smart_routing_sources", () => {
  // TRIUNE-FULL-AUDIT-849ff0cfe2966a
  it.skip("reads an explicit field verbatim", async () => {
    const parsed = await probe({
      smart_routing_enabled: true,
      smart_routing_sources: { external: false, oss: true },
    });
    expect(parsed.smart_routing_sources).toEqual({ external: false, oss: true });
  });

  // TRIUNE-FULL-AUDIT-22e30aab4e0323
  it.skip("reads a partial field's missing key as false", async () => {
    const parsed = await probe({
      smart_routing_enabled: true,
      smart_routing_sources: { external: true },
    });
    expect(parsed.smart_routing_sources).toEqual({ external: true, oss: false });
  });

  // A server that predates the field says nothing about sources. It can route,
  // so it's assumed able to serve either one — degrading to neither would hide
  // Smart Routing on every deployment that can't yet answer.
  // TRIUNE-FULL-AUDIT-acc18d13473bf2
  it.skip.each([
    ["the field is absent", {}],
    ["the field is null", { smart_routing_sources: null }],
    ["the field isn't an object", { smart_routing_sources: "yes" }],
  ] as const)("degrades from smart_routing_enabled when %s", async (_case, extra) => {
    const on = await probe({ smart_routing_enabled: true, ...extra });
    expect(on.smart_routing_sources).toEqual({ external: true, oss: true });

    vi.resetModules();
    const off = await probe({ smart_routing_enabled: false, ...extra });
    expect(off.smart_routing_sources).toEqual({ external: false, oss: false });
  });

  // The failed-probe sentinel fails closed, matching `smart_routing_enabled`.
  // TRIUNE-FULL-AUDIT-7c15d9f17116ec
  it.skip("reports neither source on a failed probe", async () => {
    fetchMock.mockRejectedValueOnce(new Error("offline"));
    const { resolveServerInfo } = await import("./capabilities");
    const parsed = await resolveServerInfo();
    expect(parsed.smart_routing_enabled).toBe(false);
    expect(parsed.smart_routing_sources).toEqual({ external: false, oss: false });
  });
});

describe("resolveServerInfo branding", () => {
  // TRIUNE-FULL-AUDIT-b68baf39fc9865
  it.skip("preserves an explicit empty heading and disabled attribution", async () => {
    const brandingInfo = await probe({
      branding: {
        app_name: "Acme Agent",
        heading: "",
        logos: { main: "/logo/main", loading: "/logo/loading", favicon: "/logo/favicon" },
        powered_by: false,
      },
    });

    expect(brandingInfo.branding).toEqual({
      app_name: "Acme Agent",
      heading: "",
      logos: { main: "/logo/main", loading: "/logo/loading", favicon: "/logo/favicon" },
      powered_by: false,
    });
  });

  // TRIUNE-FULL-AUDIT-2dba5b2ba58969
  it.skip("normalizes an empty or malformed branding payload to null", async () => {
    const empty = await probe({ branding: { logos: { main: 123 }, powered_by: true } });
    expect(empty.branding).toBeNull();

    vi.resetModules();
    const malformed = await probe({ branding: "Acme" });
    expect(malformed.branding).toBeNull();
  });
});

describe("custom agents settings capability", () => {
  // TRIUNE-FULL-AUDIT-a86c1a62741292
  it.skip.each([undefined, false, "true", true])(
    "parses agent_config_edit strictly: %s",
    async (edit) => {
      expect((await probe({ agent_config_edit: edit })).agent_config_edit).toBe(edit === true);
    },
  );
  // TRIUNE-FULL-AUDIT-e678b329c8b56c
  it.skip.each([undefined, false, "true", true])(
    "parses agent_detail strictly: %s",
    async (detail) => {
      const parsed = await probe({ agent_detail: detail });
      expect(parsed.agent_detail).toBe(detail === true);
    },
  );

  // TRIUNE-FULL-AUDIT-743f3889ca1643
  it.skip.each([undefined, false, "true", true])(
    "requires a boolean install capability: %s",
    async (install) => {
      const parsed = await probe({
        features: { custom_agents_settings_ui: true },
        agent_install: install,
      });
      const { customAgentsSettingsEnabled } = await import("./capabilities");
      expect(customAgentsSettingsEnabled(parsed)).toBe(install === true);
    },
  );
});
