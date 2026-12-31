// Triune additions: PolyForm Noncommercial 1.0.0; see LICENSING.md.
// Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { ComponentProps } from "react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import * as identity from "@/lib/identity";
import * as workspace from "@/lib/nativeWorkspace";
import { toast } from "@/lib/notifications";
import { SessionHarnessPicker } from "@/pages/ChatPage";
import { useChatStore } from "@/store/chatStore";

const original = useChatStore.getState();
const setModel = vi.fn().mockResolvedValue(undefined);
const setEffort = vi.fn().mockResolvedValue(undefined);
const options = [
  {
    id: "provider/one",
    model: "wire-one",
    displayName: "One",
    supportedReasoningEfforts: [{ reasoningEffort: "high" }, { reasoningEffort: "low" }],
  },
  { id: "two", supportedReasoningEfforts: [{ reasoningEffort: "persistent" }] },
  { id: "default", supportedReasoningEfforts: [] },
];

type Props = ComponentProps<typeof SessionHarnessPicker>;
const session: NonNullable<Props["accountSession"]> = {
  id: "chat",
  agentId: "agent",
  agentName: "Research",
  status: "idle",
  title: null,
  createdAt: 1,
  items: [],
  permissionLevel: 4,
  parentSessionId: null,
  subAgentName: null,
  kind: "default",
};
let state: { open: boolean; revision: string } | null;
let handle: workspace.NativeHandler;
let client: QueryClient;

function mount(overrides: Partial<Props> = {}) {
  const props: Props = {
    busy: false,
    busyRef: { current: false },
    setBusy: vi.fn(),
    approval: null,
    disabled: false,
    agentName: "Research",
    harnessLabel: "Codex",
    showModels: true,
    showEffort: true,
    effortLevels: ["high", "low"],
    modelPickerKind: "codex",
    supportsModelReset: false,
    codexModelOptions: options,
    modelLabelOptions: options,
    modelLabelHostId: null,
    accountSession: session,
    permissionLevel: 4,
    costRoutingEligible: true,
    modelPickWakesSession: false,
    ...overrides,
  };
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <TooltipProvider>
          <SessionHarnessPicker {...props} />
        </TooltipProvider>
      </MemoryRouter>
    </QueryClientProvider>,
  );
  return props;
}

async function dispatch(type: string, id?: string, value?: string, detail = state?.revision) {
  let result = false;
  await act(async () => {
    result = await handle({ type, id, value, detail });
  });
  return result;
}

