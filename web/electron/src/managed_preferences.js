// Modified for Triune.
"use strict";

const { normalizeServerTarget } = require("./url");

/** Public macOS Managed Preferences key in the io.github.mrstrenggeheim.triune.desktop domain. */
const SERVER_URLS_KEY = "serverUrls";

/** Optional query parameter on a serverUrls entry naming that server. */
const SERVER_NAME_PARAM = "triuneServerName";

/** Keep organization-provided choices bounded on the connect screen. */
const MAX_SERVER_URLS = 10;

/**
 * Normalize one administrator-provided server URL while preserving its path,
 * splitting off its optional display name. Managed servers require TLS; a
 * schemeless host defaults to https://.
 *
 * @param {string} value
 * @returns {{ url: string, name: string | null }}
 */
function parseManagedServerEntry(value) {
  if (typeof value !== "string") throw new TypeError("server URL must be a string");
  const trimmed = value.trim();
  if (trimmed === "") throw new Error("server URL is empty");
  const withScheme = trimmed.includes("://") ? trimmed : `https://${trimmed}`;
  const [base, query, ...extra] = withScheme.split("?");
  const params = new URLSearchParams(query);
  if (
    withScheme.includes("#") ||
    extra.length ||
    (query !== undefined && (params.size !== 1 || !params.has(SERVER_NAME_PARAM)))
  ) {
    throw new Error("Unsupported managed server URL parameters");
  }
  const url = normalizeServerTarget(base);
  if (!url.startsWith("https://")) {
    throw new Error("managed server URLs must use https://");
  }
  return { url, name: params.get(SERVER_NAME_PARAM)?.trim() || null };
}

/**
 * Validate the serverUrls preference as one configuration. An invalid type,
 * entry, or oversized list rejects the whole value rather than applying a
 * surprising partial policy.
 *
 * @param {unknown} value
 * @returns {{ url: string, name: string | null }[]}
 */
function parseManagedServers(value) {
  if (value == null) return [];
  if (!Array.isArray(value) || value.length > MAX_SERVER_URLS) return [];

  const servers = [];
  const origins = new Set();
  try {
    for (const entry of value) {
      const server = parseManagedServerEntry(entry);
      const origin = new URL(server.url).origin;
      if (origins.has(origin)) continue;
      origins.add(origin);
      servers.push(server);
    }
  } catch {
    return [];
  }
  return servers;
}

/**
 * @param {unknown} value
 * @returns {string[]}
 */
function parseManagedServerUrls(value) {
  return parseManagedServers(value).map((server) => server.url);
}

/**
 * Read effective macOS preferences. MDM-forced values and ordinary defaults
 * share NSUserDefaults' effective-value API; callers treat the result as
 * read-only and never copy the configured list into settings.json.
 *
 * @param {{
 *   platform?: NodeJS.Platform,
 *   getUserDefault?: (key: string, type: string) => unknown,
 * }} [options]
 * @returns {{ url: string, name: string | null }[]}
 */
function readManagedServers({ platform = process.platform, getUserDefault } = {}) {
  if (platform !== "darwin" || typeof getUserDefault !== "function") return [];
  try {
    return parseManagedServers(getUserDefault(SERVER_URLS_KEY, "array"));
  } catch {
    return [];
  }
}

/**
 * @param {Parameters<typeof readManagedServers>[0]} [options]
 * @returns {string[]}
 */
function getManagedServerUrls(options) {
  return readManagedServers(options).map((server) => server.url);
}

/**
 * Display names for the managed servers, keyed by normalized server URL.
 *
 * @param {Parameters<typeof readManagedServers>[0]} [options]
 * @returns {Record<string, string>}
 */
function getManagedServerNames(options) {
  return Object.fromEntries(
    readManagedServers(options).flatMap(({ url, name }) => (name ? [[url, name]] : [])),
  );
}

/**
 * Remove duplicate choices while preserving other deployments on the same origin.
 *
 * @param {unknown} candidates
 * @param {string[]} managedServers
 * @returns {string[]}
 */
function excludingManagedServers(candidates, managedServers) {
  if (!Array.isArray(candidates)) return [];
  const managed = new Set(managedServers);
  return candidates.filter((candidate) => typeof candidate === "string" && !managed.has(candidate));
}

module.exports = {
  MAX_SERVER_URLS,
  SERVER_NAME_PARAM,
  SERVER_URLS_KEY,
  excludingManagedServers,
  getManagedServerNames,
  getManagedServerUrls,
  parseManagedServerUrls,
};
