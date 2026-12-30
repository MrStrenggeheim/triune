// Modified for Triune.
import { readFileSync } from "node:fs";
import { type ClientRequest, validateHeaderName, validateHeaderValue } from "node:http";
import path from "node:path";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import type { Plugin, ProxyOptions } from "vite";
import { defineConfig } from "vitest/config";
import { hostRoutingDefine } from "./vite.hostRouting";
import { shikiManualChunk } from "./vite.shiki";
import { streamdownManualChunk } from "./vite.streamdown";

function configureProxy(target: URL): NonNullable<ProxyOptions["configure"]> {
  const basePath = target.pathname.replace(/\/+$/, "");
  const token = process.env.TRIUNE_AUTH_TOKEN;

  return (proxy) => {
    function prepareRequest(request: ClientRequest) {
      if (basePath) request.path = `${basePath}${request.path}`;
      if (token) request.setHeader("Authorization", `Bearer ${token}`);
    }

    proxy.on("proxyReq", prepareRequest);
    proxy.on("proxyReqWs", prepareRequest);

    proxy.on("proxyRes", (proxyRes, _req, res) => {
      const contentType = proxyRes.headers["content-type"] ?? "";
      if (typeof contentType === "string" && contentType.includes("text/event-stream")) {
        // http-proxy applies upstream headers after its own proxyRes listener
        // runs. Defer flushing until after those headers have been copied.
        setImmediate(() => res.flushHeaders());
      }
    });
  };
}

function createProxyConfig(): Record<string, ProxyOptions> {
  const target = new URL(process.env.TRIUNE_URL ?? "http://localhost:6767");
  if (
    !["http:", "https:"].includes(target.protocol) ||
    target.username ||
    target.password ||
    target.search ||
    target.hash
  ) {
    throw new Error("TRIUNE_URL must be an HTTP(S) server URL with an optional base path");
  }
  const { origin } = target;
  const configure = configureProxy(target);
  const byOrigin = JSON.parse(process.env.TRIUNE_PROXY_HEADERS || "{}");
  if (!byOrigin || typeof byOrigin !== "object" || Array.isArray(byOrigin)) {
    throw new Error("TRIUNE_PROXY_HEADERS must be a JSON object keyed by server origin");
  }
  const headers = byOrigin[origin] === undefined ? {} : byOrigin[origin];
  if (!headers || typeof headers !== "object" || Array.isArray(headers)) {
    throw new Error("TRIUNE_PROXY_HEADERS entries must be header objects");
  }
  for (const [name, value] of Object.entries(headers)) {
    validateHeaderName(name);
    if (typeof value !== "string") {
      throw new Error("TRIUNE_PROXY_HEADERS header values must be strings");
    }
    validateHeaderValue(name, value);
  }

  return {
    "/v1": {
      target: origin,
      headers,
      changeOrigin: true,
      ws: true,
      configure,
    },
    "/api": {
      target: origin,
      headers,
      changeOrigin: true,
      configure,
    },
    "/auth": {
      target: origin,
      headers,
      changeOrigin: true,
      configure,
    },
    "/health": {
      target: origin,
      headers,
      changeOrigin: true,
      configure,
    },
    // The server's version manifest (/.well-known/triune.json), which the
    // desktop shell reads to learn what it's talking to. Without this the dev
    // server answers with the SPA's index.html, and the shell — which rightly
    // refuses to parse HTML as a manifest — sees every dev server as
    // "pre-manifest", making the capability invisible in local development.
    "/.well-known": {
      target: origin,
      headers,
      changeOrigin: true,
      configure,
    },
  };
}

// Safari < 16.4 cannot parse regex lookbehind; these dependency regexes would
// otherwise throw there, at module scope during boot or on the first rendered
// markdown message (#1978):
// - marked probes lookbehind support with `new RegExp("(?<=1)(?<!1)")` inside
//   try/catch, but rolldown constant-folds the probe to `true`; route the
//   constructor through `globalThis` so it stays a runtime check.
// - remend builds its single-tilde repair regex at module scope with no
//   guard; fall back to a never-matching regex so the repair no-ops.
// - mdast-util-gfm-autolink-literal's email regex is constructed when a GFM
//   message renders; fall back to a never-matching regex (plain-text emails
//   just don't autolink).
const LOOKBEHIND_REWRITES: [string, string][] = [
  ['new RegExp("(?<=1)(?<!1)")', 'new globalThis.RegExp("(?<=1)(?<!1)")'],
  [
    'new RegExp("(?<=[\\\\p{L}\\\\p{N}_])~(?!~)(?=[\\\\p{L}\\\\p{N}_])","gu")',
    '(() => { try { return new globalThis.RegExp("(?<=[\\\\p{L}\\\\p{N}_])~(?!~)(?=[\\\\p{L}\\\\p{N}_])", "gu"); } catch { return /(?!)/gu; } })()',
  ],
  [
    "/(?<=^|\\s|\\p{P}|\\p{S})([-.\\w+]+)@([-\\w]+(?:\\.[-\\w]+)+)/gu",
    '(() => { try { return new globalThis.RegExp("(?<=^|\\\\s|\\\\p{P}|\\\\p{S})([-.\\\\w+]+)@([-\\\\w]+(?:\\\\.[-\\\\w]+)+)", "gu"); } catch { return /(?!)/gu; } })()',
  ],
];
const LOOKBEHIND_REWRITE_MODULES = [
  "/node_modules/marked/",
  "/node_modules/remend/",
  "/node_modules/mdast-util-gfm-autolink-literal/",
];