describe("native session model and reasoning", () => {
  beforeEach(() => {
    client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    vi.spyOn(identity, "getCurrentUserId").mockReturnValue("viewer");
    vi.spyOn(identity, "resolveIdentity").mockResolvedValue("viewer");
    vi.spyOn(workspace, "useNativeAvailable").mockReturnValue(true);
    vi.spyOn(workspace, "useNativeSurface").mockImplementation((surface, scope, data, handler) => {
      if (surface !== "model") return false;
      state = data as typeof state;
      handle = handler;
      return !!scope && !!data;
    });
    useChatStore.setState({
      conversationId: "chat",
      sessionHarness: "codex-native",
      llmModel: "wire-one",
      sessionReasoningEffort: "high",
      setModel,
      setEffort,
    });
  });
  afterEach(() => {
    cleanup();
    client.clear();
    vi.restoreAllMocks();
    vi.clearAllMocks();
    useChatStore.setState(original);
  });

  it("uses the reported row and the candidate's catalog, then submits Codex once", async () => {
    mount();
    expect(state).toMatchObject({
      open: false,
      model: "provider/one",
      effort: "high",
      accountOrAgent: "Research",
      models: [
        { id: "provider/one", efforts: [{ id: "high" }, { id: "low" }] },
        { id: "two", efforts: [{ id: "persistent" }] },
        { id: "default", efforts: [] },
      ],
    });
    expect(await dispatch("confirm", "two", "persistent")).toBe(false);
    expect(await dispatch("open")).toBe(true);
    expect(state?.open).toBe(true);
    expect(await dispatch("confirm", "two", "high")).toBe(false);
    expect(await dispatch("confirm", "two")).toBe(false);
    expect(await dispatch("confirm", "missing", "low")).toBe(false);
    expect(await dispatch("confirm", "default", "high")).toBe(false);
    expect(setModel).not.toHaveBeenCalled();
    expect(await dispatch("confirm", "two", "persistent")).toBe(true);
    expect(state?.open).toBe(false);
    expect(await dispatch("confirm", "two", "persistent")).toBe(false);
    expect(setModel).toHaveBeenCalledExactlyOnceWith("two", {
      expectConfirmation: true,
      reasoningEffort: "persistent",
    });
    expect(setEffort).not.toHaveBeenCalled();
  });

  it("rejects a stale confirmation after Cancel and applies effort alone to the same row", async () => {
    mount();
    await dispatch("open");
    const previous = state?.revision;
    await dispatch("dismiss");
    await dispatch("open");
    expect(await dispatch("confirm", "provider/one", "low", previous)).toBe(false);
    expect(setEffort).not.toHaveBeenCalled();
    expect(await dispatch("confirm", "provider/one", "low")).toBe(true);
    expect(setModel).not.toHaveBeenCalled();
    expect(setEffort).toHaveBeenCalledExactlyOnceWith("low");
  });

  it("distinguishes a literal default from reset and clears incompatible Codex effort", async () => {
    mount({ supportsModelReset: true });
    await dispatch("open");
    expect(await dispatch("confirm", "default")).toBe(true);
    expect(setModel).toHaveBeenCalledExactlyOnceWith("default", {
      expectConfirmation: true,
      reasoningEffort: null,
    });
    expect(setEffort).not.toHaveBeenCalled();
  });

  it("opens on a newly created idle chat before its first model report", async () => {
    useChatStore.setState({ llmModel: null, sessionReasoningEffort: null });
    mount();
    expect(await dispatch("open")).toBe(true);
    expect(state).toMatchObject({ open: true, model: null, effort: null });
    expect(await dispatch("confirm", "provider/one", "high")).toBe(true);
    expect(setModel).toHaveBeenCalledExactlyOnceWith("provider/one", {
      expectConfirmation: true,
      reasoningEffort: "high",
    });
  });

  it("rechecks a busy callback and an identity change before React renders again", async () => {
    const { busyRef } = mount();
    await dispatch("open");
    busyRef.current = true;
    expect(await dispatch("confirm", "two", "persistent")).toBe(false);
    busyRef.current = false;
    vi.mocked(identity.getCurrentUserId).mockReturnValue("another-viewer");
    expect(await dispatch("confirm", "two", "persistent")).toBe(false);
    expect(setModel).not.toHaveBeenCalled();
    expect(setEffort).not.toHaveBeenCalled();
  });

  it("applies a non-Codex pair in order using the session callbacks", async () => {
    useChatStore.setState({ sessionHarness: "claude-native" });
    mount({ modelPickerKind: "claude" });
    await dispatch("open");
    await dispatch("confirm", "two", "persistent");
    expect(setModel).toHaveBeenCalledExactlyOnceWith("two", { expectConfirmation: true });
    expect(setEffort).toHaveBeenCalledExactlyOnceWith("persistent");
    expect(setModel).toHaveBeenCalledBefore(setEffort);
  });

  it("never applies the second half of a pair to another chat", async () => {
    useChatStore.setState({ sessionHarness: "claude-native" });
    setModel.mockImplementationOnce(async () => useChatStore.setState({ conversationId: "next" }));
    mount({ modelPickerKind: "claude" });
    await dispatch("open");
    await dispatch("confirm", "two", "persistent");
    expect(setModel).toHaveBeenCalledOnce();
    expect(setEffort).not.toHaveBeenCalled();
  });

  it("keeps refusal feedback visible and skips the second write after failure", async () => {
    const notify = vi.spyOn(toast, "error");
    setModel.mockRejectedValueOnce(new Error("internal details"));
    useChatStore.setState({ sessionHarness: "claude-native" });
    mount({ modelPickerKind: "claude" });
    await dispatch("open");
    await dispatch("confirm", "two", "persistent");
    expect(notify).toHaveBeenCalledWith(expect.stringContaining("Couldn’t change the model"));
    expect(setEffort).not.toHaveBeenCalled();
  });

  it("hands account and permission changes to the full web menu without a write", async () => {
    mount({ approval: <button type="button">Permissions</button> });
    fireEvent.keyDown(screen.getByTestId("composer-config-gear"), { key: "ArrowDown" });
    expect(state?.open).toBe(true);
    expect(await dispatch("configure")).toBe(true);
    expect(await screen.findByText("Permissions")).toBeInTheDocument();
    expect(state).toBeNull();
    expect(setModel).not.toHaveBeenCalled();
    expect(setEffort).not.toHaveBeenCalled();
  });

  it("retains a functional web picker without a negotiated workspace", async () => {
    vi.mocked(workspace.useNativeAvailable).mockReturnValue(false);
    mount();
    expect(state).toBeNull();
    fireEvent.keyDown(screen.getByTestId("composer-config-gear"), { key: "ArrowDown" });
    fireEvent.click(await screen.findByTestId("composer-agent-effort-low"));
    expect(setEffort).toHaveBeenCalledExactlyOnceWith("low");
  });

  it.each([
    { disabled: true },
    { busy: true },
    { inferenceError: "unavailable" },
    { codexModelOptions: [] },
    { accountSession: null },
    { accountSession: { ...session, permissionLevel: 1 } },
    { accountSession: { ...session, archived: true } },
    { accountSession: { ...session, labels: { "triune.fork.source_id": "original" } } },
  ])("falls back for an unavailable session picker %o", (overrides) => {
    mount(overrides);
    expect(state).toBeNull();
  });

  it.each([
    { conversationId: "another" },
    { pendingModelChange: "two" },
    { costControlModeOverride: "on" as const },
    { sessionStatus: "running" as const },
    { sessionReasoningEffort: "unavailable" },
  ])("withdraws during an incompatible update %o", async (change) => {
    mount();
    await dispatch("open");
    act(() => useChatStore.setState(change));
    expect(state).toBeNull();
    expect(await dispatch("confirm", "two", "persistent")).toBe(false);
    expect(setModel).not.toHaveBeenCalled();
    expect(setEffort).not.toHaveBeenCalled();
  });
});
