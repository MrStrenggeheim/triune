// Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
import { afterEach, expect, it, vi } from "vitest";
import cases from "../../../shared/session-continuity.cases.json";
import { TranscriptReplay } from "@/store/transcriptReplay";
import { subchatBoundary } from "@/workbench/durableSubchat";
import { itemsToBlocks } from "./itemsToBlocks";
import { clearSessionDrafts, getSessionDraft, setSessionDraft } from "./sessionDrafts";
import { sessionNavigationSearch } from "./sessionNavigation";
import { forkSession, postEvent } from "./sessionsApi";
import { parseEvent } from "./sse";
import {
  readTranscriptReaderCheckpoint,
  rememberTranscriptReaderCheckpoint,
} from "./transcriptReaderCheckpoint";

afterEach(() => {
  clearSessionDrafts();
  vi.unstubAllGlobals();
});

function item(id: string) {
  const row = cases.items.find((candidate) => candidate.id === id);
  if (!row) throw new Error(`Missing fixture row ${id}`);
  return row;
}

it("returns to the original draft and reading position without carrying a deep link", () => {
  for (const step of cases.navigation) {
    if (step.draft !== undefined && step.anchor !== undefined) {
      expect(getSessionDraft(step.session)).toBeUndefined();
      expect(readTranscriptReaderCheckpoint(step.session)).toBeUndefined();
      setSessionDraft(step.session, { text: step.draft, files: [] });
      rememberTranscriptReaderCheckpoint(step.session, {
        snapshot: {
          atBottom: false,
          anchorKey: step.anchor,
          anchorItemId: step.anchor,
          anchorOffset: -5,
          fallbackOffset: 120,
        },
      });
      expect(sessionNavigationSearch(`?message=${step.anchor}&file=notes&lang=en`)).toBe(
        "?lang=en",
      );
    } else {
      expect(getSessionDraft(step.session)?.text).toBe(step.expectedDraft);
      expect(readTranscriptReaderCheckpoint(step.session)?.snapshot).toMatchObject({
        anchorItemId: step.expectedAnchor,
        anchorOffset: -5,
      });
    }
  }
});

it.each(cases.reconnect)("reconnect with $name", ({ frames, completeEpoch, accept }) => {
  const current = itemsToBlocks([
    {
      ...item("answer"),
      type: "message",
      role: "assistant",
      content: [{ type: "output_text", text: "Old answer" }],
    },
  ]);
  const replay = new TranscriptReplay();
  function receive(type: string, data: Record<string, unknown>) {
    const event = parseEvent(type, data);
    if (!event) throw new Error(`Unrecognized event ${type}`);
    return replay.accept(event, current);
  }
  expect(receive("session.sync", { ...cases.sync, phase: "start" })).toBeNull();
  for (const id of frames) {
    expect(receive("response.output_item.done", { item: item(id) })).toBeNull();
    expect(replay.checkpointAccepted).toBe(false);
  }
  const next = receive("session.sync", {
    ...cases.sync,
    phase: "complete",
    stream_epoch: completeEpoch ?? cases.sync.stream_epoch,
  });
  expect(replay.checkpointAccepted).toBe(accept);
  expect(current).toMatchObject([{ fullText: "Old answer" }]);
  if (!accept) {
    expect(next).toBeNull();
    return;
  }
  expect(next).toMatchObject([
    { ctx: { itemId: "u1" }, inputStableId: item("u1").input_stable_id },
    { ctx: { itemId: "answer" }, fullText: "Edited answer" },
    { ctx: { itemId: "u2" }, inputStableId: item("u2").input_stable_id },
  ]);
});

it("sends the same identity on retry and a distinct one for a repeated prompt", async () => {
  const fetchMock = vi.fn<typeof fetch>();
  vi.stubGlobal("fetch", fetchMock);
  const attempts = cases.delivery.attempts.map((id) => {
    const { role, content, input_stable_id } = item(id);
    fetchMock.mockResolvedValueOnce(Response.json({ queued: true, item_id: id }));
    const data = { role, content, stable_id: input_stable_id };
    return postEvent("a", { type: "message", data });
  });
  const responses = await Promise.all(attempts);
  expect(responses.map((response) => response.itemId)).toEqual(cases.delivery.attempts);
  expect(fetchMock).toHaveBeenCalledTimes(attempts.length);
  for (const [index, [url, init]] of fetchMock.mock.calls.entries()) {
    const { role, content, input_stable_id } = item(cases.delivery.attempts[index]);
    expect(url).toBe("/v1/sessions/a/events");
    expect(new Headers(init?.headers).get("Idempotency-Key")).toBe(input_stable_id);
    expect(JSON.parse(String(init?.body))).toEqual({
      type: "message",
      data: { role, content, stable_id: input_stable_id },
    });
  }
});

it("captures the last committed parent item before later activity", () => {
  const { visible, overlays, cutoff } = cases.branch;
  const blocks = visible.map((itemId) => ({ ctx: { itemId, depth: 0 } }));
  expect(subchatBoundary([...blocks, ...overlays.map((ctx) => ({ ctx }))])).toBe(cutoff);
});

it("distinguishes an empty prefix from history that has not loaded", async () => {
  const history = {
    loadingConversation: false,
    conversationLoadError: null,
    historyGeneration: 1,
    transcriptCheckpoint: null,
    hasMoreHistory: false,
    oldestItemId: null,
  };
  const fetchMock = vi.fn<typeof fetch>();
  vi.stubGlobal("fetch", fetchMock);
  expect(subchatBoundary([], { ...history, loadingConversation: true })).toBeUndefined();
  await expect(forkSession("a", { durableSubchat: true })).rejects.toThrow(/captured item/);
  expect(fetchMock).not.toHaveBeenCalled();
  const boundary = subchatBoundary([], history);
  expect(boundary).toBeNull();
  fetchMock.mockResolvedValueOnce(Response.json({ session_id: "child", agent_id: "agent" }));
  await forkSession("a", { durableSubchat: true, emptyHistory: boundary === null });
  expect(JSON.parse(String(fetchMock.mock.lastCall![1]?.body))).toEqual(cases.emptyBranch.request);
});
