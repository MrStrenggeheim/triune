import { QueryClient, QueryClientProvider, onlineManager } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ServerUpdatesProvider, ServerUpdateSettings } from "./ServerUpdates";
import { fetchServerUpdate, type ServerUpdate } from "@/lib/serverUpdateApi";
import type * as Identity from "@/lib/identity";

const mocks = vi.hoisted(() => ({
  admin: true,
  viewer: "admin" as string | null,
  local: false,
  signed: true,
  notices: false,
  capability: true,
  fetch: vi.fn<typeof fetch>(),
}));
vi.mock("@/lib/identity", async (original) => ({
  ...(await original<typeof Identity>()),
  authenticatedFetch: mocks.fetch,
}));
vi.mock("@/hooks/useIsAdmin", () => ({ useIsAdmin: () => mocks.admin }));
vi.mock("@/hooks/useViewerId", () => ({
  useViewerId: () => mocks.viewer,
  useIdentityReady: () => true,
}));
vi.mock("@/lib/CapabilitiesContext", () => ({
  useServerInfo: () => ({
    single_user: mocks.local,
    login_url: mocks.signed ? "/login" : null,
    capabilities: { server_update: mocks.capability, release_notice: mocks.notices },
  }),
}));
const available: ServerUpdate = {
  status: "available",
  mode: "manual",
  release: "v2",
  current_release: "v1",
  release_notes: "Bug fixes",
  can_install: true,
  detail: "",
  automatic_idle_supported: true,
};
let client: QueryClient;
function mount() {
  render(
    <QueryClientProvider client={client}>
      <ServerUpdatesProvider>
        <input aria-label="Session draft" defaultValue="Keep this draft" />
        <ServerUpdateSettings />
      </ServerUpdatesProvider>
    </QueryClientProvider>,
  );
}
beforeEach(() => {
  mocks.viewer = "admin";
  mocks.local = false;
  mocks.signed = true;
  mocks.notices = false;
  mocks.admin = true;
  mocks.capability = true;
  mocks.fetch.mockReset().mockImplementation(async () => Response.json(available));
  client = new QueryClient();
});
afterEach(() => {
  cleanup();
  client.clear();
  vi.useRealTimers();
  localStorage.clear();
  delete window.__OMNIGENT_BASE_PATH__;
  onlineManager.setOnline(true);
});

const notice = {
  status: "available",
  current_version: "1.2.3",
  version: "1.2.4",
  notes: "Improved search.",
};

