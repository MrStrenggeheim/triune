// Modified for Triune.
export {};

declare global {
  var triuneUrl: {
    normalizeUrl: (raw: string) => string;
    normalizeServerTarget: (raw: string) => string;
    isPlainHttpRemote: (raw: string) => boolean;
  };
}