function isLookbehindRewriteModule(id: string): boolean {
  const normalizedId = id.replaceAll("\\", "/");
  return LOOKBEHIND_REWRITE_MODULES.some((modulePath) => normalizedId.includes(modulePath));
}

function safariLookbehindWorkarounds(): Plugin {
  return {
    name: "safari-lookbehind-workarounds",
    transform(code, id) {
      if (!isLookbehindRewriteModule(id)) return;

      let out = code;
      for (const [from, to] of LOOKBEHIND_REWRITES) {
        out = out.replaceAll(from, to);
      }
      if (out === code) return;
      return { code: out, map: null };
    },
  };
}

export default defineConfig(({ command }) => ({
  // Relative asset base for production builds so the SPA can be served under
  // any path prefix (e.g. code-server's `/proxy/6767/`), decided purely at
  // server runtime via TRIUNE_WEB_BASE_PATH — no separate build needed per
  // deployment. Dynamic code-split chunks and the Monaco worker then resolve
  // relative to `import.meta.url` instead of a hardcoded `/assets/...`. The
  // server rewrites the entry/asset refs in `index.html` to absolute
  // `{base}/assets/...` at serve time (see `_rewrite_web_ui_index` in
  // triune/server/app.py). Dev (`vite serve`) stays at root.
  base: command === "build" ? "./" : "/",
  define: hostRoutingDefine,
  plugins: [
    safariLookbehindWorkarounds(),
    react(),
    tailwindcss(),
    {
      name: "triune-distribution-notices",
      apply: "build",
      generateBundle() {
        for (const file of [
          "LICENSE",
          "NOTICE",
          "LICENSING.md",
          "MODIFICATIONS.md",
          "LICENSES/Apache-2.0.txt",
          "LICENSES/PolyForm-Noncommercial-1.0.0.txt",
          "LICENSES/Bundled-notices.txt",
          "LICENSES/Triune-changes.txt",
        ]) {
          this.emitFile({
            type: "asset",
            fileName: `legal/${file}`,
            source: readFileSync(path.resolve(__dirname, "..", file)),
          });
        }
      },
    },
  ],
  resolve: {
    alias: {
      "@": path.resolve(__dirname, "./src"),
    },
  },
  test: {
    globals: true,
    environment: "jsdom",
    setupFiles: ["./src/test-setup.ts"],
    // Scope discovery to src/ — the web suite lives there. Without this,
    // vitest's default glob descends into the nested electron package and
    // tries to run its node:test files (which aren't vitest suites).
    include: ["src/**/*.{test,spec}.?(c|m)[jt]s?(x)"],
    coverage: {
      provider: "v8",
      // With `include` set, vitest counts every matching source file (untested
      // ones as 0%), so the total reflects the whole frontend — parity with the
      // backend's --cov=triune, not just files a test happened to import.
      include: ["src/**/*.{ts,tsx}"],
      exclude: [
        "src/**/*.test.{ts,tsx}",
        "src/**/*.d.ts",
        "src/test-setup.ts",
        // Storybook-only modules are covered by the pinned visual snapshot suite.
        "src/**/*.stories.{ts,tsx}",
        "src/storybook/**",
        "src/**/*storyFixtures.{ts,tsx}",
        "src/**/*StoryFixtures.{ts,tsx}",
        // Vendored UI kit, not product code (see tests/e2e_ui/COVERAGE_GAPS.md).
        "src/components/ai-elements/**",
        // Onboarding wizard pieces with no jsdom-testable logic: the WebGL2
        // shader + its canvas wrapper (no GL context in jsdom) and the Electron
        // entry (createRoot against the preload bridge). The flow's real logic
        // (steps, URL normalization) stays counted and is unit-tested.
        "src/components/onboarding/PixelBlast.tsx",
        "src/components/onboarding/AnimatedTriunePanel.tsx",
        "src/server-selector-v2.tsx",
      ],
      reportsDirectory: "./coverage",
      // text-summary: human-readable console line; json-summary: machine-
      // readable coverage/coverage-summary.json that CI distills to total.txt.
      reporter: ["text-summary", "json-summary"],
    },
  },
  server: {
    proxy: createProxyConfig(),
  },
  build: {
    license: { fileName: "legal/Web-dependencies.md" },
    // default baseline is Safari 16.4+; iPadOS 15 can't parse dep regex lookbehinds (#1978)
    target: ["chrome111", "edge111", "firefox114", "safari15", "ios15"],
    outDir: path.resolve(__dirname, "../triune/server/static/web-ui"),
    emptyOutDir: true,
    rollupOptions: {
      output: {
        manualChunks: (id: string) => streamdownManualChunk(id) ?? shikiManualChunk(id),
      },
    },
  },
}));