it.each([
  { local: true, viewer: null, admin: false, signed: false },
  { local: false, viewer: null, admin: false, signed: false },
  { local: false, viewer: "member", admin: false, signed: true },
  { local: false, viewer: "proxy-admin", admin: true, signed: false },
])("offers read-only releases to $viewer without managed calls", async (identity) => {
  Object.assign(mocks, identity, { notices: true });
  mocks.fetch.mockImplementation(async () => Response.json(notice));
  mount();
  expect(await screen.findByRole("link", { name: "View release" })).toHaveAttribute(
    "href",
    "https://github.com/MrStrenggeheim/triune/releases/tag/triune-v1.2.4",
  );
  expect(screen.getByRole("dialog")).toHaveTextContent(/manually/);
  expect(screen.queryByRole("button", { name: "Update & restart" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Later" }));
  cleanup();
  client.clear();
  mount();
  fireEvent.click(await screen.findByRole("button", { name: "Review update" }));
  expect(screen.getByRole("dialog")).toHaveTextContent(notice.notes);
  expect(mocks.fetch).toHaveBeenCalledTimes(2);
  for (const [path, init] of mocks.fetch.mock.calls) {
    expect(path).toBe("/api/release-notice");
    expect(init?.method).toBe("GET");
  }
});

it("scopes Later to the viewer, server and version and refreshes after six hours", async () => {
  vi.useFakeTimers();
  mocks.admin = false;
  mocks.notices = true;
  mocks.fetch.mockImplementation(async () => Response.json(notice));
  async function visit(viewer: string, path: string, prompt: boolean) {
    cleanup();
    client.clear();
    mocks.viewer = viewer;
    window.__OMNIGENT_BASE_PATH__ = path;
    mount();
    await act(() => vi.advanceTimersByTimeAsync(10));
    expect(Boolean(screen.queryByRole("dialog"))).toBe(prompt);
    if (prompt) fireEvent.click(screen.getByRole("button", { name: "Later" }));
  }
  await visit("one", "", true);
  await visit("one", "", false);
  await visit("two", "", true);
  await visit("two", "/other", true);
  mocks.fetch.mockResolvedValueOnce(Response.json({ ...notice, version: "1.2.5" }));
  await act(() => vi.advanceTimersByTimeAsync(6 * 60 * 60 * 1000));
  expect(screen.getByRole("dialog")).toHaveTextContent("1.2.5");
  expect(mocks.fetch).toHaveBeenCalledTimes(5);
  expect(mocks.fetch.mock.calls.at(-1)?.[0]).toBe("/api/release-notice");
});

it("recovers from invalid release data with a manual read-only refresh", async () => {
  mocks.admin = false;
  mocks.notices = true;
  mocks.fetch
    .mockResolvedValueOnce(Response.json({ ...notice, version: "1.2.4/other" }))
    .mockResolvedValueOnce(Response.json({ ...notice, status: "up_to_date", version: null }))
    .mockResolvedValueOnce(Response.json(notice));
  mount();
  await screen.findByText(/Could not reach/);
  fireEvent.click(screen.getByRole("button", { name: "Check for updates" }));
  await screen.findByText(/server is up to date/);
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(mocks.fetch).toHaveBeenLastCalledWith(
    "/api/release-notice?refresh=true",
    expect.objectContaining({ method: "GET" }),
  );
  await act(() => client.invalidateQueries({ queryKey: ["release-notice"] }));
  await screen.findByRole("dialog");
  expect(mocks.fetch.mock.calls.map(([url]) => url)).toEqual([
    "/api/release-notice",
    "/api/release-notice?refresh=true",
    "/api/release-notice",
  ]);
});

it("keeps a busy server's notice dismissed when its verified build becomes installable", async () => {
  mocks.notices = true;
  const build = {
    ...available,
    release: "1.2.4-123456abcdef",
    current_release: "1.2.3-123456abcdef",
  };
  mocks.fetch.mockImplementation(async (path) =>
    Response.json(path === "/api/release-notice" ? notice : { ...build, can_install: false }),
  );
  mount();
  fireEvent.click(await screen.findByRole("button", { name: "Later" }));
  mocks.fetch.mockImplementation(async (path) =>
    Response.json(path === "/api/release-notice?refresh=true" ? notice : build),
  );
  fireEvent.click(screen.getByRole("button", { name: "Check for updates" }));
  await screen.findByText("Available: " + build.release);
  expect(screen.queryByRole("dialog")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Review update" }));
  expect(screen.getAllByRole("dialog")).toHaveLength(1);
  expect(screen.getByRole("button", { name: "Update & restart" })).toBeEnabled();
});

it("offers the newer notice when the last managed check is stale", async () => {
  mocks.notices = true;
  mocks.fetch.mockImplementation(async (path) =>
    Response.json(
      path === "/api/release-notice"
        ? { ...notice, version: "1.2.10" }
        : { ...available, release: "1.2.9-123456abcdef" },
    ),
  );
  mount();
  await screen.findByRole("link", { name: "View release" });
  expect(screen.getAllByRole("dialog")).toHaveLength(1);
  expect(screen.getByRole("dialog")).toHaveTextContent("1.2.10");
  expect(screen.queryByRole("button", { name: "Update & restart" })).toBeNull();
});

it("preserves same-version managed builds even when the public version is current", async () => {
  mocks.notices = true;
  const build = {
    ...available,
    release: "1.2.3-abcdefabcdef",
    current_release: "1.2.3-123456abcdef",
  };
  mocks.fetch.mockImplementation(async (path) =>
    Response.json(
      path === "/api/release-notice" ? { ...notice, status: "up_to_date", version: null } : build,
    ),
  );
  mount();
  expect(await screen.findByRole("dialog")).toHaveTextContent(build.release);
  expect(screen.getByRole("button", { name: "Update & restart" })).toBeEnabled();
  expect(mocks.fetch).toHaveBeenCalledTimes(2);
});

// TRIUNE-FULL-AUDIT-3a02cd6dfa7962
it.skip.each([
  [false, true],
  [true, false],
])("avoids update requests for admin=%s and capability=%s", (admin, capability) => {
  mocks.admin = admin;
  mocks.capability = capability;
  mount();
  expect(screen.queryByText("Server updates")).toBeNull();
  expect(mocks.fetch).not.toHaveBeenCalled();
});

it("starts asynchronously, defers locally, and sends only the explicitly reviewed release", async () => {
  let complete!: (r: Response) => void;
  mocks.fetch.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        complete = resolve;
      }),
  );
  mount();
  const draft = screen.getByRole("textbox");
  expect(draft).toHaveValue("Keep this draft");
  await act(async () => complete(Response.json(available)));
  fireEvent.click(await screen.findByRole("button", { name: "Later" }));
  expect(mocks.fetch).toHaveBeenCalledTimes(1);
  expect(screen.queryByRole("dialog")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Review update" }));
  mocks.fetch.mockResolvedValueOnce(
    Response.json({ ...available, status: "installing", can_install: false }),
  );
  fireEvent.click(screen.getByRole("button", { name: "Update & restart" }));
  await screen.findByText(/Waiting for the server to reconnect/);
  expect(mocks.fetch).toHaveBeenLastCalledWith(
    "/api/server-update/install",
    expect.objectContaining({ method: "POST", body: JSON.stringify({ release: "v2" }) }),
  );
  expect(screen.getByRole("textbox")).toBe(draft);
});

// TRIUNE-FULL-AUDIT-682422f160c08c
it.skip.each(["unsupported", "unknown", "offline", "up_to_date", "failed"] as const)(
  "handles %s without an install prompt",
  async (status) => {
    mocks.fetch.mockResolvedValueOnce(
      Response.json({
        ...available,
        status,
        detail: "Status from server",
        automatic_idle_supported: false,
      }),
    );
    mount();
    await waitFor(() => expect(client.isFetching()).toBe(0));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.queryByRole("switch")).toBeNull();
    if (status === "unsupported") expect(screen.queryByText("Server updates")).toBeNull();
    else expect(await screen.findByText("Status from server")).toBeVisible();
  },
);

it("reviews a failed eligible release and resubmits its exact ID only after confirmation", async () => {
  mocks.fetch.mockResolvedValueOnce(
    Response.json({ ...available, status: "failed", detail: "Health check failed." }),
  );
  mount();
  const retry = await screen.findByRole("button", { name: "Review and retry" });
  expect(screen.queryByRole("dialog")).toBeNull();
  fireEvent.click(retry);
  expect(screen.getByRole("dialog")).toHaveTextContent("Health check failed.");
  expect(mocks.fetch).toHaveBeenCalledTimes(1);
  mocks.fetch.mockResolvedValueOnce(
    Response.json({ ...available, status: "installing", can_install: false }),
  );
  fireEvent.click(screen.getByRole("button", { name: "Update & restart" }));
  await screen.findByText(/Waiting for the server to reconnect/);
  expect(mocks.fetch).toHaveBeenLastCalledWith(
    "/api/server-update/install",
    expect.objectContaining({
      method: "POST",
      body: JSON.stringify({ release: available.release }),
    }),
  );
});

// TRIUNE-FULL-AUDIT-6c73da429c035c
it.skip("requires explicit opt-in for automatic install and disables changes while disconnected", async () => {
  mocks.fetch.mockResolvedValueOnce(Response.json({ ...available, status: "up_to_date" }));
  mount();
  const toggle = await screen.findByRole("switch");
  expect(toggle).not.toBeChecked();
  mocks.fetch.mockResolvedValueOnce(
    Response.json({ ...available, status: "up_to_date", mode: "automatic_idle" }),
  );
  fireEvent.click(toggle);
  await waitFor(() => expect(toggle).toBeChecked());
  expect(mocks.fetch).toHaveBeenLastCalledWith(
    "/api/server-update/mode",
    expect.objectContaining({ method: "PUT", body: JSON.stringify({ mode: "automatic_idle" }) }),
  );
  act(() => onlineManager.setOnline(false));
  expect(toggle).toBeDisabled();
  expect(screen.getByText("Disconnected from the server.")).toBeVisible();
});

// TRIUNE-FULL-AUDIT-93d0b03bca55d7
it.skip("rejects invalid status and submits a bodyless explicit check", async () => {
  mocks.fetch.mockResolvedValueOnce(Response.json({ status: "available" }));
  await expect(fetchServerUpdate({ action: "check" })).rejects.toThrow();
  expect(mocks.fetch).toHaveBeenCalledWith(
    "/api/server-update/check",
    expect.objectContaining({ method: "POST" }),
  );
  expect(mocks.fetch.mock.calls[0][1]?.body).toBeUndefined();
});
