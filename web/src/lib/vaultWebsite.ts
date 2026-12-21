// Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
/** Keep the exact sign-in path on the standard HTTPS port. */
export function vaultWebsite(value: string): URL | null {
  if (
    !/^https:\/\/[^/]/i.test(value) ||
    /[\\?#\s\p{Cc}\p{Cf}]/u.test(value) ||
    /[@*%]/.test(value.split("/")[2]) ||
    /\/(?:\.|%2e){1,2}(?:\/|$)/i.test(value)
  )
    return null;
  try {
    const url = new URL(value);
    if (
      url.protocol !== "https:" ||
      url.port ||
      url.username ||
      url.password ||
      url.hostname.endsWith(".")
    )
      return null;
    const labels = url.hostname.split(".");
    const suffix = labels.at(-1) ?? "";
    if (
      url.href.length > 2048 ||
      labels.length < 2 ||
      ["localhost", "local", "internal"].includes(suffix) ||
      /^\d+$/.test(suffix)
    )
      return null;
    if (labels.some((label) => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))) return null;
    return url;
  } catch {
    return null;
  }
}
