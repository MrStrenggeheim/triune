// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useState } from "react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { Composer } from "@/pages/ChatPage";
import { Transcript } from "@/components/chat/Transcript";
import { CapabilitiesProvider } from "@/lib/CapabilitiesContext";
import { FALLBACK_SERVER_INFO } from "@/lib/capabilities";
import { useChatStore } from "@/store/chatStore";
import * as chatPane from "@/workbench/ScopedChatStore";
import { WorkbenchProvider } from "@/workbench/WorkbenchContext";
import { clearSessionDrafts, getSessionDraft } from "@/lib/sessionDrafts";
import { writeListDensity } from "@/lib/listDensityPreferences";
import {
  dispatchNativeAction,
  startNativeWorkspace,
  useNativeSurface,
  type NativeAction,
} from "@/lib/nativeWorkspace";
import * as identity from "@/lib/identity";
import { NativeComposerAttachment, nativeAttachmentLimit } from "./NativeComposerAttachment";

afterEach(() => {
  cleanup();
  clearSessionDrafts();
  writeListDensity("compact");
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function Reader() {
  const [pane, setPane] = useState<HTMLDivElement | null>(null);
  return (
    <Transcript
      setConversationEl={setPane}
      containerEl={pane}
      scroller={null}
      setScroller={() => {}}
      hasMoreHistory={false}
      loadingMoreHistory={false}
      isMobileViewport
      showsWorking={false}
      agentsError={null}
      sandboxLaunching={false}
    />
  );
}

async function mount(working = false, model?: (action: NativeAction) => boolean, split = false) {
  const account = vi.spyOn(identity, "getCurrentUserId").mockReturnValue("local");
  vi.spyOn(identity, "resolveIdentity").mockResolvedValue("local");
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("{}", { status: 404 })));
  vi.spyOn(window, "matchMedia").mockImplementation((query) => ({
    matches: query.includes("max-width") || query.includes("pointer: coarse"),
    media: query,
    onchange: null,
    addListener: vi.fn(),
    removeListener: vi.fn(),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    dispatchEvent: vi.fn(),
  }));
  let epoch = "";
  let token = "";
  let transcriptToken = "";
  let scope = "";
  const removed: string[] = [];
  let modelToken = "";
  let state: {
    text: string;
    id: string;
    stopId: string;
    requiresWeb: boolean;
    canSend: boolean;
    canDictate: boolean;
    density: string;
    paneFocused: boolean;
    echoOf?: string;
  };
  let receive!: (message: unknown) => Promise<boolean>;
  vi.stubGlobal("triuneNative", {
    kind: "ios",
    workspaceVersion: 1,
    onWorkspaceCommand(listener: typeof receive) {
      receive = listener;
      return () => {};
    },
    postWorkspace(json: string) {
      const packet = JSON.parse(json);
      if (packet.kind === "ready") epoch = packet.epoch;
      if (packet.kind === "remove" && packet.surface === "composer") removed.push(packet.token);
      if (packet.surface === "transcript")
        transcriptToken = packet.kind === "offer" ? packet.token : "";
      if (packet.kind === "offer" && packet.surface === "model") modelToken = packet.token;
      if (packet.kind === "offer" && packet.surface === "composer") {
        scope = packet.scope;
        token = packet.token;
        state = packet.state;
      }
    },
  });
  const stop = startNativeWorkspace();
  expect(stop).toBeDefined();
  onTestFinished(() => stop?.());
  await receive({ kind: "ready", v: 1, epoch });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, enabled: false } } });
  onTestFinished(() => client.clear());
  const previous = useChatStore.getState();
  onTestFinished(() => useChatStore.setState(previous, true));
  useChatStore.setState({ conversationId: "draft-a", loadingConversation: false, blocks: [] });
  if (split) {
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(
      new DOMRect(0, 0, 390, 285),
    );
    useChatStore.setState({
      blocks: [
        {
          type: "text_done",
          ctx: { agent: null, depth: 0, turn: 1, timestamp: 1, responseId: "r", itemId: "i" },
          fullText: "Review",
          hasCodeBlocks: false,
        },
      ],
    });
  }
  const send = vi.fn<() => Promise<boolean>>().mockResolvedValue(false);
  const interrupt = vi.fn();
  const openConversation = vi.fn();
  function Model() {
    useNativeSurface("model", "draft-a", { open: false }, model ?? (() => false));
    return null;
  }
  const tree = (focusedViewKind = "conversation") => (
    <QueryClientProvider client={client}>
      <CapabilitiesProvider info={{ ...FALLBACK_SERVER_INFO, dictation_available: false }}>
        <MemoryRouter>
          {model && <Model />}
          <WorkbenchProvider
            value={{
              focusedViewKind,
              focusedConversationId: "draft-a",
              openConversation,
              openView: vi.fn(),
            }}
          >
            {split && <Reader />}
            <Composer
              status={working ? "streaming" : "idle"}
              isWorking={working}
              disabled={false}
              onSend={send}
              onStop={interrupt}
              onNewSession={vi.fn()}
              agents={undefined}
              selectedAgentId={null}
              permissionLevel={null}
              readOnlyReason={null}
              effortLevels={[]}
              showEffort={false}
              showModels={false}
              modelPickerKind={null}
              codexModelOptions={[]}
              showCodexPlanMode={false}
            />
          </WorkbenchProvider>
        </MemoryRouter>
      </CapabilitiesProvider>
    </QueryClientProvider>
  );
  const view = render(tree());
  const card = view.container.querySelector<HTMLElement>("[data-composer-card]")!;
  vi.spyOn(card, "getBoundingClientRect").mockReturnValue(new DOMRect(10, 10, 340, 90));
  expect(card).not.toHaveAttribute("inert");
  await waitFor(() => expect(token).not.toBe(""));
  if (split) await waitFor(() => expect(transcriptToken).not.toBe(""));
  await act(async () => {
    if (split)
      await receive({
        kind: "accept",
        v: 1,
        epoch,
        surface: "transcript",
        token: transcriptToken,
        accepted: true,
      });
    if (model) {
      await receive({
        kind: "accept",
        v: 1,
        epoch,
        surface: "model",
        token: modelToken,
        accepted: true,
      });
    }
    await receive({ kind: "accept", v: 1, epoch, surface: "composer", token, accepted: true });
  });
  expect(card).toHaveAttribute("inert");
  const action = async (command: NativeAction, accepted = true) => {
    await act(async () => {
      expect(await dispatchNativeAction("composer", { id: state.id, ...command })).toBe(accepted);
    });
  };
  const edit = async (value: string) => {
    await action({ type: "edit", value, index: value.length });
    await waitFor(() => expect(state.text).toBe(value));
  };
  return {
    card,
    action,
    edit,
    send,
    interrupt,
    account,
    snapshot: () => state,
    removed,
    openConversation,
    token: () => token,
    transcriptToken: () => transcriptToken,
    scope: () => scope,
    pane: (kind: string) => view.rerender(tree(kind)),
  };
}

