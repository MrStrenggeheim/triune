// Modified for Triune.
import type { ReactNode } from "react";
import type * as WorkspacePickerModule from "./WorkspacePicker";
import type * as IdentityModule from "@/lib/identity";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, render, screen, fireEvent, waitFor, cleanup } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

import { SwitchHostDialog } from "./SwitchHostDialog";
import { useHosts } from "@/hooks/useHosts";
import { useSession } from "@/hooks/useSession";
import { useHostFilesystem } from "@/hooks/useHostFilesystem";
import { authenticatedFetch } from "@/lib/identity";
import { terminalsQueryKey, type TerminalInfo } from "@/lib/terminals";
import { useChatStore } from "@/store/chatStore";

// Heavy children have their own suites; stub them so this one stays on the
// dialog's conditional move and its recovery from a failed launch.
vi.mock("./WorkspacePathField", () => ({
  WorkspacePathField: ({
    value,
    onChange,
    onCommit,
  }: {
    value: string;
    onChange: (v: string) => void;
    onCommit?: (v: string) => void;
  }) => (
    <input
      data-testid="mock-workspace-input"
      value={value}
      onChange={(e) => onChange(e.target.value)}
      // Enter commits the typed path (opens the tree browser at it), the
      // real field's onCommit contract.
      onKeyDown={(e) => {
        if (e.key === "Enter") onCommit?.((e.target as HTMLInputElement).value);
      }}
    />
  ),
}));
// Keep the real navigability helpers but stub the picker itself — its
// filesystem fetch isn't under test. Its "Select" button commits an absolute
// path (onSelect), the only way browsing feeds the form now that typed
// ~-paths resolve directly.
vi.mock("./WorkspacePicker", async (importActual) => ({
  ...(await importActual<typeof WorkspacePickerModule>()),
  WorkspacePicker: ({ onSelect }: { onSelect: (p: string) => void }) => (
    <div data-testid="mock-workspace-picker">
      <button
        type="button"
        data-testid="mock-pick-workspace"
        onClick={() => onSelect("/Users/alice/git/omnigent")}
      >
        pick
      </button>
    </div>
  ),
}));
vi.mock("./HostLabel", () => ({
  HostLabel: ({ host }: { host: { name: string } }) => <span>{host.name}</span>,
}));
vi.mock("@/hooks/useHosts", () => ({ useHosts: vi.fn() }));
vi.mock("@/hooks/useSession", () => ({ useSession: vi.fn() }));
vi.mock("@/hooks/useHostFilesystem", () => ({ useHostFilesystem: vi.fn() }));
vi.mock("@/hooks/useRecentWorkspaces", () => ({
  useRecentWorkspaces: () => ({ recent: ["/Users/alice/repo"], addRecent: vi.fn() }),
}));
vi.mock("@/lib/identity", async (load) => ({
  ...(await load<typeof IdentityModule>()),
  authenticatedFetch: vi.fn(),
}));
// Radix Select uses a portal + pointer events jsdom can't drive; a native
// <select> keeps the option list assertable.
vi.mock("@/components/ui/select", () => ({
  Select: ({
    value,
    onValueChange,
    children,
  }: {
    value: string;
    onValueChange: (v: string) => void;
    children: ReactNode;
  }) => (
    <select
      data-testid="mock-host-select"
      value={value}
      onChange={(e) => onValueChange(e.target.value)}
    >
      {children}
    </select>
  ),
  SelectTrigger: ({ children }: { children: ReactNode }) => children,
  SelectValue: () => null,
  SelectContent: ({ children }: { children: ReactNode }) => children,
  SelectItem: ({
    value,
    children,
    "data-testid": testId,
  }: {
    value: string;
    children: ReactNode;
    "data-testid"?: string;
  }) => (
    <option value={value} data-testid={testId}>
      {children}
    </option>
  ),
}));

const useHostsMock = vi.mocked(useHosts);
const useHostFilesystemMock = vi.mocked(useHostFilesystem);
const switchRequest = vi.mocked(authenticatedFetch);

