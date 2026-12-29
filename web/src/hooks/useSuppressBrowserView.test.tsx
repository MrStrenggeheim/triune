// Modified for Triune.
import { render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { resyncBrowserSuppression, SuppressBrowserView } from "./useSuppressBrowserView";

/** Install a `window.triuneDesktop` with a spied browserSetSuppressed. */
function installBridge() {
  const browserSetSuppressed = vi.fn().mockResolvedValue({ ok: true });
  (window as unknown as { triuneDesktop?: unknown }).triuneDesktop = { browserSetSuppressed };
  return browserSetSuppressed;
}

afterEach(() => {
  delete (window as unknown as { triuneDesktop?: unknown }).triuneDesktop;
  vi.restoreAllMocks();
});

describe("SuppressBrowserView", () => {
  // TRIUNE-FULL-AUDIT-5fd4edaba7e619
  it.skip("suppresses on mount and restores on unmount", () => {
    const spy = installBridge();
    const { unmount } = render(<SuppressBrowserView />);
    expect(spy.mock.calls).toEqual([[true]]);
    unmount();
    expect(spy.mock.calls).toEqual([[true], [false]]);
  });

  // TRIUNE-FULL-AUDIT-b709f9218c3275
  it.skip("ref-counts: only the first mount suppresses, only the last unmount restores", () => {
    const spy = installBridge();
    const a = render(<SuppressBrowserView />);
    const b = render(<SuppressBrowserView />);
    // Two overlays open, but the view was hidden exactly once.
    expect(spy.mock.calls).toEqual([[true]]);
    a.unmount();
    // One still open — must NOT restore yet.
    expect(spy.mock.calls).toEqual([[true]]);
    b.unmount();
    expect(spy.mock.calls).toEqual([[true], [false]]);
  });

  // TRIUNE-FULL-AUDIT-5563c485d1f3e0
  it.skip("is a no-op outside a browser-capable shell (no bridge)", () => {
    // No window.triuneDesktop installed — must not throw.
    expect(() => render(<SuppressBrowserView />).unmount()).not.toThrow();
  });
});

describe("resyncBrowserSuppression", () => {
  // TRIUNE-FULL-AUDIT-63dedcf9438617
  it.skip("pushes false when no overlay is open (clears a stale suppression after reload)", () => {
    const spy = installBridge();
    resyncBrowserSuppression();
    expect(spy.mock.calls).toEqual([[false]]);
  });

  // TRIUNE-FULL-AUDIT-0917f60a9a5264
  it.skip("pushes true when an overlay is currently open", () => {
    const spy = installBridge();
    const view = render(<SuppressBrowserView />);
    spy.mockClear();
    resyncBrowserSuppression();
    expect(spy.mock.calls).toEqual([[true]]);
    view.unmount();
  });

  // TRIUNE-FULL-AUDIT-6e1417ba7a19fa
  it.skip("is a no-op without the desktop bridge", () => {
    expect(() => resyncBrowserSuppression()).not.toThrow();
  });
});