it.each(["native", "getRandomValues", "no crypto"])(
  "issues independent v4 scope and revision IDs with %s UUID support",
  async (source) => {
    if (source === "getRandomValues")
      vi.stubGlobal("crypto", { getRandomValues: crypto.getRandomValues.bind(crypto) });
    if (source === "no crypto") vi.stubGlobal("crypto", undefined);
    const { scope, snapshot } = await mount();
    const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
    expect(scope()).toMatch(uuid);
    expect(snapshot().id).toMatch(uuid);
    expect(scope()).not.toBe(snapshot().id);
  },
);

it("clears native edit provenance after Send", async () => {
  const { action, edit, send, snapshot } = await mount();
  const first = snapshot().id;
  await edit("send once");
  expect(snapshot().echoOf).toBe(first);
  send.mockResolvedValueOnce(true);
  await action({ type: "send" });
  await waitFor(() => expect(snapshot().text).toBe(""));
  expect(snapshot().echoOf).toBeUndefined();
  expect(snapshot().id).not.toBe(first);
  await action({ type: "edit", id: first, value: "stale", index: 5 }, false);
  expect(getSessionDraft("draft-a")).toBeUndefined();
});

it("keeps the transcript and editor through file focus without refocusing chat", async () => {
  const focused = vi.spyOn(chatPane, "useConversationChatFocused").mockReturnValue(true);
  const visible = vi.spyOn(chatPane, "useConversationChatVisible").mockReturnValue(true);
  const {
    card,
    action,
    edit,
    snapshot,
    removed,
    token,
    pane,
    openConversation,
    scope,
    transcriptToken,
  } = await mount(false, undefined, true);
  const original = token();
  const reader = document.querySelector("[data-focused-transcript]");
  const originalReader = transcriptToken();
  expect(reader).toHaveAttribute("inert");
  const file = document.createElement("input");
  document.body.append(file);
  onTestFinished(() => file.remove());
  file.focus();
  focused.mockReturnValue(false);
  pane("preview");
  expect(reader).not.toHaveAttribute("data-focused-transcript");
  expect(reader).toHaveAttribute("inert");
  expect(card).toHaveAttribute("inert");
  await edit("x");
  expect(snapshot().paneFocused).toBe(false);
  pane("files");
  const first = snapshot().id;
  await edit("xy");
  expect(snapshot().echoOf).toBe(first);
  expect(removed).toEqual([]);
  expect(token()).toBe(original);
  expect(transcriptToken()).toBe(originalReader);
  expect(file).toHaveFocus();
  expect(openConversation).not.toHaveBeenCalled();
  expect(getSessionDraft("draft-a")?.text).toBe("xy");
  await action({ type: "focus" });
  expect(openConversation).toHaveBeenCalledWith("draft-a", { mode: "tab", focusComposer: false });
  const originalScope = scope();
  visible.mockReturnValue(false);
  pane("preview");
  expect(removed).toEqual([original]);
  expect(transcriptToken()).toBe("");
  await action({ type: "edit", value: "hidden", index: 6 }, false);
  visible.mockReturnValue(true);
  pane("files");
  await waitFor(() => expect(token()).not.toBe(original));
  await waitFor(() => expect(transcriptToken()).not.toBe(""));
  expect(transcriptToken()).not.toBe(originalReader);
  expect(scope()).toBe(originalScope);
  expect(snapshot()).toMatchObject({ text: "xy", echoOf: first, paneFocused: false });
  focused.mockReturnValue(true);
  act(() => useChatStore.setState({ conversationId: "draft-b" }));
  pane("conversation");
  await waitFor(() => expect(scope()).not.toBe(originalScope));
  expect(snapshot().echoOf).toBeUndefined();
  expect(snapshot().text).toBe("");
  expect(getSessionDraft("draft-a")?.text).toBe("xy");
});