function expectMove(workspace: string) {
  expect(switchRequest).toHaveBeenCalledOnce();
  const [url, options] = switchRequest.mock.calls[0];
  expect(url).toBe("/v1/hosts/host_new/switch");
  expect(options?.method).toBe("POST");
  expect(JSON.parse(String(options?.body))).toEqual({
    session_id: "conv_1",
    expected_host_id: "host_old",
    expected_runner_id: "runner_old",
    expected_workspace: "/source",
    workspace,
  });
}

function renderDialog() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <SwitchHostDialog open onOpenChange={() => {}} sessionId="conv_1" currentHostId="host_old" />
    </QueryClientProvider>,
  );
  return client;
}

beforeEach(() => {
  vi.mocked(useSession).mockReturnValue({
    session: {
      id: "conv_1",
      agentId: "agent_1",
      agentName: null,
      status: "idle",
      title: null,
      createdAt: 0,
      items: [],
      permissionLevel: null,
      parentSessionId: null,
      subAgentName: null,
      kind: "default",
      hostId: "host_old",
      runnerId: "runner_old",
      workspace: "/source",
      labels: {},
    },
    isLoading: false,
    error: null,
  });
  useHostsMock.mockReset();
  useHostFilesystemMock.mockReset();
  switchRequest.mockReset();
  useHostsMock.mockReturnValue({
    data: [
      { host_id: "host_old", name: "mac-laptop", owner: "alice", status: "online" },
      { host_id: "host_new", name: "linux-box", owner: "alice", status: "online" },
    ],
  } as unknown as ReturnType<typeof useHosts>);
  useHostFilesystemMock.mockReturnValue({
    data: undefined,
    isPlaceholderData: false,
  } as unknown as ReturnType<typeof useHostFilesystem>);
  switchRequest.mockResolvedValue(Response.json({ runner_id: "runner_new" }));
});

afterEach(() => cleanup());

