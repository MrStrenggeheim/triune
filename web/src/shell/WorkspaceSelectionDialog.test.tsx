// Modified for Triune.
import { useState } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Host } from "@/hooks/useHosts";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import {
  WorkspaceSelectionDialog,
  type WorkspaceSelectionHandler,
} from "./WorkspaceSelectionDialog";
import { WorkspaceSelector } from "./WorkspaceSelector";

const state = vi.hoisted(() => ({
  list: vi.fn(),
  create: vi.fn(),
  hosts: [] as Host[],
  hostOptions: vi.fn(),
}));
vi.mock("@/hooks/useHosts", () => ({
  useHosts: (options: unknown) => {
    state.hostOptions(options);
    return { data: state.hosts };
  },
}));
vi.mock("@/hooks/useHostFilesystem", () => ({
  useHostFilesystem: (host: string, path: string) => state.list(host, path),
  useCreateHostDirectory: () => ({ mutateAsync: state.create, isPending: false }),
}));
vi.mock("@/hooks/useHostWorktrees", () => ({
  useHostWorktrees: () => ({ data: [], isFetching: false, isPlaceholderData: false }),
  useVerifiedGitWorktrees: () => [],
}));
beforeEach(() => {
  localStorage.clear();
  state.hosts = [
    { host_id: "a", name: "Host A", status: "online", owner: "owner" },
    { host_id: "b", name: "Host B", status: "online", owner: "owner" },
    { host_id: "c", name: "Offline host", status: "offline", owner: "owner" },
  ];
  state.hostOptions.mockClear();
  state.list.mockImplementation((host, path) => ({
    data: {
      entries: [{ name: "child", path: `${path || `/home/${host}`}/child`, type: "directory" }],
      truncated: false,
    },
    isLoading: false,
    isFetching: false,
    isPlaceholderData: false,
    error: path === "/missing" ? new Error("Directory does not exist") : null,
    refetch: vi.fn(),
  }));
});
afterEach(() => {
  cleanup();
  document.documentElement.removeAttribute("data-list-density");
});
function mount(onConfirm: WorkspaceSelectionHandler = vi.fn(), extra = {}) {
  function Harness() {
    const [open, setOpen] = useState(true);
    return (
      <>
        <button type="button" onClick={() => setOpen(true)}>
          Reopen
        </button>
        <WorkspaceSelectionDialog
          open={open}
          onOpenChange={setOpen}
          hostId="a"
          initialPath="/work"
          onConfirm={onConfirm}
          {...extra}
        />
      </>
    );
  }
  const view = render(<Harness />);
  return { ...view, refresh: () => view.rerender(<Harness />) };
}

it("chooses a host once in the workspace dialog and confirms its folder explicitly", async () => {
  const onConfirm = vi.fn();
  mount(onConfirm);
  const dialog = within(screen.getByRole("dialog", { name: "Select workspace" }));
  const hosts = within(dialog.getByRole("region", { name: "Host" }));
  const hostA = hosts.getByRole("button", { name: /Host A/ });
  const hostB = hosts.getByRole("button", { name: /Host B/ });
  expect(hostA).toHaveAttribute("aria-pressed", "true");
  expect(hosts.getByRole("button", { name: /Offline host/ })).toBeDisabled();
  expect(hosts.getAllByRole("button").at(-1)).toHaveAccessibleName("Add host…");

  fireEvent.click(hostB);
  expect(hostB).toHaveAttribute("aria-pressed", "true");
  expect(hostA).toHaveAttribute("aria-pressed", "false");
  fireEvent.change(dialog.getByRole("textbox", { name: "Current folder path" }), {
    target: { value: "/home/b/child" },
  });
  expect(onConfirm).not.toHaveBeenCalled();
  fireEvent.click(dialog.getByRole("button", { name: "Use workspace" }));
  await waitFor(() =>
    expect(onConfirm).toHaveBeenCalledExactlyOnceWith({ hostId: "b", path: "/home/b/child" }),
  );
  expect(screen.queryByRole("dialog", { name: "Select workspace" })).toBeNull();
});