it("hands delayed rich input back to the chat without taking focus from the file", async () => {
  const focused = vi.spyOn(chatPane, "useConversationChatFocused").mockReturnValue(true);
  const { action, card, edit, openConversation, pane, snapshot } = await mount();
  const file = document.createElement("input");
  document.body.append(file);
  onTestFinished(() => file.remove());
  file.focus();
  focused.mockReturnValue(false);
  pane("preview");
  await edit("/side question");
  expect(snapshot().requiresWeb).toBe(true);
  await action({ type: "web", index: 14 });
  expect(card).not.toHaveAttribute("inert");
  expect(file).toHaveFocus();
  expect(openConversation).not.toHaveBeenCalled();
  expect(screen.getByLabelText("Message the agent")).toHaveValue("/side question");
});

it("hands browser speech to the visible mic and rejects late results after switching chats", async () => {
  const starts = vi.fn();
  const stops = vi.fn();
  const recognizers: EventTarget[] = [];
  class Recognition extends EventTarget {
    constructor() {
      super();
      recognizers.push(this);
    }
    start = starts;
    stop = stops;
  }
  vi.stubGlobal("SpeechRecognition", Recognition);
  const { action, edit, snapshot, card } = await mount();
  await edit("draft");
  expect(snapshot().canDictate).toBe(true);
  await action({ type: "dictate", index: 5 });
  expect(starts).toHaveBeenCalledOnce();
  const recognizer = recognizers.at(-1)!;
  const mic = screen.getByRole("button", { name: "Voice dictation" });
  expect(card).not.toHaveAttribute("inert");
  expect(mic).toHaveAttribute("aria-busy", "true");
  act(() => {
    recognizer.dispatchEvent(new Event("start"));
  });
  expect(mic).toHaveAttribute("aria-pressed", "true");
  expect(screen.queryByRole("button", { name: "Use iOS composer" })).toBeNull();
  const result = () =>
    Object.assign(new Event("result"), {
      resultIndex: 0,
      results: [{ isFinal: true, 0: { transcript: "words" } }],
    });
  act(() => {
    recognizer.dispatchEvent(result());
  });
  expect(getSessionDraft("draft-a")?.text).toBe("draft words");
  act(() => useChatStore.setState({ conversationId: "draft-b" }));
  expect(stops).toHaveBeenCalled();
  act(() => {
    recognizer.dispatchEvent(result());
  });
  expect(getSessionDraft("draft-b")).toBeUndefined();
  expect(getSessionDraft("draft-a")?.text).toBe("draft words");
});

