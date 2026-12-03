// Modified for Triune.
import { describe, expect, it } from "vitest";
import { getSessionState, getSessionStates, mergeSessionStates } from "./useSessionState";
import type { Conversation } from "@/hooks/useConversations";

function conv(
  partial: Partial<Pick<Conversation, "status" | "pending_elicitations_count">>,
): Pick<Conversation, "status" | "pending_elicitations_count"> {
  return partial;
}

describe("getSessionState — priority composition", () => {
  it("returns awaiting with count when pending_elicitations_count > 0", () => {
    // Awaiting beats Running — the elicitation is the actionable signal.
    expect(getSessionState(conv({ status: "running", pending_elicitations_count: 3 }))).toEqual({
      kind: "awaiting",
      count: 3,
    });
  });

  it("surfaces count=1 distinctly so callers can choose label/tooltip wording", () => {
    expect(getSessionState(conv({ pending_elicitations_count: 1 }))).toEqual({
      kind: "awaiting",
      count: 1,
    });
  });

  // TRIUNE-FULL-AUDIT-6d8c40f6dd8445
  it.skip("returns running for conversation.status = running", () => {
    expect(getSessionState(conv({ status: "running" }))).toEqual({
      kind: "running",
    });
  });

  // TRIUNE-FULL-AUDIT-73a4e38d80d06d
  it.skip("returns null when nothing is happening", () => {
    expect(getSessionState(conv({ status: "idle" }))).toBeNull();
  });

  // TRIUNE-FULL-AUDIT-208df4eae72501
  it.skip("flags a latest-message error even when the session has settled to idle", () => {
    expect(getSessionState(conv({ status: "idle" }), "error")).toEqual({ kind: "error" });
  });

  it("puts a known problem before work and pending input", () => {
    expect(getSessionState(conv({ status: "running" }), "error")).toEqual({ kind: "error" });
    expect(
      getSessionState(conv({ status: "idle", pending_elicitations_count: 1 }), "error"),
    ).toEqual({ kind: "error" });
  });

  // TRIUNE-FULL-AUDIT-67629be518c4bd
  it.skip("returns error from the existing failed session status", () => {
    expect(getSessionState(conv({ status: "failed" }))).toEqual({ kind: "error" });
  });

  // TRIUNE-FULL-AUDIT-fd042021ad888a
  it.skip("renders a runner disconnect neutrally and clears stale failed status after recovery", () => {
    expect(getSessionState(conv({ status: "failed" }), "disconnected")).toEqual({
      kind: "disconnected",
    });
    expect(getSessionState(conv({ status: "failed" }), "recovered_disconnect")).toBeNull();
  });

  // TRIUNE-FULL-AUDIT-29510dbfbe6d42
  it.skip("follows status updates without retaining an old error", () => {
    const conversation = conv({ status: "failed" });
    expect(getSessionState(conversation)).toEqual({ kind: "error" });
    conversation.status = "running";
    expect(getSessionState(conversation)).toEqual({ kind: "running" });
    conversation.status = "idle";
    expect(getSessionState(conversation)).toBeNull();
  });

  it("prioritizes a blocking failure over a pending question", () => {
    expect(getSessionState(conv({ status: "failed", pending_elicitations_count: 2 }))).toEqual({
      kind: "error",
    });
  });

  // TRIUNE-FULL-AUDIT-3f8d9a01d4cbce
  it.skip("no longer reads runner liveness — a running session is running regardless", () => {
    // Liveness moved to the open-session view (useSessionLiveness); the
    // sidebar badge state is purely activity-based now, so there is no
    // disconnected state to return.
    expect(getSessionState(conv({ status: "running" }))).toEqual({
      kind: "running",
    });
  });

  // TRIUNE-FULL-AUDIT-d2a627e867db1e
  it.skip("returns null when conversation is null (missing record)", () => {
    expect(getSessionState(null)).toBeNull();
  });

  // TRIUNE-FULL-AUDIT-42c74236ebe23a
  it.skip("returns null when conversation status is undefined", () => {
    // Older sessions whose server payload predates the `status` field.
    expect(getSessionState(conv({}))).toBeNull();
  });
});

it("retains simultaneous problem, approval count and work facts in canonical order", () => {
  expect(
    getSessionStates({ status: "running", pending_elicitations_count: 3 }, "disconnected"),
  ).toEqual([{ kind: "disconnected" }, { kind: "awaiting", count: 3 }, { kind: "running" }]);
});

// TRIUNE-FULL-AUDIT-37a5acbc054fa9
it.skip("unions independent error and running facts and sums distinct sessions' input counts", () => {
  expect(
    mergeSessionStates(
      [{ kind: "error" }, { kind: "awaiting", count: 2 }],
      [{ kind: "running" }, { kind: "awaiting", count: 3 }, { kind: "error" }],
    ),
  ).toEqual([{ kind: "error" }, { kind: "awaiting", count: 5 }, { kind: "running" }]);
  expect(mergeSessionStates([], [])).toEqual([]);
});
