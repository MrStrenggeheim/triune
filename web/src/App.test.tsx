// Modified for Triune.
import { cleanup, render, screen } from "@testing-library/react";
import { Outlet, MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FALLBACK_SERVER_INFO } from "@/lib/capabilities";
import { CapabilitiesProvider } from "@/lib/CapabilitiesContext";
import { useIsMobileViewport } from "@/hooks/useIsMobileViewport";

vi.mock("@/hooks/useIsMobileViewport", () => ({ useIsMobileViewport: vi.fn(() => false) }));

vi.mock("@/lib/analytics", () => ({
  useTriunePageView: vi.fn(),
  useTriuneAnalytics: () => ({ trackClick: vi.fn() }),
}));
vi.mock("@/shell/AppShell", () => ({
  AppShell: () => (
    <div>
      <span>app shell</span>
      <Outlet />
    </div>
  ),
}));
vi.mock("@/pages/ChatPage", () => ({ ChatPageRoute: () => <div>chat page</div> }));
vi.mock("@/shell/NewChatDialog", () => ({
  NewChatLandingScreen: () => <textarea aria-label="Start a new session" />,
}));
vi.mock("@/pages/NotFoundPage", () => ({ NotFoundPage: () => <div>not found</div> }));
vi.mock("@/pages/SettingsPage", async () => {
  const { useHref, useLocation, useNavigationType } = await import("react-router-dom");
  return {
    SettingsPage: () => {
      const location = useLocation();
      const href = useHref(location);
      return (
        <div data-testid="settings-location" data-navigation-type={useNavigationType()}>
          {href}
        </div>
      );
    },
  };
});
vi.mock("@/extensions/ExtensionPageHost", () => ({
  ExtensionPageHost: ({ resolved }: { resolved: { page: { title: string } } }) => (
    <h1>{resolved.page.title}</h1>
  ),
}));
vi.mock("@/extensions/ExtensionProvider", () => ({
  useExtensionsLoading: () => false,
  useExtensions: () => [
    {
      object: "extension",
      id: "acme.review",
      display_name: "Acme Review",
      distribution: "acme-review",
      version: "1.0.0",
      extension_api: 1,
      status: "enabled",
      permissions: [],
      pages: [
        {
          id: "acme.review.dashboard",
          title: "Review dashboard",
          route: "dashboard",
          view: "review-dashboard",
        },
      ],
      primary_navigation: [],
      browser: {
        declared: true,
        has_styles: false,
        digest: "digest",
        script_url: "/script",
        style_url: null,
      },
    },
  ],
}));

import App from "./App";

const chunkError = vi.hoisted(
  () => new TypeError("Failed to fetch dynamically imported module: /assets/old.js"),
);
vi.mock("@/pages/TasksPage", () => ({
  TasksPage: () => {
    throw chunkError;
  },
}));
vi.mock("@/pages/SetupPage", () => ({
  SetupPage: () => {
    throw chunkError;
  },
}));

// Assert the recovery boundary surrounds both the normal and first-run route trees.
describe("chunk load recovery", () => {
  const reload = vi.fn();
  function suppressExpectedError(event: ErrorEvent) {
    if (event.error === chunkError) event.preventDefault();
  }

  beforeEach(() => {
    sessionStorage.clear();
    reload.mockReset();
    vi.stubGlobal("location", { reload });
    vi.spyOn(navigator, "onLine", "get").mockReturnValue(true);
    vi.spyOn(console, "error").mockImplementation(() => {});
    window.addEventListener("error", suppressExpectedError);
  });

  afterEach(() => {
    cleanup();
    window.removeEventListener("error", suppressExpectedError);
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    sessionStorage.clear();
  });

  // TRIUNE-FULL-AUDIT-bb71b738a26a0d
  it.skip.each([
    { path: "/tasks", basename: undefined, needsSetup: false },
    { path: "/mount/tasks", basename: "/mount", needsSetup: false },
    { path: "/setup", basename: undefined, needsSetup: true },
  ])("recovers from a failed page at $path", async ({ path, basename, needsSetup }) => {
    render(
      <CapabilitiesProvider
        info={{ ...FALLBACK_SERVER_INFO, accounts_enabled: needsSetup, needs_setup: needsSetup }}
      >
        <MemoryRouter initialEntries={[path]}>
          <App basename={basename} />
        </MemoryRouter>
      </CapabilitiesProvider>,
    );
    expect(await screen.findByRole("alert")).toHaveTextContent("Unable to load this page");
    expect(reload).toHaveBeenCalledOnce();
  });
});

function renderRoute(
  path: string,
  features: Record<string, boolean> = {},
  info: typeof FALLBACK_SERVER_INFO | "loading" = { ...FALLBACK_SERVER_INFO, features },
) {
  return render(
    <CapabilitiesProvider info={info}>
      <MemoryRouter initialEntries={[path]}>
        <App />
      </MemoryRouter>
    </CapabilitiesProvider>,
  );
}

it.each(["/c/chat/a/file-id", "/c/chat/m/item-id", "/w/workspace/f/docs/My%20Notes.md"])(
  "routes %s to the workbench",
  (path) => {
    renderRoute(path);
    expect(screen.getByText("app shell")).toBeInTheDocument();
    expect(screen.queryByText("not found")).toBeNull();
  },
);

