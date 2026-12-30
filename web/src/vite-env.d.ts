// Modified for Triune.
/// <reference types="vite/client" />

interface ImportMetaEnv {
  /** Mine/Shared session refresh intervals in milliseconds; positive integers. */
  readonly VITE_MINE_REFRESH_MS?: string;
  readonly VITE_SHARED_REFRESH_MS?: string;
  /**
   * Base URL of an OTLP/HTTP collector for browser tracing, e.g.
   * `http://localhost:4318`. When unset, browser tracing is disabled.
   */
  readonly VITE_OTEL_EXPORTER_OTLP_ENDPOINT?: string;
  /** Service name reported for browser spans. Defaults to `triune-web`. */
  readonly VITE_OTEL_SERVICE_NAME?: string;
  readonly TRIUNE_HOST_SLICE_KEY_ENABLED?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