// TRIUNE-FULL-AUDIT-8dedea6af03153
it.skip("preselects the current host, focuses the editable path, and limits the footer to two actions", async () => {
  mount();
  expect(screen.getByRole("button", { name: /Host A/ })).toHaveAttribute("aria-pressed", "true");
  const path = screen.getByRole("textbox", { name: "Current folder path" });
  expect(path).toBeVisible();
  expect(path).toHaveValue("/work");
  await waitFor(() => expect(path).toHaveFocus());
  expect(
    within(screen.getByTestId("workspace-selection-footer"))
      .getAllByRole("button")
      .map((b) => b.textContent),
  ).toEqual(["Cancel", "Use workspace"]);
  expect(screen.getByRole("region", { name: "Host" })).toBeVisible();
  expect(screen.getByRole("region", { name: "Path" })).toBeVisible();
  expect(screen.getByRole("button", { name: /Offline host/ })).toBeDisabled();
  const title = screen.getByRole("heading", { name: "Select workspace" });
  expect(title).toHaveClass("font-semibold", "leading-none", "pr-0");
  expect(title.parentElement).toHaveClass(
    "h-[var(--density-header-height)]",
    "flex-row",
    "items-center",
    "pl-[calc(0.75rem+var(--list-row-padding-inline))]",
    "[&_[data-header-action-button]]:size-[calc(var(--density-header-height)-4px)]",
  );
  const close = screen.getByRole("button", { name: "Close" });
  expect(close).toHaveAttribute("data-header-action-button");
  expect(close).not.toHaveClass("absolute");
  for (const section of ["Host", "Path"]) {
    expect(screen.queryByRole("heading", { name: section })).toBeNull();
  }
  expect(screen.getByTestId("workspace-selection-sections")).toHaveClass(
    "grid-cols-1",
    "md:grid-cols-[15rem_minmax(0,1fr)]",
  );
  const host = screen.getByRole("button", { name: /Host A/ });
  expect(host).toHaveClass("density-row");
  expect(host).toHaveAttribute("data-slot", "menu-item");
  expect(host.parentElement).toHaveClass("density-list");
  expect(screen.getByRole("button", { name: "Add host…" })).toHaveClass("density-row", "h-auto");
  expect(screen.getByTestId("workspace-picker-header")).toHaveClass(
    "h-[var(--density-header-height)]",
  );
  const listing = screen.getByTestId("workspace-picker-listing");
  expect(listing).toHaveClass("density-list");
  expect(listing.className).not.toContain("[&>");
  const child = within(listing).getByRole("button", { name: "child" });
  expect(child).toHaveClass("density-row", "text-base");
  expect(child).toHaveAttribute("data-density", "appearance");
});

// TRIUNE-FULL-AUDIT-35f0cf46359515
it.skip("validates a directly typed path and awaits the owner before closing", async () => {
  let finish!: (result: boolean) => void;
  const onConfirm = vi.fn(
    () =>
      new Promise<boolean>((resolve) => {
        finish = resolve;
      }),
  );
  mount(onConfirm);
  fireEvent.change(screen.getByRole("textbox", { name: "Current folder path" }), {
    target: { value: "/work/child" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Use workspace" }));
  await waitFor(() => expect(onConfirm).toHaveBeenCalledWith({ hostId: "a", path: "/work/child" }));
  expect(screen.getByRole("dialog")).toBeVisible();
  await act(async () => finish(false));
  expect(screen.getByRole("dialog")).toBeVisible();
  expect(screen.getByDisplayValue("/work/child")).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: "Use workspace" }));
  await act(async () => finish(true));
  expect(screen.queryByRole("dialog")).toBeNull();
});

// TRIUNE-FULL-AUDIT-c2e65ef3466ef5
it.skip("retains the selected path and shows owner validation errors", async () => {
  mount(async () => {
    throw new Error("Dirty file could not be saved");
  });
  fireEvent.click(screen.getByRole("button", { name: "Use workspace" }));
  expect(await screen.findByRole("alert")).toHaveTextContent("Dirty file could not be saved");
  expect(screen.getByDisplayValue("/work")).toBeVisible();
});

// TRIUNE-FULL-AUDIT-7f53fd2c31eb67
it.skip("does not confirm a missing directory or discard invalid typed input", async () => {
  const onConfirm = vi.fn();
  mount(onConfirm);
  const path = screen.getByRole("textbox", { name: "Current folder path" });
  fireEvent.change(path, { target: { value: "relative" } });
  fireEvent.click(screen.getByRole("button", { name: "Use workspace" }));
  expect(screen.getByRole("alert")).toHaveTextContent("Enter an absolute path");
  expect(path).toHaveValue("relative");
  fireEvent.change(path, { target: { value: "/missing" } });
  fireEvent.click(screen.getByRole("button", { name: "Use workspace" }));
  await screen.findByText(/Directory does not exist/);
  expect(path).toHaveValue("/missing");
  expect(onConfirm).not.toHaveBeenCalled();
});

