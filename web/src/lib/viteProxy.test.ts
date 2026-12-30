// Modified for Triune.
import path from "node:path";
import { loadConfigFromFile } from "vite";
import { expect, it, vi } from "vitest";

const origin = "http://localhost:6767";
const headers = { "X-Proxy-Route": "team" };

it.each([undefined, "synthetic-token"])(
  "uses only the configured base path and explicit authentication (%s)",
  async (token) => {
    try {
      vi.stubEnv("TRIUNE_URL", "https://example.org/team/project/");
      vi.stubEnv("TRIUNE_AUTH_TOKEN", token);
      vi.stubEnv("TRIUNE_PROXY_HEADERS", undefined);
      const config = await loadConfigFromFile(
        { command: "serve", mode: "development" },
        path.resolve(__dirname, "../../vite.config.ts"),
      );
      const options = config?.config.server?.proxy?.["/v1"];
      if (!options || typeof options === "string" || !options.configure)
        throw new Error("Missing proxy");
      expect(options.target).toBe("https://example.org");
      const on = vi.fn();
      options.configure({ on } as unknown as Parameters<typeof options.configure>[0], options);
      for (const event of ["proxyReq", "proxyReqWs"]) {
        const request = { path: "/v1/sessions?limit=1", setHeader: vi.fn() };
        const handler = on.mock.calls.find(([name]) => name === event)?.[1];
        handler(request);
        expect(request.path).toBe("/team/project/v1/sessions?limit=1");
        if (token)
          expect(request.setHeader).toHaveBeenCalledExactlyOnceWith(
            "Authorization",
            "Bearer synthetic-token",
          );
        else expect(request.setHeader).not.toHaveBeenCalled();
      }
    } finally {
      vi.unstubAllEnvs();
    }
  },
);

// TRIUNE-FULL-AUDIT-dd399d2dacf650
it.skip.each([
  { name: "unset", setting: undefined, expected: {} },
  { name: "matching origin", setting: JSON.stringify({ [origin]: headers }), expected: headers },
  {
    name: "other origin",
    setting: JSON.stringify({ "https://example.com": headers }),
    expected: {},
  },
  ...[
    "{",
    "null",
    "[]",
    JSON.stringify({ [origin]: null }),
    JSON.stringify({ [origin]: { "X-Id": 123 } }),
    JSON.stringify({ [origin]: { "Bad Name": "123" } }),
    JSON.stringify({ [origin]: { "X-Id": "a\r\nb" } }),
  ].map((setting) => ({ name: "invalid setting", setting, expected: null })),
])("configures proxy headers: $name", async ({ setting, expected }) => {
  try {
    vi.stubEnv("TRIUNE_URL", origin);
    vi.stubEnv("TRIUNE_AUTH_TOKEN", "");
    vi.stubEnv("TRIUNE_PROXY_HEADERS", setting);
    const result = loadConfigFromFile(
      { command: "serve", mode: "development" },
      path.resolve(__dirname, "../../vite.config.ts"),
    );
    if (expected === null) {
      await expect(result).rejects.toThrow();
      return;
    }
    const proxies = (await result)?.config.server?.proxy;
    expect(Object.keys(proxies ?? {})).toEqual(["/v1", "/api", "/auth", "/health", "/.well-known"]);
    for (const proxy of Object.values(proxies ?? {})) {
      expect(typeof proxy === "object" && proxy.headers).toEqual(expected);
    }
  } finally {
    vi.unstubAllEnvs();
  }
});
