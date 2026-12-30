// Modified for Triune.
import "../../../electron/src/url.js";

export const INVALID_SERVER_URL =
  "Enter a valid HTTP(S) server URL without credentials, chat links, queries or fragments.";

/** Validate a bridge address while keeping the exact listed value for IPC. */
export function isServerTarget(raw: string, managed = false): boolean {
  try {
    const target = new URL(raw);
    return (
      (!managed || target.protocol === "https:") &&
      globalThis.triuneUrl.normalizeServerTarget(raw) === target.href
    );
  } catch {
    return false;
  }
}

/** Only free text needs the shell to infer a scheme. */
export function normalizeServerUrl(raw: string): string | null {
  try {
    return globalThis.triuneUrl.normalizeUrl(raw);
  } catch {
    return null;
  }
}

/** Keep mounts and ports visible, including the last slash on a mounted address. */
export function serverAddress(url: string): string {
  const target = new URL(url);
  return target.pathname === "/" && target.protocol === "https:" ? target.host : url;
}
