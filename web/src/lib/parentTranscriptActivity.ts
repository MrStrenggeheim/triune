import type { Conversation } from "@/hooks/useConversations";
import type { ActiveResponse } from "@/store/types";
import type { Bubble } from "./renderItems";
import type { SessionStatus } from "./types";

export type SessionActivity = Conversation["activity"];

/** Display evidence for the parent only. Admission and interrupt controls use the store. */
export function parentTranscriptActivity(
  bubbles: Bubble[],
  response: ActiveResponse | null,
  status: SessionStatus,
  activity: SessionActivity,
) {
  const tail = bubbles.findLast(
    (bubble) =>
      bubble.kind === "user" ||
      (bubble.kind === "assistant" &&
        bubble.items.some((item) => item.kind !== "subagent_activity")),
  );
  const assistant = tail?.kind === "assistant" ? tail : undefined;
  const lastItem = assistant?.items.findLast(
    (item) =>
      item.kind !== "subagent_activity" &&
      !(item.kind === "tool" && item.execution.name === "turn_diff"),
  );
  const sameResponse = !!assistant && response?.responseId === assistant.responseId;
  const streaming = response?.state === "streaming";
  const finalAnswer = lastItem?.kind === "text" && lastItem.phase === "final_answer";
  const settled =
    (!streaming || sameResponse) &&
    (finalAnswer || (sameResponse && response?.state === "completed"));
  if (status === "failed" || (sameResponse && response?.state === "cancelled")) return null;
  if (settled || (!streaming && status === "idle" && activity?.own_status === "idle")) {
    if (activity?.descendant_running === true && activity.own_status === "idle") {
      return { ready: true, label: "Parent ready · Child agent active" };
    }
    if (settled) return { ready: true, label: null };
  }
  if (
    (!streaming || sameResponse) &&
    lastItem?.kind === "tool" &&
    lastItem.state === "input-available"
  ) {
    const { name, arguments: args } = lastItem.execution;
    if (name === "wait_agent" || name === "functions.wait_agent") {
      const targets = (Array.isArray(args.targets) ? args.targets : []).filter(
        (id): id is string => typeof id === "string" && !!id.trim(),
      );
      return {
        ready: false,
        waiting: true,
        label: targets.length ? `Waiting for ${targets.join(", ")}` : "Waiting for child activity…",
      };
    }
    return { ready: false, label: `Running ${name}…` };
  }
  if (sameResponse && streaming && lastItem?.kind === "reasoning" && !lastItem.settled)
    return { ready: false, label: "Reasoning…" };
  if (sameResponse && streaming && lastItem?.kind === "text" && !lastItem.final)
    return { ready: false, label: "Responding…" };
  if (status === "waiting") return { ready: false, waiting: true, label: "Waiting…" };
  if (streaming || status === "running") return { ready: false, label: "Working…" };
  return null;
}