// TRIUNE-FULL-AUDIT-b15f4f3248152b
it.skip("keeps typed drafts per host and confirms the selected host", async () => {
  const onConfirm = vi.fn();
  localStorage.setItem(
    "omnigent:recent-workspaces",
    JSON.stringify({ a: ["/recent-a"], b: ["/recent-b"] }),
  );
  mount(onConfirm);
  expect(screen.queryByRole("button", { name: "Recent" })).not.toBeInTheDocument();
  expect(screen.queryByText("/recent-a")).not.toBeInTheDocument();
  expect(screen.queryByText("/recent-b")).not.toBeInTheDocument();
  fireEvent.change(screen.getByRole("textbox", { name: "Current folder path" }), {
    target: { value: "/draft-a" },
  });
  fireEvent.click(screen.getByTestId("workspace-selection-host-b"));
  expect(screen.getByRole("textbox", { name: "Current folder path" })).toHaveValue("/home/b");
  fireEvent.click(screen.getByTestId("workspace-selection-host-a"));
  expect(screen.getByRole("textbox", { name: "Current folder path" })).toHaveValue("/draft-a");
  for (const density of ["compact", "comfortable"]) {
    document.documentElement.setAttribute("data-list-density", density);
    expect(screen.getByRole("textbox", { name: "Current folder path" })).toHaveValue("/draft-a");
    expect(screen.getByTestId("workspace-selection-host-a")).toHaveAttribute(
      "aria-pressed",
      "true",
    );
  }
  fireEvent.click(screen.getByTestId("workspace-selection-host-b"));
  expect(screen.getByTestId("workspace-selection-host-b")).toHaveAttribute("aria-pressed", "true");
  expect(screen.getByRole("textbox", { name: "Current folder path" })).toHaveValue("/home/b");
  expect(onConfirm).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Use workspace" }));
  await waitFor(() => expect(onConfirm).toHaveBeenCalledWith({ hostId: "b", path: "/home/b" }));
});

