// Modified for Triune.
import { cleanup, fireEvent, render, renderHook, screen } from "@testing-library/react";
import { MemoryRouter, type To } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { basenamedRouting, Link as RoutingLink, reactRouterRouting } from "./routing";
import { setTriuneHostConfig } from "@/lib/host";

// `basenamedRouting` is the embed seam: it rebases web's absolute
// navigation targets under the host mount path so links land under
// `basename` instead of the host root. These tests render its `Link`
// inside a real `MemoryRouter` and read the resolved `href` — the value
// the browser would actually navigate to.
function renderRebasedLink(basename: string, to: To): string | null {
  const { Link } = basenamedRouting(basename);
  const { unmount } = render(
    <MemoryRouter initialEntries={[basename]}>
      <Link to={to}>go</Link>
    </MemoryRouter>,
  );
  const href = screen.getByRole("link", { name: "go" }).getAttribute("href");
  // Unmount so callers can render multiple links in one test without DOM collisions.
  unmount();
  return href;
}

describe("basenamedRouting Link rebasing", () => {
  // TRIUNE-FULL-AUDIT-d23bc85fe4850b
  it.skip("rebases a string absolute path under the basename", () => {
    // String form already worked; this is the baseline the object form must match.
    expect(renderRebasedLink("/mount", "/c/abc")).toBe("/mount/c/abc");
  });

  // TRIUNE-FULL-AUDIT-07299ced3b5d6f
  it.skip("rebases the pathname of an object `to` and preserves its search", () => {
    // Regression guard: object-form `to` (used by the subagents rail to carry
    // a preserved `?debug=1` search) previously bypassed rebasing entirely, so
    // the link landed at the host root `/c/abc` instead of `/mount/c/abc`.
    // Before the seam fix this returns "/c/abc?debug=1" and the assertion fails.
    expect(renderRebasedLink("/mount", { pathname: "/c/abc", search: "?debug=1" })).toBe(
      "/mount/c/abc?debug=1",
    );
  });

  // TRIUNE-FULL-AUDIT-3e9cf8ab4b8cb9
  it.skip("does not double-prefix a path already under the basename", () => {
    // String already under the mount must pass through untouched.
    expect(renderRebasedLink("/mount", "/mount/c/abc")).toBe("/mount/c/abc");
    // Same invariant for the object form's pathname.
    expect(renderRebasedLink("/mount", { pathname: "/mount/c/abc" })).toBe("/mount/c/abc");
  });

  // TRIUNE-FULL-AUDIT-7ebd2f4fddc23d
  it.skip("does not double-prefix the bare basename carrying a query", () => {
    // Regression guard: the settings Back link targets the
    // pre-settings location captured from `useLocation()`, which in the embed
    // already includes the basename. On the home page that's the bare basename
    // plus the host's `?view=<tab>` search (e.g. `/mount?view=123`). The old
    // guard only treated `=== basename` / `${basename}/` as "already under",
    // so the `?`-boundary form fell through and was prefixed again, landing at
    // `/mount/mount?view=123` — a 404 (the reported double-basename bug).
    expect(renderRebasedLink("/mount", "/mount?view=123")).toBe("/mount?view=123");
    expect(renderRebasedLink("/mount", { pathname: "/mount", search: "?view=123" })).toBe(
      "/mount?view=123",
    );
  });

  // TRIUNE-FULL-AUDIT-1ee99f9b0e95d2
  it.skip("still rebases a distinct sibling segment that only shares the basename prefix", () => {
    // The boundary check must not over-match: `/mounting` is NOT under `/mount`
    // (no `/`, `?`, or `#` at the boundary), so it gets rebased like any other
    // app-absolute path.
    expect(renderRebasedLink("/mount", "/mounting")).toBe("/mount/mounting");
  });
});

