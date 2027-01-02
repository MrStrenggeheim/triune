// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
import { QueryClient, QueryClientProvider, QueryObserver } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { IDBFactory } from "fake-indexeddb";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import * as agents from "@/hooks/useAvailableAgents";
import type * as ExecutionDefaults from "@/hooks/useExecutionDefaults";
import type * as HostWorktrees from "@/hooks/useHostWorktrees";
import * as hosts from "@/hooks/useHosts";
import { CapabilitiesProvider } from "@/lib/CapabilitiesContext";
import { FALLBACK_SERVER_INFO } from "@/lib/capabilities";
import type { DictationSessionEvents } from "@/lib/dictation";
import * as identity from "@/lib/identity";
import { writeListDensity } from "@/lib/listDensityPreferences";
import * as workspace from "@/lib/nativeWorkspace";
import { NewChatLandingScreen, type EmbeddedNewChat } from "@/shell/NewChatDialog";
import {
  getLandingDraftStore,
  readLandingFiles,
  resetLandingDraft,
  savedLandingSends,
  writeLandingDraft,
} from "@/shell/landingDrafts";

interface Take {
  stop: () => Promise<string>;
  cancel: () => void;
}
const { start } = vi.hoisted(() => ({
  start: vi.fn<(events: DictationSessionEvents) => Promise<Take>>(),
}));
vi.mock("@/lib/dictation", () => ({
  DictationSession: { start },
  DictationBusyError: class extends Error {},
}));

vi.mock("@/hooks/useSidebarData", () => ({
  useSidebarData: () => ({ mine: { data: undefined } }),
  useLoadedConversations: () => ({ data: undefined, isLoading: false }),
}));
vi.mock("@/hooks/RunnerHealthProvider", () => ({
  useRunnerHealthRegistration: () => new Map<string, boolean>(),
}));
vi.mock("@/hooks/useHostWorktrees", async (original) => ({
  ...(await original<typeof HostWorktrees>()),
  useHostWorktrees: () => ({ data: [], isLoading: false, isPlaceholderData: false }),
}));
vi.mock("@/hooks/useExecutionDefaults", async (original) => ({
  ...(await original<typeof ExecutionDefaults>()),
  useExecutionDefaults: () => ({ data: { new_chats: {}, agents: {} }, isLoading: false }),
}));

let client: QueryClient;
let state: { id: string; text: string; density: string; canSend: boolean } | null;
let handle: workspace.NativeHandler;
let scope: string | null;
const requests: RequestInit[] = [];

beforeEach(() => {
  start.mockReset();
  state = null;
  requests.length = 0;
  client = new QueryClient({ defaultOptions: { queries: { enabled: false, retry: false } } });
  vi.stubGlobal("indexedDB", new IDBFactory());
  vi.spyOn(identity, "getCurrentUserId").mockReturnValue("local");
  vi.spyOn(identity, "resolveIdentity").mockResolvedValue("local");
  vi.spyOn(identity, "authenticatedFetch").mockImplementation(async (url, init) => {
    if (url === "/v1/sessions" && init?.method === "POST") {
      requests.push(init);
      throw new Error("Receipt lost");
    }
    return new Response("{}", { status: 404 });
  });
  vi.spyOn(hosts, "useHosts").mockReturnValue({
    data: [{ host_id: "device", name: "Desktop", owner: "local", status: "online" }],
  } as ReturnType<typeof hosts.useHosts>);
  const catalog = new QueryObserver<agents.AvailableAgent[]>(client, {
    queryKey: ["available-agents"],
    initialData: [
      {
        id: "agent",
        name: "writer",
        display_name: "Writer",
        description: null,
        harness: "claude-sdk",
        skills: [],
      },
    ],
  });
  vi.spyOn(agents, "useAvailableAgents").mockReturnValue(catalog.getCurrentResult());
  localStorage.setItem("triune:recent-workspaces", JSON.stringify({ device: ["/project"] }));
  vi.spyOn(workspace, "useNativeAvailable").mockReturnValue(true);
  vi.spyOn(workspace, "useNativeSurface").mockImplementation(
    (surface, key, data, handler, anchor) => {
      if (surface !== "composer") return false;
      state = data as typeof state;
      scope = key;
      handle = handler;
      return !!data && !!key && !!anchor;
    },
  );
  vi.spyOn(window, "matchMedia").mockImplementation((query) => ({
    matches: query.includes("max-width"),
    media: query,
    onchange: null,
    addListener: vi.fn(),
    removeListener: vi.fn(),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    dispatchEvent: vi.fn(),
  }));
});