describe("SwitchHostDialog", () => {
  it("rechecks the open confirmation when another message joins the shelf", async () => {
    renderDialog();
    const submit = () => screen.getByTestId("switch-host-button");
    await waitFor(() => expect(submit()).toBeEnabled());
    try {
      act(() =>
        useChatStore.setState({
          queuedMessages: [{ conversationId: "conv_1", queueId: "late", text: "Later" }],
        }),
      );
      expect(submit()).toBeDisabled();
      expect(screen.getByRole("status")).toHaveTextContent(/shelf messages/);
      fireEvent.click(submit());
      expect(switchRequest).not.toHaveBeenCalled();
    } finally {
      act(() => useChatStore.setState({ queuedMessages: [] }));
    }
    await waitFor(() => expect(submit()).toBeEnabled());
  });

  it("shows a loading status before exposing a supported host-switch form", async () => {
    vi.mocked(useSession).mockReturnValue({ session: null, isLoading: true, error: null });
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const content = () => (
      <QueryClientProvider client={client}>
        <SwitchHostDialog
          open
          onOpenChange={() => {}}
          sessionId="conv_1"
          currentHostId="host_old"
        />
      </QueryClientProvider>
    );
    const { rerender } = render(content());
    expect(screen.getByRole("status")).toHaveTextContent("Checking session capabilities…");
    expect(screen.queryByTestId("switch-host-button")).not.toBeInTheDocument();
    expect(screen.queryByTestId("mock-workspace-input")).not.toBeInTheDocument();
    expect(switchRequest).not.toHaveBeenCalled();

    vi.mocked(useSession).mockReturnValue({
      session: null,
      isLoading: false,
      error: new Error("Session unavailable"),
    });
    rerender(content());
    expect(screen.getByRole("status")).toHaveTextContent(
      "Unable to check session capabilities. Reload to try again.",
    );
    expect(screen.getByTestId("switch-host-button")).toBeDisabled();

    vi.mocked(useSession).mockReturnValue({ session: null, isLoading: false, error: null });
    rerender(content());
    await waitFor(() => expect(screen.getByTestId("mock-host-select")).toHaveFocus());
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
    expect(screen.getByTestId("switch-host-button")).toBeEnabled();
  });

  it.each([
    ["managed snapshot", null],
    ["Arclet host", "arclet"],
  ])("blocks a directly opened %s dialog before releasing its runner", async (source, provider) => {
    vi.mocked(useSession).mockReturnValue({
      session: {
        id: "conv_1",
        agentId: "agent_1",
        agentName: null,
        status: "idle",
        title: null,
        createdAt: 0,
        items: [],
        permissionLevel: null,
        parentSessionId: null,
        subAgentName: null,
        kind: "default",
        hostId: "host_old",
        labels: source === "managed snapshot" ? { "omnigent.host_type": "managed" } : {},
      },
      isLoading: false,
      error: null,
    });
    useHostsMock.mockReturnValue({
      data: [
        {
          host_id: "host_old",
          name: "source-host",
          owner: "alice",
          status: "online",
          sandbox_provider: provider,
        },
      ],
    } as ReturnType<typeof useHosts>);
    renderDialog();
    expect(
      screen.getByText("Switching hosts is not supported for this sandbox session yet."),
    ).toBeVisible();
    expect(screen.getByTestId("switch-host-button")).toBeDisabled();
    expect(screen.queryByTestId("mock-workspace-input")).not.toBeInTheDocument();
    fireEvent.click(screen.getByTestId("switch-host-button"));
    const user = userEvent.setup();
    const target = screen.getByRole("group", { name: "Switch host" });
    expect(target).toHaveAttribute("tabindex", "0");
    fireEvent.keyDown(document, { key: "Tab" });
    act(() => target.focus());
    expect(target).toHaveFocus();
    await waitFor(() =>
      expect(screen.getByRole("tooltip")).toHaveTextContent(
        "Switching hosts is not supported for this sandbox session yet.",
      ),
    );
    expect(target).toHaveAccessibleDescription(
      "Switching hosts is not supported for this sandbox session yet.",
    );
    await user.keyboard("{Enter} ");
    expect(switchRequest).not.toHaveBeenCalled();
  });

  // TRIUNE-FULL-AUDIT-858f657642990c
  it("submits one conditional move including the source binding", async () => {
    const client = renderDialog();
    const invalidate = vi.spyOn(client, "invalidateQueries");

    const button = await screen.findByTestId("switch-host-button");
    await waitFor(() => expect((button as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(button);

    await waitFor(() => expectMove("/Users/alice/repo"));
    await waitFor(() => expect(invalidate).toHaveBeenCalled());
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ["session-agent", "conv_1"] });
  });

  // TRIUNE-FULL-AUDIT-e485250f0c2dde
  it("resets the terminals cache so the strip re-attaches to the new host", async () => {
    const client = renderDialog();
    // Stale entry: the origin host's shell. The terminals query never goes
    // stale on its own (staleTime: Infinity) and its queryFn unions with the
    // cache, so only an explicit clear can drop a dead entry.
    client.setQueryData<TerminalInfo[]>(terminalsQueryKey("conv_1"), [
      { id: "terminal_shellA_s1", name: "shellA", session: "s1", running: true },
    ]);
    const invalidate = vi.spyOn(client, "invalidateQueries");

    const button = await screen.findByTestId("switch-host-button");
    await waitFor(() => expect((button as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(button);

    await waitFor(() => expect(switchRequest).toHaveBeenCalledTimes(1));
    // The old host's shell is dropped synchronously…
    await waitFor(() =>
      expect(client.getQueryData<TerminalInfo[]>(terminalsQueryKey("conv_1"))).toEqual([]),
    );
    // …and the list is refetched so the new host's shells replace it.
    expect(invalidate).toHaveBeenCalledWith({ queryKey: terminalsQueryKey("conv_1") });
  });

  // TRIUNE-FULL-AUDIT-2b3d63910d2227
  it("keeps the selection and source terminals after a refused move", async () => {
    switchRequest.mockResolvedValue(Response.json({ detail: "host is offline" }, { status: 409 }));
    const client = renderDialog();
    const key = terminalsQueryKey("conv_1");
    client.setQueryData(key, [{ id: "original" }]);
    const button = screen.getByTestId("switch-host-button");
    await waitFor(() => expect(button).toBeEnabled());
    fireEvent.click(button);
    expect(await screen.findByRole("alert")).toHaveTextContent("host is offline");
    expect(screen.getByTestId("mock-workspace-input")).toHaveValue("/Users/alice/repo");
    expect(screen.queryByTestId("switch-host-option-host_old")).toBeNull();
    expect(client.getQueryData(key)).toEqual([{ id: "original" }]);
    expect(button).toBeEnabled();
  });

  // TRIUNE-FULL-AUDIT-d4dccc764b8fe0
  it.skip("enables the switch for a typed tilde path without opening the browser", async () => {
    // The reported journey: type "~/git/omnigent" into the field and stop —
    // no Enter, no browsing. The dialog resolves ~ against the host's home
    // (from the home listing) so the typed path is directly submittable.
    useHostFilesystemMock.mockReturnValue({
      data: { entries: [{ name: "git", path: "/Users/alice/git", type: "directory" }] },
      isPlaceholderData: false,
    } as unknown as ReturnType<typeof useHostFilesystem>);
    renderDialog();

    const button = await screen.findByTestId("switch-host-button");
    const input = screen.getByTestId("mock-workspace-input");
    fireEvent.change(input, { target: { value: "~/git/omnigent" } });

    // No Enter, no browser — the switch enables purely from the ~-resolve.
    expect(screen.queryByTestId("mock-workspace-picker")).not.toBeInTheDocument();
    await waitFor(() => expect((button as HTMLButtonElement).disabled).toBe(false));

    fireEvent.click(button);
    await waitFor(() => expect(switchRequest).toHaveBeenCalledTimes(1));
    // Launched with the resolved absolute path, not the raw tilde.
    expectMove("/Users/alice/git/omnigent");
  });

  // TRIUNE-FULL-AUDIT-f57b22f66083fe
  it.skip("adopts an absolute path picked from the tree browser", async () => {
    // The browse route: type a ~-path (not yet submittable), open the tree
    // browser via Enter, then "Select" commits the browser's absolute path
    // through this dialog's distinct handleWorkspaceChange, enabling the
    // switch. (Typed ~-paths resolve directly, tested above — this covers the
    // still-live browser path.)
    renderDialog();

    const button = await screen.findByTestId("switch-host-button");
    const input = screen.getByTestId("mock-workspace-input");
    // A tilde value alone is not submittable (the server never expands ~).
    fireEvent.change(input, { target: { value: "~/git/omnigent" } });
    await waitFor(() => expect((button as HTMLButtonElement).disabled).toBe(true));

    // Enter commits the typed path and opens the tree browser at it.
    fireEvent.keyDown(input, { key: "Enter" });
    expect(screen.getByTestId("mock-workspace-picker")).toBeInTheDocument();

    // "Select" commits the browser's absolute path into the form.
    fireEvent.click(screen.getByTestId("mock-pick-workspace"));
    expect((input as HTMLInputElement).value).toBe("/Users/alice/git/omnigent");
    await waitFor(() => expect((button as HTMLButtonElement).disabled).toBe(false));

    fireEvent.click(button);
    await waitFor(() => expect(switchRequest).toHaveBeenCalledTimes(1));
    expectMove("/Users/alice/git/omnigent");
  });
});

// TRIUNE-FULL-AUDIT-1570cc1b2befc1
it.skip("accepts the combined picker's preselected host and path without replacing them", async () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const onSwitched = vi.fn();
  render(
    <QueryClientProvider client={client}>
      <SwitchHostDialog
        open
        onOpenChange={vi.fn()}
        sessionId="conv_1"
        currentHostId="host_old"
        initialHostId="host_new"
        initialPath="/picked/path"
        onSwitched={onSwitched}
      />
    </QueryClientProvider>,
  );
  expect(screen.getByTestId("mock-host-select")).toHaveValue("host_new");
  expect(screen.getByTestId("mock-workspace-input")).toHaveValue("/picked/path");
  fireEvent.click(screen.getByTestId("switch-host-button"));
  await waitFor(() => expect(onSwitched).toHaveBeenCalledOnce());
  expectMove("/picked/path");
});