describe("basenamedRouting navigation", () => {
  // TRIUNE-FULL-AUDIT-bc5457bfa0326b
  it.skip("keeps the rebased navigate callback stable across renders", async () => {
    const baseNavigate = vi.fn();
    const base = {
      ...reactRouterRouting,
      useNavigate: () => baseNavigate,
    };
    const { result, rerender } = renderHook(
      ({ basename }) => basenamedRouting(basename, base).useNavigate(),
      { initialProps: { basename: "/mount" } },
    );
    const navigate = result.current;

    rerender({ basename: "/next" });

    expect(result.current).toBe(navigate);
    await result.current("/c/abc");
    expect(baseNavigate).toHaveBeenCalledWith("/next/c/abc", undefined);
  });
});

describe("rebasePath primitive", () => {
  // `rebasePath` is the seam used to build absolute URLs (e.g. the share link
  // in PermissionsModal) so they respect the host mount path in the embed.

  // TRIUNE-FULL-AUDIT-de2de661f675f0
  it.skip("is identity in standalone (no basename)", () => {
    // Standalone has no RoutingProvider, so consumers get reactRouterRouting.
    expect(reactRouterRouting.rebasePath("/c/abc")).toBe("/c/abc");
  });

  // TRIUNE-FULL-AUDIT-0e591fad69c158
  it.skip("prepends the basename in the embed", () => {
    expect(basenamedRouting("/mount").rebasePath("/c/abc")).toBe("/mount/c/abc");
  });

  // TRIUNE-FULL-AUDIT-506b9c0e02a34d
  it.skip("does not double-prefix a path already under the basename", () => {
    expect(basenamedRouting("/mount").rebasePath("/mount/c/abc")).toBe("/mount/c/abc");
    // The `?`/`#` boundary forms are equally "already under" the basename.
    expect(basenamedRouting("/mount").rebasePath("/mount?view=123")).toBe("/mount?view=123");
    expect(basenamedRouting("/mount").rebasePath("/mount#frag")).toBe("/mount#frag");
  });

  // TRIUNE-FULL-AUDIT-e3576158d4d4ec
  it.skip("rebases a distinct sibling segment that only shares the basename prefix", () => {
    // `/mounting` merely shares the `/mount` text prefix; it's a different path
    // and must be rebased under the mount, not treated as already-under.
    expect(basenamedRouting("/mount").rebasePath("/mounting")).toBe("/mount/mounting");
  });
});

describe("Link analytics (componentId)", () => {
  afterEach(() => {
    cleanup();
    setTriuneHostConfig({});
  });

  function renderLink(props: { componentId?: string; onClick?: () => void }) {
    return render(
      <MemoryRouter>
        <RoutingLink to="/tasks" {...props}>
          Tasks
        </RoutingLink>
      </MemoryRouter>,
    );
  }

  // TRIUNE-FULL-AUDIT-129f1ea6d4fa01
  it.skip("reports a click to the host sink and still calls the caller's onClick", () => {
    const analytics = vi.fn();
    setTriuneHostConfig({ analytics });
    const onClick = vi.fn();
    renderLink({ componentId: "sidebar.tasks", onClick });
    fireEvent.click(screen.getByRole("link", { name: "Tasks" }));
    expect(analytics).toHaveBeenCalledExactlyOnceWith({
      type: "click",
      componentId: "sidebar.tasks",
      componentKind: "link",
    });
    expect(onClick).toHaveBeenCalledOnce();
  });

  // TRIUNE-FULL-AUDIT-15dc4c7831c15a
  it.skip("does not leak componentId onto the rendered <a>", () => {
    setTriuneHostConfig({ analytics: vi.fn() });
    renderLink({ componentId: "sidebar.tasks" });
    // React would warn on an unknown DOM attribute; also assert it isn't present.
    expect(screen.getByRole("link", { name: "Tasks" })).not.toHaveAttribute("componentId");
  });

  // TRIUNE-FULL-AUDIT-c75cc8452f53a9
  it.skip("emits nothing when componentId is absent", () => {
    const analytics = vi.fn();
    setTriuneHostConfig({ analytics });
    renderLink({});
    fireEvent.click(screen.getByRole("link", { name: "Tasks" }));
    expect(analytics).not.toHaveBeenCalled();
  });
});