afterEach(() => {
  cleanup();
  client.clear();
  resetLandingDraft();
  localStorage.clear();
  sessionStorage.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function mount(overrides: Partial<EmbeddedNewChat> = {}, dictation = false) {
  const pane = {
    draftId: "first",
    active: true,
    isCurrent: () => true,
    onCreated: vi.fn(),
    ...overrides,
  };
  return render(<NewChatLandingScreen embedded={pane} />, {
    wrapper: ({ children }) => (
      <QueryClientProvider client={client}>
        <CapabilitiesProvider
          info={{
            ...FALLBACK_SERVER_INFO,
            durable_host_initial_input: true,
            dictation_available: dictation,
          }}
        >
          <MemoryRouter>{children}</MemoryRouter>
        </CapabilitiesProvider>
      </QueryClientProvider>
    ),
  });
}

async function action(command: workspace.NativeAction, accepted = true) {
  await act(async () => {
    expect(await handle({ id: state?.id, ...command })).toBe(accepted);
  });
}

it("keeps landing dictation alive when agent discovery finishes during startup", async () => {
  vi.mocked(workspace.useNativeAvailable).mockReturnValue(false);
  const pending = new QueryObserver<agents.AvailableAgent[]>(client, {
    queryKey: ["pending-catalog"],
  });
  vi.mocked(agents.useAvailableAgents).mockReturnValue(pending.getCurrentResult());
  let ready!: (take: Take) => void;
  start.mockReturnValue(
    new Promise((resolve) => {
      ready = resolve;
    }),
  );
  const cancel = vi.fn();
  const pane = { draftId: "first", active: true, isCurrent: () => true, onCreated: vi.fn() };
  const view = mount(pane, true);
  const mic = screen.getByRole("button", { name: "Voice dictation" });
  fireEvent.click(mic);
  expect(mic).toHaveAttribute("aria-busy", "true");
  const loaded = new QueryObserver<agents.AvailableAgent[]>(client, {
    queryKey: ["available-agents"],
  });
  vi.mocked(agents.useAvailableAgents).mockReturnValue(loaded.getCurrentResult());
  view.rerender(<NewChatLandingScreen embedded={pane} />);
  await act(async () => ready({ stop: async () => "", cancel }));
  expect(cancel).not.toHaveBeenCalled();
  expect(screen.getByRole("button", { name: "Voice dictation" })).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  act(() => start.mock.calls[0][0].onFinal("Still recording"));
  fireEvent.keyDown(window, { key: "Enter" });
  await waitFor(() => expect(mic).toHaveAttribute("aria-busy", "false"));
  expect(screen.getByTestId("new-chat-landing-input")).toHaveValue("Still recording");
  expect(start).toHaveBeenCalledOnce();
});

it.each([
  ["untouched", "original"],
  ["corrected", "my correction"],
  ["edited back", "original first second"],
  ["switched draft", "another draft"],
])("Escape only undoes dictation still owned by the new chat (%s)", async (scenario, expected) => {
  vi.mocked(workspace.useNativeAvailable).mockReturnValue(false);
  const cancel = vi.fn();
  start.mockResolvedValue({ stop: async () => "", cancel });
  const view = mount({}, true);
  const input = () => screen.getByTestId("new-chat-landing-input");
  const type = (value: string) => fireEvent.change(input(), { target: { value } });
  type("original");
  const mic = screen.getByRole("button", { name: "Voice dictation" });
  fireEvent.click(mic);
  await waitFor(() => expect(mic).toHaveAttribute("aria-pressed", "true"));
  const take = start.mock.calls[0][0];
  act(() => take.onFinal("first"));
  act(() => take.onPartial("second"));
  expect(input()).toHaveValue("original first second");
  if (scenario !== "untouched") type("my correction");
  if (scenario === "edited back") type("original first second");
  if (scenario === "switched draft") {
    const pane = { draftId: "other", active: true, isCurrent: () => true, onCreated: vi.fn() };
    view.rerender(<NewChatLandingScreen embedded={pane} />);
    type("another draft");
    act(() => take.onFinal("late"));
  }
  fireEvent.keyDown(input(), { key: "Escape" });
  expect(cancel).toHaveBeenCalledOnce();
  expect(input()).toHaveValue(expected);
  expect(requests).toHaveLength(0);
});

it("starts from the native mic once and keeps Stop available through a slow launch and final", async () => {
  let ready!: (take: Take) => void;
  let finish!: (tail: string) => void;
  start.mockReturnValue(
    new Promise((resolve) => {
      ready = resolve;
    }),
  );
  const stop = vi.fn(
    () =>
      new Promise<string>((resolve) => {
        finish = resolve;
      }),
  );
  mount({}, true);
  await waitFor(() => expect(state).not.toBeNull());
  await action({ type: "edit", value: "Hello world", index: 11 });
  await action({ type: "dictate", index: 5 });
  expect(start).toHaveBeenCalledOnce();
  const mic = screen.getByRole("button", { name: "Voice dictation" });
  const resume = () => screen.queryByRole("button", { name: "Use iOS composer" });
  expect(mic).toHaveAttribute("aria-busy", "true");
  expect(mic.closest("[inert]")).toBeNull();
  expect(resume()).toBeNull();
  await act(async () => ready({ stop, cancel: vi.fn() }));
  expect(mic).toHaveAttribute("aria-pressed", "true");
  expect(resume()).toBeNull();
  fireEvent.click(mic);
  expect(stop).toHaveBeenCalledOnce();
  expect(mic).toHaveAttribute("aria-busy", "true");
  expect(resume()).toBeNull();
  fireEvent.submit(mic.closest("form")!);
  expect(requests).toHaveLength(0);
  await act(async () => finish("new"));
  expect(screen.getByTestId("new-chat-landing-input")).toHaveValue("Hello new world");
  expect(resume()).toBeEnabled();
  expect(getLandingDraftStore("first").draft?.message).toBe("Hello new world");
});

it("leaves denied microphone access visible and does not retry the take", async () => {
  start.mockRejectedValue(new DOMException("Denied", "NotAllowedError"));
  mount({}, true);
  await waitFor(() => expect(state).not.toBeNull());
  await action({ type: "dictate", index: 0 });
  const mic = screen.getByRole("button", { name: "Voice dictation" });
  expect(mic.getAttribute("aria-description")).toMatch(/denied/i);
  expect(mic.closest("[inert]")).toBeNull();
  expect(start).toHaveBeenCalledOnce();
  expect(state).toBeNull();
});

it("retains a single first message with its actual target when the receipt is lost", async () => {
  mount();
  await waitFor(() => expect(state).toMatchObject({ text: "", canSend: false }));
  const card = screen.getByTestId("new-chat-landing-composer");
  const original = scope;
  await action({ type: "edit", value: "Hello", index: 5 });
  expect(scope).toBe(original);
  expect(state).toMatchObject({ text: "Hello", canSend: true });
  const store = getLandingDraftStore("first");
  expect(store.draft?.message).toBe("Hello");
  fireEvent.submit(card.closest("form")!);
  expect(requests).toHaveLength(0);
  await action({ type: "send" });
  await waitFor(() => expect(requests).toHaveLength(1));
  expect(JSON.parse(String(requests[0].body))).toMatchObject({
    agent_id: "agent",
    host_id: "device",
    workspace: "/project",
    initial_input: { data: { content: [{ text: "Hello" }] } },
  });
  expect(savedLandingSends(store)[0]?.draft.message).toBe("Hello");
  expect(state).toBeNull();
  expect(card).not.toHaveAttribute("inert");
  expect(screen.getByTestId("new-chat-landing-input")).toHaveValue("Hello");
  await action({ type: "send" }, false);
  expect(requests).toHaveLength(1);
});

it("only accepts input and files from the focused pane, account and revision", async () => {
  let focused = true;
  mount({ isCurrent: () => focused });
  await waitFor(() => expect(state).not.toBeNull());
  const id = state?.id;
  await action({ type: "edit", value: "keep", index: 4 });
  await action({ type: "send", id }, false);
  await action({ type: "fileStart", value: "notes.txt", detail: "text/plain", index: 2 });
  focused = false;
  await action({ type: "fileChunk", value: btoa("hi"), index: 0 }, false);
  focused = true;
  await action({ type: "fileEnd", index: 2 }, false);
  const store = getLandingDraftStore("first");
  vi.mocked(identity.getCurrentUserId).mockReturnValue("different");
  await action({ type: "edit", value: "discard", index: 7 }, false);
  expect(store.draft).toMatchObject({ message: "keep", files: [] });
  expect(requests).toHaveLength(0);
});

it("rejects a stale start after a replacement checkpoint changes the workspace", async () => {
  mount();
  await waitFor(() => expect(state).not.toBeNull());
  await action({ type: "edit", value: "original", index: 8 });
  const store = getLandingDraftStore("first");
  if (!store.draft) throw new Error("Missing landing checkpoint");
  await writeLandingDraft({ ...store.draft, workspace: "/other" }, store);
  await action({ type: "send" }, false);
  expect(requests).toHaveLength(0);
  expect(store.draft.workspace).toBe("/other");
});

it("passes a completed file through the landing checkpoint and web attachment controls", async () => {
  mount();
  await waitFor(() => expect(state).not.toBeNull());
  await action({ type: "fileStart", value: "notes.txt", detail: "text/plain", index: 2 });
  await action({ type: "fileChunk", value: btoa("hi"), index: 0 });
  await action({ type: "fileEnd", index: 2 });
  expect(state).toBeNull();
  const store = getLandingDraftStore("first");
  await act(async () => store.writes);
  expect((await readLandingFiles(store))[0]).toMatchObject({ name: "notes.txt", size: 2 });
  expect(screen.getByText("notes.txt")).toBeVisible();
});

it("resizes the landing card with density and keeps place controls reachable", async () => {
  mount();
  await waitFor(() => expect(state?.density).toBe("compact"));
  await action({ type: "height", detail: "compact", index: 77 });
  const card = screen.getByTestId("new-chat-landing-composer");
  expect(card.style.maxHeight).toBe(card.style.minHeight);
  expect(card.style.minHeight).toContain("77px");
  act(() => writeListDensity("comfortable"));
  expect(state?.density).toBe("comfortable");
  await action({ type: "height", detail: "compact", index: 77 }, false);
  await action({ type: "height", detail: "comfortable", index: 89 });
  expect(card.style.minHeight).toContain("89px");
  fireEvent.click(screen.getByText(/ · \/project/));
  expect(card).not.toHaveAttribute("inert");
  expect(screen.getByTestId("new-chat-landing-workspace-chip")).toBeEnabled();
});