describe("Canvas route", () => {
  // TRIUNE-FULL-AUDIT-335d0a40bb9dad
  it.skip("shows page loading while server capabilities are still loading", () => {
    renderRoute("/canvas", {}, "loading");
    expect(screen.getByRole("status", { name: "Loading page…" })).toBeInTheDocument();
    expect(screen.queryByText("not found")).toBeNull();
  });

  // TRIUNE-FULL-AUDIT-88dce272d8778e
  it.skip("renders not found once server info says the canvas feature is off", async () => {
    renderRoute("/canvas");
    expect(await screen.findByText("not found")).toBeInTheDocument();
  });

  // TRIUNE-FULL-AUDIT-6b53317070b2d1
  it.skip("leaves the Canvas landing surface to the shell when the feature is on", () => {
    renderRoute("/canvas", { canvas: true });
    expect(screen.getByText("app shell")).toBeInTheDocument();
    expect(screen.queryByText("not found")).toBeNull();
  });

  // TRIUNE-FULL-AUDIT-1a55e4352bf000
  it.skip("leaves a Canvas conversation deep link to the workbench when enabled", () => {
    renderRoute("/canvas/c/session-one?canvas=project", { canvas: true });
    expect(screen.getByText("app shell")).toBeInTheDocument();
    expect(screen.queryByText("not found")).toBeNull();
  });

  // TRIUNE-FULL-AUDIT-c5ab719c553765
  it.skip("gates Canvas conversation deep links with the same feature flag", async () => {
    renderRoute("/canvas/c/session-one?canvas=project");
    expect(await screen.findByText("not found")).toBeInTheDocument();
    expect(screen.queryByText("chat page")).toBeNull();
  });
});

// TRIUNE-FULL-AUDIT-d65acb46109f7b
it.skip("routes a project New Session directly to the landing composer", () => {
  renderRoute("/?project=Alpha");
  expect(screen.getByRole("textbox", { name: "Start a new session" })).toBeInTheDocument();
  expect(screen.queryByText("chat page")).not.toBeInTheDocument();
});

describe("Extension page routes", () => {
  // TRIUNE-FULL-AUDIT-febd63a016e1e0
  it.skip("renders a catalog-owned namespaced page", async () => {
    render(
      <CapabilitiesProvider info={FALLBACK_SERVER_INFO}>
        <MemoryRouter initialEntries={["/extensions/acme.review/dashboard"]}>
          <App />
        </MemoryRouter>
      </CapabilitiesProvider>,
    );

    expect(await screen.findByRole("heading", { name: "Review dashboard" })).toBeInTheDocument();
  });

  // TRIUNE-FULL-AUDIT-7ec282ef40a408
  it.skip("matches extension pages under an embedded basename", async () => {
    render(
      <CapabilitiesProvider info={FALLBACK_SERVER_INFO}>
        <MemoryRouter initialEntries={["/mount/extensions/acme.review/dashboard"]}>
          <App basename="/mount" />
        </MemoryRouter>
      </CapabilitiesProvider>,
    );

    expect(await screen.findByRole("heading", { name: "Review dashboard" })).toBeInTheDocument();
  });

  // TRIUNE-FULL-AUDIT-33a09d590522bd
  it.skip("rejects unknown extension pages", async () => {
    render(
      <CapabilitiesProvider info={FALLBACK_SERVER_INFO}>
        <MemoryRouter initialEntries={["/extensions/acme.review/missing"]}>
          <App />
        </MemoryRouter>
      </CapabilitiesProvider>,
    );

    expect(await screen.findByText("not found")).toBeInTheDocument();
  });
});

describe("Settings routes", () => {
  it.each([
    { prefix: "", enabled: false },
    { prefix: "/embed", enabled: true, appBasename: "/embed" },
    { prefix: "/proxy", enabled: true, routerBasename: "/proxy" },
  ])("replaces a legacy Usage bookmark at $prefix with Settings", async (params) => {
    const { prefix, enabled, appBasename, routerBasename } = params;
    const suffix = "?range=30d&agent=codex#sessions";
    render(
      <CapabilitiesProvider info={{ ...FALLBACK_SERVER_INFO, features: { usage_page: enabled } }}>
        <MemoryRouter basename={routerBasename} initialEntries={[`${prefix}/usage${suffix}`]}>
          <App basename={appBasename} />
        </MemoryRouter>
      </CapabilitiesProvider>,
    );
    const location = await screen.findByTestId("settings-location");
    expect(location).toHaveTextContent(`${prefix}/settings/usage${suffix}`);
    expect(location).toHaveAttribute("data-navigation-type", "REPLACE");
  });

  it("keeps the mobile directory URL intact", async () => {
    vi.mocked(useIsMobileViewport).mockReturnValue(true);
    try {
      renderRoute("/settings?host=one#list");
      expect((await screen.findByTestId("settings-location")).textContent).toBe(
        "/settings?host=one#list",
      );
    } finally {
      vi.mocked(useIsMobileViewport).mockReturnValue(false);
    }
  });

  it("redirects bare desktop settings to the canonical General section", async () => {
    renderRoute("/settings");

    expect(await screen.findByTestId("settings-location")).toHaveTextContent("/settings/general");
  });

  it("preserves an explicit settings section", async () => {
    renderRoute("/settings/appearance");

    expect(await screen.findByTestId("settings-location")).toHaveTextContent(
      "/settings/appearance",
    );
  });
});