// TRIUNE-FULL-AUDIT-0a95a367493d41
it.skip("adds hosts directly below the list and preserves an invalid draft during setup and live refresh", async () => {
  const onConfirm = vi.fn();
  const view = mount(onConfirm);
  const path = screen.getByRole("textbox", { name: "Current folder path" });
  fireEvent.change(path, { target: { value: "unfinished draft" } });
  const addHost = screen.getByRole("button", { name: "Add host…" });
  const lastHost = screen.getByRole("button", { name: /Offline host/ });
  expect(lastHost.compareDocumentPosition(addHost) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  await userEvent.click(addHost);
  const setup = screen.getByRole("dialog", { name: "Connect a host" });
  expect(within(setup).getByTestId("connect-host-command")).toBeVisible();
  expect(state.hostOptions).toHaveBeenLastCalledWith({ refetchOnFocus: true });
  state.hosts = [
    { host_id: "new", name: "New host", status: "online", owner: "owner" },
    ...state.hosts,
  ];
  view.refresh();
  await userEvent.click(within(setup).getByRole("button", { name: "Close" }));
  expect(screen.getByRole("dialog", { name: "Select workspace" })).toBeVisible();
  expect(screen.getByRole("button", { name: /New host/ })).toBeVisible();
  expect(screen.getByRole("button", { name: /Host A/ })).toHaveAttribute("aria-pressed", "true");
  expect(path).toHaveValue("unfinished draft");
  await waitFor(() => expect(addHost).toHaveFocus());
  expect(onConfirm).not.toHaveBeenCalled();
});

// TRIUNE-FULL-AUDIT-d214c0f5525c50
it.skip("offers Add host with no hosts and waits for an explicit selection after discovery", () => {
  state.hosts = [];
  const view = mount(vi.fn(), { hostId: null });
  expect(screen.getByRole("button", { name: "Use workspace" })).toBeDisabled();
  fireEvent.click(screen.getByRole("button", { name: "Add host…" }));
  const setup = screen.getByRole("dialog", { name: "Connect a host" });
  expect(within(setup).getByTestId("connect-host-command")).toBeVisible();
  state.hosts = [{ host_id: "new", name: "New host", status: "online", owner: "owner" }];
  view.refresh();
  fireEvent.click(within(setup).getByRole("button", { name: "Close" }));
  const host = screen.getByRole("button", { name: /New host/ });
  expect(host).toHaveAttribute("aria-pressed", "false");
  expect(screen.getByRole("button", { name: "Use workspace" })).toBeDisabled();
  fireEvent.click(host);
  expect(host).toHaveAttribute("aria-pressed", "true");
  expect(screen.getByRole("button", { name: "Use workspace" })).toBeEnabled();
});

// TRIUNE-FULL-AUDIT-fc1373973fdfd5
it.skip("never lets a cancelled opening close a later opening when its owner finishes", async () => {
  let finish!: () => void;
  mount(
    () =>
      new Promise<void>((resolve) => {
        finish = resolve;
      }),
  );
  fireEvent.click(screen.getByRole("button", { name: "Use workspace" }));
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  fireEvent.click(screen.getByRole("button", { name: "Reopen" }));
  await act(async () => finish());
  expect(screen.getByRole("dialog")).toBeVisible();
});

// TRIUNE-FULL-AUDIT-49f2aaa7a9b9f3
it.skip("supports a fixed execution host and a cloud target without forcing host selection", () => {
  const view = mount(vi.fn(), { allowHostChange: false });
  expect(screen.queryByRole("button", { name: /Host B/ })).toBeNull();
  expect(screen.getByRole("button", { name: "Add host…" })).toBeVisible();
  view.unmount();
  mount(vi.fn(), {
    hostId: null,
    hostLabel: "Cloud runner",
    pathUnavailableReason: "Created when the runner starts",
  });
  expect(screen.getByText("Created when the runner starts")).toBeVisible();
  expect(screen.getByText("Cloud runner")).toBeVisible();
  expect(screen.getByRole("button", { name: "Add host…" })).toBeVisible();
});

// TRIUNE-FULL-AUDIT-e6fae7a0c1635e
it.skip("dismisses setup with Escape without dismissing the workspace picker or its path draft", async () => {
  mount();
  const path = screen.getByRole("textbox", { name: "Current folder path" });
  fireEvent.change(path, { target: { value: "/draft" } });
  const user = userEvent.setup();
  await user.click(screen.getByRole("button", { name: "Add host…" }));
  await user.keyboard("{Escape}");
  expect(screen.queryByRole("dialog", { name: "Connect a host" })).toBeNull();
  expect(screen.getByRole("dialog", { name: "Select workspace" })).toBeVisible();
  expect(path).toHaveValue("/draft");
  await waitFor(() => expect(screen.getByRole("button", { name: "Add host…" })).toHaveFocus());
});

// TRIUNE-FULL-AUDIT-1f51df212efbb9
it.skip.each(["navigation", "another dialog"])(
  "yields focus to %s when the picker closes",
  async (next) => {
    render(<WorkspaceSelector hostLabel="Host A" path="/work" />);
    const opener = screen.getByRole<HTMLButtonElement>("button", {
      name: "Select workspace: Host A:/work",
    });
    const view = render(
      <WorkspaceSelectionDialog
        open
        returnFocusTo={opener}
        onOpenChange={vi.fn()}
        onConfirm={vi.fn()}
        hostId="a"
        initialPath="/work"
      />,
    );
    await waitFor(() =>
      expect(screen.getByRole("textbox", { name: "Current folder path" })).toHaveFocus(),
    );
    const focusOpener = vi.spyOn(opener, "focus");
    const originalUrl = document.URL;
    try {
      if (next === "navigation") {
        window.history.replaceState(null, "", "/settings");
        view.unmount();
      } else {
        view.rerender(
          <Dialog open>
            <DialogContent aria-describedby={undefined}>
              <DialogTitle>Next dialog</DialogTitle>
              <input aria-label="Next field" />
            </DialogContent>
          </Dialog>,
        );
        await waitFor(() => expect(screen.getByLabelText("Next field")).toHaveFocus());
      }
      // Radix schedules close autofocus after the closing content unmounts.
      await act(
        () =>
          new Promise<void>((resolve) => {
            setTimeout(resolve, 0);
          }),
      );
      expect(focusOpener).not.toHaveBeenCalled();
    } finally {
      window.history.replaceState(null, "", originalUrl);
    }
  },
);

// TRIUNE-FULL-AUDIT-68a5b6c41a304d
it.skip("uses one borderless host/path trigger with a chevron", () => {
  const onClick = vi.fn();
  render(<WorkspaceSelector hostLabel="Host A" path="/work" onClick={onClick} />);
  const trigger = screen.getByRole("button", { name: "Select workspace: Host A:/work" });
  expect(trigger).toHaveClass("border-0");
  expect(trigger.querySelectorAll("svg")).toHaveLength(2);
  expect(trigger).toHaveTextContent("Host A · /work");
  fireEvent.click(trigger);
  expect(onClick).toHaveBeenCalledOnce();
});
