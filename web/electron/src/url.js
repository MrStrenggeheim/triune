// Modified for Triune.
// Shared URL-normalization helpers for the desktop shell.
//
// Loaded by both the Electron main process (`require("./url")` in
// `src/main.js`) and the bundled setup page (`<script src="../src/url.js">` in
// `setup/index.html`, where it publishes `window.triuneUrl`). One copy keeps
// the two from drifting — the setup page's plain-http warning and the main
// process's navigation must agree on what a bare URL means.
//
// Only web/Node globals (URL, fetch, AbortSignal) are used, so the same source
// runs unchanged under CommonJS (main) and in the renderer (setup page).
(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) {
    module.exports = api;
  }
  root.triuneUrl = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  /** Only loopback hosts default to plain HTTP. */
  const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);

  /**
   * Default to HTTPS for remote or invalid input.
   *
   * @param {string} trimmed A trimmed, scheme-less `host[:port][/path]`.
   * @returns {"http" | "https"}
   */
  function defaultSchemeFor(trimmed) {
    let host;
    try {
      host = new URL(`https://${trimmed}`).hostname;
    } catch {
      host = "";
    }
    return LOCAL_HOSTS.has(host) ? "http" : "https";
  }

  /** Supply a scheme only for explicit setup input. */
  function normalizeUrl(raw) {
    const trimmed = typeof raw === "string" ? raw.trim() : "";
    if (trimmed === "") throw new Error("server URL is empty");
    const withScheme = trimmed.includes("://")
      ? trimmed
      : `${defaultSchemeFor(trimmed)}://${trimmed}`;
    return normalizeServerTarget(withScheme);
  }

  /** Validate absolute targets before URL parsing can silently resolve a path. */
  function normalizeServerTarget(withScheme) {
    if (typeof withScheme !== "string" || !/^https?:\/\//i.test(withScheme)) {
      throw new Error("unsupported scheme (use http/https)");
    }
    const address = withScheme.slice(withScheme.indexOf("://") + 3);
    const authority = address.split("/", 1)[0];
    if (authority.includes("@")) throw new Error("Remove credentials from the server URL");
    if (
      !authority ||
      authority.endsWith(":") ||
      authority.includes("%") ||
      /[\s\\?#\p{Cc}\p{Cf}]/u.test(withScheme)
    ) {
      throw new Error("Enter a server URL without credentials, query or fragment.");
    }
    let url;
    let path;
    try {
      url = new URL(withScheme);
      path = decodeURIComponent(address.slice(authority.length));
    } catch {
      throw new Error("invalid URL");
    }
    // URL expands shorthand and octal IPv4 addresses, including loopback aliases.
    if (
      url.port === "0" ||
      (/^\d+\.\d+\.\d+\.\d+$/.test(url.hostname) && authority.split(":")[0] !== url.hostname) ||
      /%2f/i.test(address) ||
      /[\\%?#;\p{Cc}\p{Cf}]/u.test(path) ||
      /\/\/|\/\.{1,2}(?:\/|$)/.test(path)
    ) {
      throw new Error("Enter an unambiguous server address.");
    }
    // CLI login and host strip conversation routes. Reject UI links before any request.
    if (
      /\/(?:c|conversation|auth|oidc|\.auth|approve|extensions|settings)\//i.test(path) ||
      /\/(?:login(?:\.html)?|register|inbox|canvas|tasks|usage|members|policies|settings)\/?$/i.test(
        path,
      ) ||
      /\/w\/[^/]+\/f(?:\/|$)/i.test(path)
    ) {
      throw new Error("Enter the server address without a sign-in or application link.");
    }
    return url.href;
  }

  /**
   * Preserve persisted mounts for the setup-page picker and forget operations.
   *
   * @param {unknown} rawRecents
   * @returns {string[]}
   */
  function normalizeRecentServers(rawRecents) {
    if (!Array.isArray(rawRecents)) return [];
    const normalized = [];
    const seen = new Set();
    for (const candidate of rawRecents) {
      let url;
      try {
        url = normalizeServerTarget(candidate);
      } catch {
        continue;
      }
      if (seen.has(url)) continue;
      seen.add(url);
      normalized.push(url);
    }
    return normalized;
  }

  /**
   * Distinguish sibling mounts in the recent list.
   *
   * @param {string} rawUrl
   * @returns {string}
   */
  function serverDisplayLabel(rawUrl) {
    let url;
    try {
      url = new URL(normalizeServerTarget(rawUrl));
    } catch {
      return "Invalid server";
    }
    return url.host + (url.pathname === "/" ? "" : url.pathname);
  }

  /**
   * True when the entered URL is unencrypted http:// to a non-local host — the
   * setup page warns before connecting. Connect reports invalid URLs.
   *
   * @param {string} raw
   * @returns {boolean}
   */
  function isPlainHttpRemote(raw) {
    let url;
    try {
      url = new URL(normalizeUrl(raw));
    } catch {
      return false;
    }
    return url.protocol === "http:" && !LOCAL_HOSTS.has(url.hostname);
  }

  /**
   * Path of the version manifest relative to the selected server base. Served
   * unauthed so the shell can read it before the SPA loads / any login.
   */
  const WELL_KNOWN_MANIFEST_PATH = "/.well-known/triune.json";

  /**
   * The manifest a pre-manifest server implies: every server older than the
   * route, which 404s. NOT an error — the shell keeps its existing behavior.
   * `manifestVersion: 0` means "older than version 1", so the ordinary `>=`
   * gate excludes it without callers special-casing null.
   */
  const PRE_MANIFEST_BASELINE = Object.freeze({
    manifestVersion: 0,
    serverVersion: null,
    minDesktopVersion: null,
    ui: Object.freeze({}),
    auth: null,
    serverName: null,
  });

  /** Sign-in modes a server may name in its manifest's `auth.mode`. */
  const MANIFEST_AUTH_MODES = new Set(["oidc", "accounts", "header", "custom", "none"]);
  /** The only session cookies a Triune server sets. */
  const SESSION_COOKIE_NAMES = new Set(["__Host-ap_session", "ap_session"]);
  /** Longest server name the shell displays, in characters. */
  const MAX_SERVER_NAME_LENGTH = 64;

  /**
   * The manifest's `auth` block, or null when absent or untrustworthy. The
   * manifest is unauthenticated server input, so only known modes and the two
   * real cookie names pass, and a `__Host-` cookie only for an https server
   * (Chromium rejects it on http).
   *
   * @param {unknown} raw The manifest's `auth` value.
   * @param {string} serverUrl The URL the manifest was fetched for.
   * @returns {{ mode: string, sessionCookie: string | null } | null}
   */
  function parseManifestAuth(raw, serverUrl) {
    if (raw === null || typeof raw !== "object" || !MANIFEST_AUTH_MODES.has(raw.mode)) {
      return null;
    }
    let sessionCookie = null;
    if (typeof raw.session_cookie === "string" && SESSION_COOKIE_NAMES.has(raw.session_cookie)) {
      sessionCookie = raw.session_cookie;
    }
    let https = false;
    try {
      https = new URL(serverUrl).protocol === "https:";
    } catch {
      // Not a URL: treat as not https.
    }
    if (sessionCookie?.startsWith("__Host-") && !https) sessionCookie = null;
    return { mode: raw.mode, sessionCookie };
  }

  /**
   * A server-supplied display name made safe to show: control and invisible
   * format characters (bidi marks and overrides, zero-width characters)
   * removed, whitespace collapsed, at most {@link MAX_SERVER_NAME_LENGTH}
   * user-perceived characters. Null when nothing is left.
   *
   * @param {unknown} raw
   * @returns {string | null}
   */
  function sanitizeServerName(raw) {
    if (typeof raw !== "string") return null;
    const cleaned = raw
      .replace(/[\p{Cc}\p{Cf}]/gu, "")
      .replace(/\s+/g, " ")
      .trim();
    const graphemes =
      typeof Intl !== "undefined" && typeof Intl.Segmenter === "function"
        ? Array.from(
            new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(cleaned),
            (s) => s.segment,
          )
        : Array.from(cleaned);
    const name =
      graphemes.length > MAX_SERVER_NAME_LENGTH
        ? graphemes.slice(0, MAX_SERVER_NAME_LENGTH).join("").trimEnd()
        : cleaned;
    return name || null;
  }

  /** An unreachable manifest must not stall older servers. */
  const MANIFEST_FETCH_TIMEOUT_MS = 5000;

  /**
   * Read a server's version manifest, so the shell can adapt to the server it
   * actually reached instead of assuming its own release's behavior.
   *
   * Unless explicitly cancelled, this never throws or blocks a connection. Anything short of a
   * well-formed manifest — 404 (older server), unreachable host, HTML from an
   * SPA catch-all, malformed JSON, wrong types — yields
   * {@link PRE_MANIFEST_BASELINE}. "I could not learn anything" and "this
   * server predates the manifest" are deliberately the same answer: both mean
   * "use existing behavior", which is what keeps an older shell working
   * against a newer server and vice versa.
   *
   * Callers gate with `manifestVersion >= N`, never `=== N`, so a server that
   * bumps the envelope stays usable by a shell that predates the bump.
   *
   * @param {string} serverUrl A normalized absolute http(s) server URL.
   * @param {{ signal?: AbortSignal }} [options] Optional connection cancellation.
   * @returns {Promise<{manifestVersion: number, serverVersion: string | null,
   *   minDesktopVersion: string | null, ui: Record<string, unknown>,
   *   auth: { mode: string, sessionCookie: string | null } | null,
   *   serverName: string | null}>}
   */
  async function fetchServerManifest(serverUrl, { signal } = {}) {
    signal?.throwIfAborted();
    let base;
    try {
      base = normalizeServerTarget(serverUrl).replace(/\/$/, "");
    } catch {
      return PRE_MANIFEST_BASELINE;
    }
    let response;
    try {
      response = await fetch(`${base}${WELL_KNOWN_MANIFEST_PATH}`, {
        // A redirect to a login page is not a manifest; don't follow it.
        redirect: "manual",
        signal: signal
          ? AbortSignal.any([signal, AbortSignal.timeout(MANIFEST_FETCH_TIMEOUT_MS)])
          : AbortSignal.timeout(MANIFEST_FETCH_TIMEOUT_MS),
      });
    } catch {
      signal?.throwIfAborted();
      return PRE_MANIFEST_BASELINE;
    }
    if (!response.ok) return PRE_MANIFEST_BASELINE;
    // Guard the content type explicitly: a server whose SPA catch-all swallows
    // unknown paths answers 200 text/html, and parsing that as a manifest would
    // be worse than not having one. (Servers with the route also exclude
    // `.well-known` from the SPA fallback, so this is belt-and-braces for
    // proxies and older builds.)
    const contentType = (response.headers.get("content-type") ?? "").toLowerCase();
    if (!contentType.includes("json")) return PRE_MANIFEST_BASELINE;
    let body;
    try {
      body = await response.json();
    } catch {
      signal?.throwIfAborted();
      return PRE_MANIFEST_BASELINE;
    }
    if (body === null || typeof body !== "object") return PRE_MANIFEST_BASELINE;
    // An envelope whose version isn't a number tells us nothing we can gate
    // on, so treat it as absent rather than trusting the rest of the document.
    if (typeof body.manifest_version !== "number" || !Number.isFinite(body.manifest_version)) {
      return PRE_MANIFEST_BASELINE;
    }
    return {
      manifestVersion: body.manifest_version,
      serverVersion: typeof body.server_version === "string" ? body.server_version : null,
      minDesktopVersion:
        typeof body.min_desktop_version === "string" ? body.min_desktop_version : null,
      // Passed through as-is: unknown keys are the extension point, so the
      // shell must not filter to the ones this release happens to know.
      ui: body.ui !== null && typeof body.ui === "object" ? body.ui : {},
      auth: parseManifestAuth(body.auth, serverUrl),
      serverName: sanitizeServerName(body.server_name),
    };
  }

  return {
    LOCAL_HOSTS,
    defaultSchemeFor,
    normalizeUrl,
    normalizeServerTarget,
    normalizeRecentServers,
    serverDisplayLabel,
    isPlainHttpRemote,
    WELL_KNOWN_MANIFEST_PATH,
    MANIFEST_FETCH_TIMEOUT_MS,
    PRE_MANIFEST_BASELINE,
    MAX_SERVER_NAME_LENGTH,
    parseManifestAuth,
    sanitizeServerName,
    fetchServerManifest,
  };
});
