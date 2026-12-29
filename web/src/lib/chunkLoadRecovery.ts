// Modified for Triune.
import { landingDraftCheckpoint } from "@/shell/landingDrafts";
import { sessionDraftCheckpoint } from "./sessionDrafts";

const RELOAD_KEY = "triune:chunk-reload-at";
const RELOAD_COOLDOWN_MS = 60_000;

/** Browser/Vite and webpack/rspack errors for missing lazy JS or CSS chunks. */
export function isChunkLoadError(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  if ("name" in error && error.name === "ChunkLoadError") return true;
  if ("code" in error && error.code === "CSS_CHUNK_LOAD_FAILED") return true;
  if (!("message" in error) || typeof error.message !== "string") return false;
  return /Failed to fetch dynamically imported module|Importing a module script failed|error loading dynamically imported module|Unable to preload CSS for/i.test(
    error.message,
  );
}

function canReload(): boolean {
  if (!navigator.onLine) return false;
  const lastReload = Number(sessionStorage.getItem(RELOAD_KEY));
  return !lastReload || Date.now() - lastReload >= RELOAD_COOLDOWN_MS;
}

/** Leave manual refresh available if a draft cannot be confirmed durable. */
export async function reloadAfterChunkError(): Promise<boolean> {
  try {
    if (!canReload()) return false;
    const landing = landingDraftCheckpoint();
    const session = sessionDraftCheckpoint();
    await Promise.all([landing.saved, session.saved]);
    if (!landing.confirmed() || !session.confirmed() || !canReload()) return false;
    sessionStorage.setItem(RELOAD_KEY, String(Date.now()));
  } catch {
    // Storage errors must not discard a draft or spend the automatic retry.
    return false;
  }
  location.reload();
  return true;
}