it("follows live density changes without replacing the editor or resetting its revision", async () => {
  const { card, action, edit, snapshot } = await mount();
  await edit("stay");
  const { id } = snapshot();
  await action({ type: "height", index: 77, detail: "compact" });
  expect(card.style.minHeight).toContain("77px");
  act(() => writeListDensity("comfortable"));
  await waitFor(() => expect(snapshot().density).toBe("comfortable"));
  await action({ type: "height", index: 89, detail: "comfortable" });
  expect(snapshot()).toMatchObject({ text: "stay", id });
  expect(card.style.minHeight).toContain("89px");
  expect(card.style.maxHeight).toBe(card.style.minHeight);
});

it("edits the real session draft and protects newer text during pending admission", async () => {
  const { card, edit, send, action, snapshot } = await mount();
  const initial = snapshot();
  await edit("message");
  expect(getSessionDraft("draft-a")?.text).toBe("message");
  await action({ type: "send", id: initial.id }, false);
  fireEvent.submit(card.closest("form")!);
  expect(send).not.toHaveBeenCalled();
  let resolve!: (accepted: boolean) => void;
  send.mockReturnValueOnce(
    new Promise((settle) => {
      resolve = settle;
    }),
  );
  await action({ type: "send" });
  await action({ type: "send" }, false);
  expect(send).toHaveBeenCalledTimes(1);
  expect(send.mock.calls[0]).toContain("message");
  await edit("newer input");
  await act(async () => resolve(true));
  expect(getSessionDraft("draft-a")?.text).toBe("newer input");
  await waitFor(() => expect(snapshot().canSend).toBe(true));
  await action({ type: "send" });
  expect(getSessionDraft("draft-a")?.text).toBe("newer input");
});

it("keeps Stop distinct from sending and does not send into a pending prompt", async () => {
  const { snapshot, edit, interrupt, send, action } = await mount(true);
  await action({ type: "send" }, false);
  await edit("unsent");
  act(() =>
    useChatStore.setState({
      blocks: [
        {
          type: "elicitation",
          ctx: {
            agent: null,
            depth: 0,
            turn: 0,
            timestamp: 0,
            responseId: "response",
            itemId: null,
          },
          elicitationId: "pending",
          targetSessionId: null,
          message: "Allow?",
          phase: "tool_call",
          policyName: "ask",
          contentPreview: "{}",
          requestedSchema: {},
          url: null,
          status: "pending",
          response: null,
        },
      ],
    }),
  );
  await waitFor(() => expect(snapshot().canSend).toBe(false));
  await action({ type: "send" }, false);
  await action({ type: "stop", id: snapshot().stopId });
  expect(interrupt).toHaveBeenCalledOnce();
  expect(send).not.toHaveBeenCalled();
  expect(getSessionDraft("draft-a")?.text).toBe("unsent");
});

