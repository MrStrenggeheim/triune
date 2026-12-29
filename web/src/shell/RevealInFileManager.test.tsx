// Modified for Triune.
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { WorkspaceFile } from "@/hooks/useWorkspaceChangedFiles";

const HOST = "this-mac";
const revealFile = vi.fn(() => Promise.resolve(true));
let identity: { cliInstalled: boolean; hostId: string } | null;
let hostStatusChanged: () => void;

const files: WorkspaceFile[] = [
  { path: "src/main.ts", name: "main.ts", type: "file", bytes: 10, modified_at: null },
  { path: "src", name: "src", type: "directory", bytes: null, modified_at: null },
];

function contextFor(sessionHostId: string) {
  return {
    openFile: vi.fn(),
    registerNavigationGuard: () => () => {},
    openGithubTab: vi.fn(),
    isChangedPath: () => false,
    conversationId: "conv_1",
    workspaceRoot: "/Users/me/project",
    workspaceHome: null,
    sessionHostId,
  };
}

async function renderTree({
  sessionHostId = HOST,
  browseLocation,
  gitIgnored,
}: { sessionHostId?: string; browseLocation?: string; gitIgnored?: boolean } = {}) {
  // Fresh modules per test: the desktop host id is shared window-wide.
  const { FileViewerContext } = await import("./FileViewerContext");
  const { FolderTree } = await import("./FolderTree");
  const context = contextFor(sessionHostId);
  render(
    <QueryClientProvider client={new QueryClient()}>
      <FileViewerContext.Provider value={context}>
        <FolderTree
          files={files.map((file) => ({ ...file, git_ignored: gitIgnored }))}
          isLoading={false}
          isError={false}
          error={null}
          onFileSelect={vi.fn()}
          conversationId="conv_1"
          showHidden={false}
          changedFiles={undefined}
          sort="alpha"
          browseLocation={browseLocation}
        />
      </FileViewerContext.Provider>
    </QueryClientProvider>,
  );
  // Let the desktop shell's host identity resolve.
  await act(() => Promise.resolve());
}

function useUserAgent(value: string) {
  vi.spyOn(navigator, "userAgent", "get").mockReturnValue(value);
}

beforeEach(() => {
  vi.resetModules();
  revealFile.mockClear();
  identity = { cliInstalled: true, hostId: HOST };
  useUserAgent("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)");
  Object.assign(window, {
    triuneDesktop: {
      kind: "electron",
      revealFile,
      getHostIdentity: () => Promise.resolve(identity),
      onHostStatusChanged: (callback: () => void) => {
        hostStatusChanged = callback;
        return () => {};
      },
    },
  });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  delete (window as { triuneDesktop?: unknown }).triuneDesktop;
});

// TRIUNE-FULL-AUDIT-a1f077f8edc690
it.skip.each([undefined, true])(
  "reveals a local file selected in its folder (ignored=%s)",
  async (gitIgnored) => {
    await renderTree({ gitIgnored });
    fireEvent.contextMenu(screen.getByText("main.ts"));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Show in Finder" }));
    expect(revealFile).toHaveBeenCalledWith(HOST, "/Users/me/project/src/main.ts");
  },
);

// TRIUNE-FULL-AUDIT-aa79a325f949e9
it.skip.each([undefined, true])(
  "opens a local folder without toggling it (ignored=%s)",
  async (gitIgnored) => {
    await renderTree({ gitIgnored });
    const folder = screen.getByRole("button", { name: "src/" });
    expect(folder).toHaveAttribute("aria-expanded", "true");
    fireEvent.contextMenu(folder);
    fireEvent.click(await screen.findByRole("menuitem", { name: "Open in Finder" }));
    expect(revealFile).toHaveBeenCalledWith(HOST, "/Users/me/project/src");
    expect(folder).toHaveAttribute("aria-expanded", "true");
  },
);

// TRIUNE-FULL-AUDIT-b744ce39f151bc
it.skip("resolves rows against the folder being browsed", async () => {
  await renderTree({ browseLocation: "packages/app" });
  fireEvent.contextMenu(screen.getByText("main.ts"));
  fireEvent.click(await screen.findByRole("menuitem", { name: "Show in Finder" }));
  expect(revealFile).toHaveBeenCalledWith(HOST, "/Users/me/project/packages/app/src/main.ts");
});

// TRIUNE-FULL-AUDIT-a35d25fbfc7e95
it.skip("turns on when this machine's host first connects, without a reload", async () => {
  identity = null;
  await renderTree();
  expect(fireEvent.contextMenu(screen.getByText("main.ts"))).toBe(true);
  identity = { cliInstalled: true, hostId: HOST };
  await act(async () => hostStatusChanged());
  fireEvent.contextMenu(screen.getByText("main.ts"));
  expect(await screen.findByRole("menuitem", { name: "Show in Finder" })).toBeInTheDocument();
});

// TRIUNE-FULL-AUDIT-61b1907ba61bcf
it.skip.each([
  ["Mozilla/5.0 (Windows NT 10.0; Win64; x64)", "Show in File Explorer"],
  ["Mozilla/5.0 (X11; Linux x86_64)", "Show in file manager"],
])("names the platform's file manager (%s)", async (userAgent, label) => {
  useUserAgent(userAgent);
  await renderTree();
  fireEvent.contextMenu(screen.getByText("main.ts"));
  expect(await screen.findByRole("menuitem", { name: label })).toBeInTheDocument();
});

// TRIUNE-FULL-AUDIT-f2be3b01ee7d1e
it.skip.each([
  ["a remote session", () => renderTree({ sessionHostId: "other-host" })],
  [
    "a browser tab",
    () => {
      delete (window as { triuneDesktop?: unknown }).triuneDesktop;
      return renderTree();
    },
  ],
])("leaves the native context menu alone in %s", async (_case, setup) => {
  await setup();
  // fireEvent returns false only when a handler called preventDefault().
  expect(fireEvent.contextMenu(screen.getByText("main.ts"))).toBe(true);
  expect(screen.queryByRole("menuitem")).toBeNull();
});
