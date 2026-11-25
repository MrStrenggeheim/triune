// Triune additions: PolyForm Noncommercial 1.0.0; see LICENSING.md.

/** In-document targets stay separate from filesystem paths and source lines. */
export type PdfDestination = { page: number } | { name: string };

export function parsePdfDestination(path: string, hash: string): PdfDestination | undefined {
  if (!/\.pdf$/i.test(path) || !hash.startsWith("#")) return undefined;
  const params = new URLSearchParams(hash.slice(1));
  const name = params.get("nameddest");
  if (
    name &&
    name.length <= 512 &&
    [...name].every((character) => character.charCodeAt(0) > 31 && character.charCodeAt(0) !== 127)
  )
    return { name };
  const rawPage = params.get("page");
  if (!rawPage || !/^\d+$/.test(rawPage)) return undefined;
  const page = Number(rawPage);
  return Number.isSafeInteger(page) && page > 0 ? { page } : undefined;
}

export function pdfDestinationHash(destination: PdfDestination): string {
  return "page" in destination
    ? `#page=${destination.page}`
    : `#${new URLSearchParams({ nameddest: destination.name })}`;
}