it("flushes typing before moving a mention and caret into the existing picker", async () => {
  const { card, edit, snapshot, action } = await mount();
  await edit("abc @");
  await edit("abc @src");
  expect(snapshot().requiresWeb).toBe(true);
  await action({ type: "send" }, false);
  await action({ type: "web", index: 8 });
  expect(card).not.toHaveAttribute("inert");
  expect(screen.getByLabelText("Message the agent")).toHaveValue("abc @src");
  expect(document.querySelector("[data-context-reference-picker]")).toBeTruthy();
});

it("routes the model action through the active picker without changing the draft", async () => {
  const model = vi.fn(() => true);
  const { action, edit, send } = await mount(false, model);
  await edit("keep this");
  await action({ type: "model" });
  expect(model).toHaveBeenCalledWith({ type: "open" });
  expect(getSessionDraft("draft-a")?.text).toBe("keep this");
  expect(send).not.toHaveBeenCalled();
});

it("leaves slash commands to the full composer and rejects oversized native edits", async () => {
  const { edit, snapshot, card, action, send } = await mount();
  await action({ type: "edit", value: "x".repeat(65537), index: 0 }, false);
  await edit("/side question");
  expect(snapshot().requiresWeb).toBe(true);
  await action({ type: "send" }, false);
  await action({ type: "web", index: 14 });
  expect(card).not.toHaveAttribute("inert");
  expect(screen.getByLabelText("Message the agent")).toHaveValue("/side question");
  expect(send).not.toHaveBeenCalled();
});

it("keeps the web editor usable after opting into more tools", async () => {
  const { edit, card, action } = await mount();
  await edit("original");
  await action({ type: "web", index: 3 });
  const input = screen.getByLabelText("Message the agent") as HTMLTextAreaElement;
  expect(input.selectionStart).toBe(3);
  fireEvent.change(input, { target: { value: "web edit" } });
  expect(getSessionDraft("draft-a")?.text).toBe("web edit");
  expect(card).not.toHaveAttribute("inert");
  expect(screen.getByRole("button", { name: "Use iOS composer" })).toBeEnabled();
});

const start = { type: "fileStart", value: "draft.txt", detail: "text/plain", index: 3 };
const chunk = { type: "fileChunk", index: 0, value: btoa("abc") };
const end = { type: "fileEnd", index: 3 };

it("hands only a complete file to the current draft and reveals its web preview", async () => {
  const { card, action } = await mount();
  await action(start);
  await action(chunk);
  expect(getSessionDraft("draft-a")?.files.length ?? 0).toBe(0);
  await action(end);
  expect(card).not.toHaveAttribute("inert");
  const file = getSessionDraft("draft-a")?.files[0];
  expect(file).toMatchObject({ name: "draft.txt", size: 3, type: "text/plain" });
});

it("drops partial files across identity and conversation changes", async () => {
  const { account, snapshot, action } = await mount();
  await action(start);
  account.mockReturnValue("other");
  await action(chunk, false);
  account.mockReturnValue("local");
  await action(end, false);
  const id = snapshot().id;
  await action(start);
  act(() => useChatStore.setState({ conversationId: "draft-b" }));
  await action({ ...chunk, id }, false);
  expect(getSessionDraft("draft-b")).toBeUndefined();
});

it("bounds attachment memory, enforces order and commits each file only once", () => {
  const file = new NativeComposerAttachment();
  const add = vi.fn();
  const receive = (action: NativeAction) => file.receive({ id: "editor", ...action }, add);
  expect(receive({ ...start, index: nativeAttachmentLimit + 1 })).toBe(false);
  expect(receive({ ...start, value: "../draft" })).toBe(false);
  expect(receive(start)).toBe(true);
  expect(receive({ ...chunk, index: 1 })).toBe(false);
  expect(receive(start)).toBe(true);
  expect(receive({ ...chunk, value: "%===" })).toBe(false);
  expect(receive(start)).toBe(true);
  expect(receive(end)).toBe(false);
  expect(add).not.toHaveBeenCalled();
  expect(receive(start)).toBe(true);
  expect(receive(chunk)).toBe(true);
  expect(receive(end)).toBe(true);
  expect(receive(end)).toBe(false);
  expect(add).toHaveBeenCalledOnce();
});
